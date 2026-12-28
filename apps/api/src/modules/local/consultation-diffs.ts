import type { consultationDiffsRequest } from "@nd-factory/contracts/machine-endpoint";
import { type ConsultationDiff, consultationDiffCodec, consultationDiffKey, type ConsultationDiffRow, type MachineRow, type SessionContainerRow, sessionContainerCodec, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { z } from "zod";
import { supportsFeature } from "../machines/features.ts";
import { load } from "../projects/rows.ts";
import { ownSession } from "./inputs.ts";
import { EMPTY_LIST } from "./visibility.ts";
import { ANY } from "./rows.ts";

// 相談の、push していない差分（docs/nd-factory/detail/work-repository.md の「書く前の差分」）。nd ランタイムが相談の作業場所から作って送り、
// 本人がフロントで読んでから「文書に書く」を押す。行は相談 1 つに 1 つで、最新の差分で丸ごと上書きする。本文とパスはログと記録に出さない

/** 差分を残す長さ（秒）。会話と同じく、最後に届いてから 7 日 */
const DIFF_RETENTION_SECONDS = 7 * 86_400;

type Sending = Pick<MachineRow, "machine_id" | "runtime_version" | "runtime_features">;

/** 相談 1 つの、最後に届いた差分。無いか期限を過ぎていれば null */
export async function readDiff(db: Db, machineId: string, sessionId: string, nowMs: number): Promise<ConsultationDiffRow | null> {
  const row = (await load<ConsultationDiffRow>(db, consultationDiffCodec, consultationDiffKey({ machine_id: machineId, session_id: sessionId }), "local"))?.row ?? null;
  return row === null || row.expire_at * 1000 <= nowMs ? null : row;
}

/** 相談を削除するときに、差分を消す書き込み */
export const diffDelete = (machineId: string, sessionId: string): TransactItem => ({ table: "local", op: "delete", key: consultationDiffKey({ machine_id: machineId, session_id: sessionId }), condition: ANY, onConflict: "fail" });

/**
 * 前の版の nd ランタイムへ、ミッションのセッションの区切りのコミットを、人の確定を待たずに push してマージする指示（docs/nd-factory/mission-work.md の「ndf-home のマージ」）。
 * `direct_github` を知らせる版では、AI が自分で push してマージするので出さない。
 * 動いていて、ほかの指示を待っていないときだけ出す。同じコミットはもう一度出さない（ぶつかって止まったら、AI が既定のブランチを取り込んだ次のコミットで出す）。
 * 読んだ版を条件にし、並んだ人の指示と片方だけが通る
 */
function missionPushWrites(machine: Sending, session: SessionContainerRow, diff: ConsultationDiff, now: string): readonly TransactItem[] {
  if (supportsFeature(machine, "direct_github") || session.consultation?.mission !== true || session.state !== "running" || session.instruction !== null || session.push?.commit === diff.commit) return [];
  const patch = { step: "push", instruction: "push", generation: session.generation + 1, problem: null, unsaved: null, confirmed: null, push: { commit: diff.commit, base: diff.base, state: "pushing", problem: null }, updated_at: now };
  return [
    {
      table: "local",
      op: "update",
      key: sessionContainerKey(session),
      update: [...Object.entries(patch).map(([path, value]) => ({ kind: "set" as const, path, value })), { kind: "increment", path: "version", by: 1 }],
      condition: cond.and(cond.exists("pk"), cond.eq("version", session.version)),
      onConflict: "state_mismatch",
    },
  ];
}

/**
 * セッション 1 つの差分を、送られた値にする。null なら消す。このマシンに無いセッション・相談でないセッション・削除の途中のセッションの差分は受けない（closed）。
 * 前の版の nd ランタイムのミッションのセッションなら、新しいコミットの push とマージを指示する。並んだ人の指示に外れたら、差分だけを書く（次に届いた差分でまた出す）
 */
export async function consultationDiffsCreate(db: Db, machine: Sending, request: z.infer<typeof consultationDiffsRequest>, nowMs: number): Promise<"recorded" | "closed"> {
  const machineId = machine.machine_id;
  const session = (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: request.session_id }), "local"))?.row;
  if (session?.consultation === undefined || session.state === "deleting") return "closed";
  if (request.diff === null) {
    if (!(await writeAtomically(db, [diffDelete(machineId, session.session_id)])).ok) throw new Error("相談の差分の削除が外れた");
    return "recorded";
  }
  const now = new Date(nowMs).toISOString();
  const item = rowToCreate(consultationDiffCodec, { version: 1, machine_id: machineId, session_id: session.session_id, diff: request.diff, received_at: now, expire_at: Math.floor(nowMs / 1000) + DIFF_RETENTION_SECONDS });
  const write: TransactItem = { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY };
  const pushes = missionPushWrites(machine, session, request.diff, now);
  if (pushes.length > 0 && (await writeAtomically(db, [write, ...pushes])).ok) return "recorded";
  if (!(await writeAtomically(db, [write])).ok) throw new Error("相談の差分の書き込みが外れた");
  return "recorded";
}

/** push してよい差分か。人が読んだコミットが最後に届いた差分のもので、GitHub のブランチが先へ進んでおらず、全部をフロントに出せている */
export function diffRefusal(diff: ConsultationDiffRow | null, commit: string): "diff_changed" | "diff_behind" | "diff_incomplete" | null {
  if (diff === null || diff.diff.commit !== commit) return "diff_changed";
  if (diff.diff.behind) return "diff_behind";
  return diff.diff.complete ? null : "diff_incomplete";
}

type ListItem = { readonly machine_id: string; readonly session_id: string };

// 本人のマシンの、相談 1 つの差分。仕事のリポジトリを名指しで選んでいない委任には、無いときと同じに空を返す（I36）
export const consultationDiffsListHandler: Handler = async (raw, ctx) => {
  const item = raw as ListItem;
  const own = await ownSession(ctx, item);
  if (own === null) return EMPTY_LIST;
  const { machine, sessionId } = own;
  const session = (await load<SessionContainerRow>(ctx.db, sessionContainerCodec, sessionContainerKey({ machine_id: machine.machine_id, session_id: sessionId }), "local"))?.row;
  const row = session?.consultation === undefined ? null : await readDiff(ctx.db, machine.machine_id, sessionId, ctx.clock.epochMs());
  if (row === null || session?.consultation === undefined) return EMPTY_LIST;
  return { result: { ok: true, items: [{ machine_id: row.machine_id, session_id: row.session_id, theme_id: session.consultation.theme_id, ...row.diff, received_at: row.received_at }], next_cursor: null }, writes: [] };
};

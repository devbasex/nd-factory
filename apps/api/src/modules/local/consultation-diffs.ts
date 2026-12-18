import type { consultationDiffsRequest } from "@nd-factory/contracts/machine-endpoint";
import { consultationDiffCodec, consultationDiffKey, type ConsultationDiffRow, type SessionContainerRow, sessionContainerCodec, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { parseId, type Id } from "@nd-factory/core/ids";
import type { z } from "zod";
import { readOwnerMachines } from "../machines/rows.ts";
import { load } from "../projects/rows.ts";
import { hiddenContainers } from "./consultations.ts";
import { localReadAllowed } from "./visibility.ts";

// 相談の、push していない差分（docs/nd-factory/detail/work-repository.md の「書く前の差分」）。nd ランタイムが相談の作業場所から作って送り、
// 本人が画面で読んでから「文書に書く」を押す。行は相談 1 つに 1 つで、最新の差分で丸ごと上書きする。本文とパスはログと記録に出さない

/** 差分を残す長さ（秒）。会話と同じく、最後に届いてから 7 日 */
const DIFF_RETENTION_SECONDS = 7 * 86_400;
const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));

/** 相談 1 つの、最後に届いた差分。無いか期限を過ぎていれば null */
export async function readDiff(db: Db, machineId: string, sessionId: string, nowMs: number): Promise<ConsultationDiffRow | null> {
  const row = (await load<ConsultationDiffRow>(db, consultationDiffCodec, consultationDiffKey({ machine_id: machineId, session_id: sessionId }), "local"))?.row ?? null;
  return row === null || row.expire_at * 1000 <= nowMs ? null : row;
}

/** 相談を削除するときに、差分を消す書き込み */
export const diffDelete = (machineId: string, sessionId: string): TransactItem => ({ table: "local", op: "delete", key: consultationDiffKey({ machine_id: machineId, session_id: sessionId }), condition: ANY, onConflict: "fail" });

/**
 * セッション 1 つの差分を、送られた値にする。null なら消す。このマシンに無いセッション・相談でないセッション・削除の途中のセッションの差分は受けない（closed）
 */
export async function consultationDiffsCreate(db: Db, machineId: Id<"mch">, request: z.infer<typeof consultationDiffsRequest>, nowMs: number): Promise<"recorded" | "closed"> {
  const session = (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: request.session_id }), "local"))?.row;
  if (session?.consultation === undefined || session.state === "deleting") return "closed";
  if (request.diff === null) {
    if (!(await writeAtomically(db, [diffDelete(machineId, session.session_id)])).ok) throw new Error("相談の差分の削除が外れた");
    return "recorded";
  }
  const item = rowToCreate(consultationDiffCodec, { version: 1, machine_id: machineId, session_id: session.session_id, diff: request.diff, received_at: new Date(nowMs).toISOString(), expire_at: Math.floor(nowMs / 1000) + DIFF_RETENTION_SECONDS });
  if (!(await writeAtomically(db, [{ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY }])).ok) throw new Error("相談の差分の書き込みが外れた");
  return "recorded";
}

/** push してよい差分か。人が読んだコミットが最後に届いた差分のもので、GitHub のブランチが先へ進んでおらず、全部を画面に出せている */
export function diffRefusal(diff: ConsultationDiffRow | null, commit: string): "diff_changed" | "diff_behind" | "diff_incomplete" | null {
  if (diff === null || diff.diff.commit !== commit) return "diff_changed";
  if (diff.diff.behind) return "diff_behind";
  return diff.diff.complete ? null : "diff_incomplete";
}

type ListItem = { readonly machine_id: string; readonly session_id: string };

// 本人のマシンの、相談 1 つの差分。仕事のリポジトリを名指しで選んでいない委任には、無いときと同じに空を返す（I36）
export const consultationDiffsListHandler: Handler = async (raw, ctx) => {
  const item = raw as ListItem;
  const { principal } = ctx;
  const empty: HandlerOutput = { result: { ok: true, items: [], next_cursor: null }, writes: [] };
  if ((principal.kind !== "human" && principal.kind !== "delegation") || !localReadAllowed(principal, principal.userId)) return empty;
  const machine = (await readOwnerMachines(ctx.db, principal.userId)).find((m) => m.state !== "deleted" && m.machine_id === item.machine_id);
  const sessionId = parseId("ses", item.session_id);
  if (machine === undefined || sessionId === null || (await hiddenContainers(ctx, [machine.machine_id])).has(sessionId)) return empty;
  const session = (await load<SessionContainerRow>(ctx.db, sessionContainerCodec, sessionContainerKey({ machine_id: machine.machine_id, session_id: sessionId }), "local"))?.row;
  const row = session?.consultation === undefined ? null : await readDiff(ctx.db, machine.machine_id, sessionId, ctx.clock.epochMs());
  if (row === null || session?.consultation === undefined) return empty;
  return { result: { ok: true, items: [{ machine_id: row.machine_id, session_id: row.session_id, theme_id: session.consultation.theme_id, ...row.diff, received_at: row.received_at }], next_cursor: null }, writes: [] };
};

import { createHash } from "node:crypto";
import type { sessionHandoffGetRequest, SessionHandoffDocument, sessionHandoffsRequest } from "@nd-factory/contracts/machine-endpoint";
import { REPOSITORY_UNREGISTERED } from "@nd-factory/contracts/reasons";
import type { refusal } from "@nd-factory/contracts/refusal";
import { type ContinueFrom, type MachineRow, SESSION_HANDOFFS_LIST_MAX, type SessionContainerRow, sessionContainerCodec, sessionContainerKey, sessionHandoffCodec, sessionHandoffKey, sessionHandoffPrefix, type SessionHandoffRow } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeOne } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type { z } from "zod";
import { readOwnerMachines } from "../machines/rows.ts";
import { load, loadAll, loadProject, repositoriesOf } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import { hiddenContainers, readContainers } from "./consultations.ts";
import { EMPTY_LIST, readsOwnLocal } from "./visibility.ts";
import { ANY, isMovedAway } from "./rows.ts";
import { patched, write } from "./session-containers/rows.ts";

// 前のセッションから続ける（#1162。docs/nd-factory/detail/session-handoffs.md の「前のセッションから続ける」）。
// 引継ぎ文書の写しを、持ち主だけが読める行に、セッションと文書ごとに最新の 1 つ持つ。正本はコンテナの中の文書のままで、
// 前のコンテナが止まっているか別のマシンにあっても、新しいセッションへ渡すために持つ

// 写しを残す長さ（秒）。最後に届いてから 30 日。セッションを削除すると、待たずに消す
const HANDOFF_RETENTION_SECONDS = 30 * 86_400;
const sameRepository = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** セッション 1 つの写し。期限を過ぎてまだ消えていない行は除く */
async function readHandoffs(db: Db, machineId: string, sessionId: string, nowMs: number): Promise<SessionHandoffRow[]> {
  return (await loadAll<SessionHandoffRow>(db, sessionHandoffCodec, `MACHINE#${machineId}`, sessionHandoffPrefix(sessionId), "local")).map((l) => l.row).filter((row) => row.expire_at * 1000 > nowMs);
}

// テーマの相談（ミッションのセッションでない相談）か。引継ぎ文書を持たない
const isThemeTalk = (row: SessionContainerRow): boolean => row.consultation !== undefined && row.consultation.mission !== true;

// 写しを渡してよいセッションか。持ち主が今もそのチームの席を持ち、プロジェクトがセッションの後でほかのチームへ移っていない、テーマの相談でないセッション
async function handable(db: Db, userId: string, row: SessionContainerRow): Promise<boolean> {
  if (isThemeTalk(row)) return false;
  const project = await loadProject(db, row.project_id);
  return project?.row.current_team_id === row.team_id && (await seatOf(db, row.team_id as Id<"team">, userId as Id<"usr">)) !== null;
}

// 持ち主のどれかのマシンにある、指したセッション
async function findOwnSession(db: Db, userId: string, sessionId: string): Promise<SessionContainerRow | null> {
  for (const machine of (await readOwnerMachines(db, userId as Id<"usr">)).filter((m) => m.state !== "deleted")) {
    const row = (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machine.machine_id, session_id: sessionId }), "local"))?.row;
    // 別の PC へ移した後の行は、続きの元にしない
    if (row !== undefined && !isMovedAway(row)) return row;
  }
  return null;
}

export type ContinuedFrom = { readonly session: SessionContainerRow; readonly handoff: SessionHandoffRow; readonly check: TransactItem };

/**
 * 「前のセッションから続ける」で選んだ文書を、新しいセッションへ渡せるか。前のセッションが持ち主のもので、同じプロジェクトにあり、
 * 選んだ文書の写しが新しいセッションのリポジトリのものなら、前のセッションと写しを返す。check は、確定まで写しが残っていることの条件
 */
export async function continuedFrom(db: Db, userId: string, target: { readonly projectId: string; readonly teamId: string; readonly repository: string }, from: ContinueFrom, nowMs: number): Promise<ContinuedFrom | null> {
  const session = await findOwnSession(db, userId, from.session_id);
  if (session === null || session.project_id !== target.projectId || session.team_id !== target.teamId || !(await handable(db, userId, session))) return null;
  const handoff = (await load<SessionHandoffRow>(db, sessionHandoffCodec, sessionHandoffKey({ machine_id: session.machine_id, session_id: session.session_id, name: from.name }), "local"))?.row;
  if (handoff === undefined || handoff.expire_at * 1000 <= nowMs || !sameRepository(handoff.repository, target.repository)) return null;
  return { session, handoff, check: { table: "local", op: "check", key: sessionHandoffKey(handoff), condition: cond.exists("pk"), onConflict: "rebuild" } };
}

type ListItem = { readonly project_id: string; readonly repository: string };

// 持ち主の引継ぎ文書の写しを、プロジェクトとリポジトリで絞って返す。本文は返さない。最後に書いた時刻（無ければ届いた時刻）の新しい順
export const sessionHandoffsListHandler: Handler = async (raw, ctx) => {
  const item = raw as ListItem;
  const { principal } = ctx;
  if (!readsOwnLocal(principal)) return EMPTY_LIST;
  const nowMs = ctx.clock.epochMs();
  const machines = (await readOwnerMachines(ctx.db, principal.userId)).filter((m) => m.state !== "deleted");
  const hidden = await hiddenContainers(ctx);
  const sessions = (await Promise.all(machines.map((m) => readContainers(ctx.db, m.machine_id)))).flat().filter((row) => row.project_id === item.project_id && !isMovedAway(row) && !hidden.has(row.session_id));
  const usable = await Promise.all(sessions.map((row) => handable(ctx.db, principal.userId, row)));
  const found = await Promise.all(sessions.filter((_, k) => usable[k]).map(async (session) => (await readHandoffs(ctx.db, session.machine_id, session.session_id, nowMs)).filter((h) => sameRepository(h.repository, item.repository)).map((handoff) => ({ session, handoff }))));
  const lastOf = ({ handoff }: { handoff: SessionHandoffRow }): string => handoff.written_at ?? handoff.received_at;
  const all = found.flat().sort((a, b) => lastOf(b).localeCompare(lastOf(a)));
  const remaining = all.length - SESSION_HANDOFFS_LIST_MAX;
  const items = all.slice(0, SESSION_HANDOFFS_LIST_MAX).map(({ session, handoff }, k) => ({
    machine_id: session.machine_id,
    session_id: session.session_id,
    short_id: session.short_id ?? null,
    session_name: session.name ?? null,
    session_state: session.state,
    repository: handoff.repository,
    name: handoff.name,
    purpose: handoff.purpose,
    written_at: handoff.written_at,
    received_at: handoff.received_at,
    ...(k === 0 && remaining > 0 ? { handoffs_remaining: remaining } : {}),
  }));
  return { result: { ok: true, items, next_cursor: null }, writes: [] };
};

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

/** 受けた結果。reduced は、登録していないリポジトリの文書（unregistered はその名前）の写しを残さなかった */
type HandoffsOutcome = { readonly result: "recorded" | "closed" } | (z.infer<typeof refusal> & { readonly result: "reduced"; readonly unregistered: readonly string[] });

const sha256Of = (body: string): string => createHash("sha256").update(body, "utf8").digest("hex");

/** 送られた写しの形の照らし。名前が重なるか、本文と SHA-256 が合わなければ false */
export const handoffsConsistent = (handoffs: readonly SessionHandoffDocument[]): boolean => new Set(handoffs.map((h) => h.name)).size === handoffs.length && handoffs.every((h) => sha256Of(h.body) === h.sha256);

/**
 * セッション 1 つの写しを、送られた一覧にそろえる。同じ SHA-256 のものは書かず、無くなった名前の写しは消す。全部でない印（complete が false）の一覧では、載っていない写しを残す。
 * このマシンに無いセッションとテーマの相談の写しは受けない（closed）。プロジェクトに登録していないリポジトリの文書は書かず、その数をセッションの行に残し、数と理由と名前を返す
 */
export async function sessionHandoffsCreate(db: Db, machineId: Id<"mch">, request: z.infer<typeof sessionHandoffsRequest>, nowMs: number): Promise<HandoffsOutcome> {
  const session = (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: request.session_id }), "local"))?.row;
  if (session === undefined || isThemeTalk(session) || session.state === "deleting") return { result: "closed" };
  const registered = (await repositoriesOf(db, session.project_id)).map((r) => r.row.github_repo);
  const isRegistered = (h: SessionHandoffDocument): boolean => registered.some((repo) => sameRepository(repo, h.repository));
  const sent = request.handoffs.filter(isRegistered);
  const unregistered = request.handoffs.filter((h) => !isRegistered(h)).map((h) => h.name);
  const before = await loadAll<SessionHandoffRow>(db, sessionHandoffCodec, `MACHINE#${machineId}`, sessionHandoffPrefix(session.session_id), "local");
  const received_at = new Date(nowMs).toISOString();
  const puts = sent
    .filter((h) => !before.some(({ row }) => row.name === h.name && row.sha256 === h.sha256 && sameRepository(row.repository, h.repository)))
    .map((h): TransactItem => ({ ...putIfAbsent({ table: "local", item: rowToCreate(sessionHandoffCodec, { version: 1, machine_id: machineId, session_id: session.session_id, ...h, received_at, expire_at: Math.floor(nowMs / 1000) + HANDOFF_RETENTION_SECONDS }), onConflict: "fail" }), condition: ANY }));
  const deletes = (request.complete === false ? [] : before).filter(({ row }) => !sent.some((h) => h.name === row.name)).map(({ row }): TransactItem => ({ table: "local", op: "delete", key: sessionHandoffKey(row), condition: ANY, onConflict: "fail" }));
  // 1 行ずつ書く。本文が大きく、まとめるとトランザクションの大きさの上限に当たりうる。途中で外れたら、マシンが同じ要求を送り直す
  for (const item of [...puts, ...deletes]) if (!(await writeOne(db, item)).ok) throw new Error("引継ぎ文書の写しの書き込みが外れた");
  const count = unregistered.length === 0 ? undefined : unregistered.length;
  if (session.handoffs_unregistered !== count) {
    const item = count === undefined ? patched(session, {}, received_at, ["handoffs_unregistered"]) : patched(session, { handoffs_unregistered: count }, received_at);
    if (!(await write(db, item))) throw new Error("写しを残さなかった引継ぎ文書の数の書き込みが外れた");
  }
  return count === undefined ? { result: "recorded" } : { result: "reduced", reason: REPOSITORY_UNREGISTERED.code, next: "register", detail: { remaining: count }, unregistered };
}

export type HandedHandoff = { readonly handoff: { readonly repository: string; readonly name: string; readonly body: string; readonly sha256: string }; readonly fromSessionId: string } | null;

/** 始める途中のセッション 1 つの、選ばれた文書。今の世代の start で、渡してよいときだけ返す */
export async function sessionHandoffGet(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: z.infer<typeof sessionHandoffGetRequest>, nowMs: number): Promise<HandedHandoff> {
  const row = (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machine.machine_id, session_id: request.session_id }), "local"))?.row;
  if (row?.continue_from === undefined || row.generation !== request.generation || row.instruction !== "start" || !(await handable(db, machine.user_id, row))) return null;
  const from = await continuedFrom(db, machine.user_id, { projectId: row.project_id, teamId: row.team_id, repository: row.repository }, row.continue_from, nowMs);
  if (from === null) return null;
  const { repository, name, body, sha256 } = from.handoff;
  return { handoff: { repository, name, body, sha256 }, fromSessionId: from.session.session_id };
}

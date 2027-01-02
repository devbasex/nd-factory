import { isPausedContainer, sessionContainerCodec, sessionContainerKey, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { isFromTab, type Principal } from "@nd-factory/core/auth";
import { cond, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { load } from "../../projects/rows.ts";
import { seatOf } from "../../teams/seats-of.ts";
import { readContainers } from "../consultations.ts";
import { interruptedHandover } from "../handovers.ts";

// セッションのコンテナの行の読み書きと、断り・受け付けの答え。どの領域からも使う

export const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });

export const NOT_FOUND = refuse(404, "not_found");

export const STATE_MISMATCH = refuse(409, "state_mismatch");

export const accepted = (row: Pick<SessionContainerRow, "session_id" | "state">, writes: readonly TransactItem[] = []): HandlerOutput => ({ result: { ok: true, item: { session_id: row.session_id, state: row.state } }, writes });

export const readContainer = async (db: Db, machineId: string, sessionId: string): Promise<SessionContainerRow | null> => (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: sessionId }), "local"))?.row ?? null;

export type Patch = Partial<Pick<SessionContainerRow, "state" | "step" | "problem" | "unsaved" | "generation" | "instruction" | "confirmed" | "team_id" | "repository_facts" | "secret_ids" | "account_secrets_seen" | "secrets_revision" | "secrets_revised_at" | "secrets_placed" | "secrets_noticed" | "live_secrets" | "project_image" | "docker_problem" | "handoffs_unregistered" | "refusals" | "clouds" | "push" | "handover" | "continued_run" | "dismissed_runs" | "dismissed_items" | "escalated_failures" | "failure_due" | "queue_order" | "queue_adds" | "resumed_at" | "restart_at" | "fell_at" | "start_automatic" | "resume_wanted_at" | "resume_answered_at" | "resume_declined_at" | "standby_at" | "paused_at" | "unpaused_at" | "force" | "stop_left" | "stopped_local_env" | "context_extension" | "consultation" | "first_message" | "first_message_from" | "moving_to" | "moved_to" | "moved_from" | "carried" | "carry_settled">>;

// 読んだ版を条件に書き換える。並んだ 2 つの指示の片方だけが通る。removes は消す欄
// 会話が終わる状態になるときは、延長の待ちも消す（一時停止では残す）。再開した後の会話に、前の会話の待ちを見せない。
// 会話へ知らせた断りは、止まった後も持ち主が読めるように残し、再開を始めるときに消す
export const patched = (row: SessionContainerRow, patch: Patch, now: string, removes: readonly (keyof Patch)[] = []): TransactItem => ({
  table: "local",
  op: "update",
  key: sessionContainerKey(row),
  update: [...Object.entries({ ...patch, updated_at: now }).map(([path, value]) => ({ kind: "set" as const, path, value })), ...[...removes, ...(row.context_extension !== undefined && patch.state !== undefined && patch.state !== "running" && !isPausedContainer({ state: patch.state }) ? ["context_extension" as const] : []), ...(row.refusals !== undefined && patch.state === "resuming" ? ["refusals" as const] : [])].map((path) => ({ kind: "remove" as const, path })), { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
  onConflict: "state_mismatch",
  ...(patch.state === undefined || patch.state === row.state ? {} : { stateChange: { from: row.state, to: patch.state } }),
});

// 人の文か回答での再開の印（#3599・#3834）
const RESUME_MARKS = ["resume_wanted_at", "resume_answered_at", "resume_declined_at"] as const satisfies readonly (keyof Patch)[];

/** 行に付いている、再開を求めた印の欄。断られたとき・「停止」を押したとき・再開しないときに消す */
export const wantedMarks = (row: SessionContainerRow): ("resume_wanted_at" | "resume_answered_at")[] => (["resume_wanted_at", "resume_answered_at"] as const).filter((key) => row[key] !== undefined);

/** AI か仕組みの頼みが、ストレージの空くのを待っている行か。移動済みの行は、別の PC で再開する頼みが、移す先のこの PC で待っている */
export const isSpaceAwaited = (row: SessionContainerRow): boolean => row.problem?.waiting?.resumes === true && row.instruction === null && (row.state === "failed" || row.state === "moved");

/** 始める指示に付ける、人でなく AI か仕組みが頼んだ印。つないだタブからの AI の操作も、AI の頼みに数える */
export const automaticBy = (principal: Principal): Pick<Patch, "start_automatic"> => (principal.kind === "human" && !isFromTab(principal) ? {} : { start_automatic: true });

// マシンへの新しい指示。前の世代の知らせは、この後は受けない
export function instruct(row: SessionContainerRow, patch: Required<Pick<Patch, "state" | "step" | "instruction">> & Pick<Patch, "confirmed" | "team_id" | "secret_ids" | "clouds" | "push" | "handover" | "continued_run" | "resumed_at" | "restart_at" | "resume_declined_at" | "start_automatic" | "force" | "problem">, now: string): HandlerOutput {
  // push の間に別の指示を出すと、push の知らせは受けない。終わっていても、同じコミットの push はやり直せる
  const interrupted = row.instruction === "push" && row.push !== undefined ? { push: { ...row.push, state: "failed" as const, problem: { code: "push_failed" as const, text: "" } } } : {};
  const run = row.instruction === "run" && row.continued_run !== undefined ? { continued_run: { ...row.continued_run, state: "failed" as const, problem: { code: "run_not_started" as const, text: "" }, at: now } } : {};
  // 渡す Issue の間に別の指示を出すと、渡す文を消し、もう渡さない。渡した後なら、作ったかを確かめられないと残す
  const handed = interruptedHandover(row);
  const cut = handed === null ? {} : { handover: handed };
  const next = { ...interrupted, ...run, ...cut, problem: null, unsaved: null, confirmed: null, generation: row.generation + 1, ...patch };
  // 再起動の途中に別の指示（停止・削除など）を出したら、止まった後に再開しない。強制の印は、強制でない指示で消す
  // 前に止めたときの支度の残りは、次の指示で消す
  // 別の PC へ移す準備の印は、次の指示で消す（移す先は、もう動かしてよい行に替われない）
  // 人の文か回答が再開を求めた印は、次の指示で消す。始める指示なら果たしていて、「停止」なら後から押した停止が新しい意思である（#3599）
  // 待機モードの印は、次の指示で消す（再開の手順がコンテナの中の印を消し、nd ランタイムが知らせ直す）
  const removes: (keyof Patch)[] = [...(row.restart_at !== undefined && patch.restart_at === undefined ? ["restart_at" as const] : []), ...(row.force !== undefined && patch.force === undefined ? ["force" as const] : []), ...(row.stop_left === undefined ? [] : ["stop_left" as const]), ...(row.stopped_local_env === undefined ? [] : ["stopped_local_env" as const]), ...(row.standby_at === undefined ? [] : ["standby_at" as const]), ...(row.fell_at === undefined ? [] : ["fell_at" as const]), ...(row.start_automatic !== undefined && patch.start_automatic === undefined ? ["start_automatic" as const] : []), ...RESUME_MARKS.filter((key) => row[key] !== undefined && !(key in patch)), ...(row.moving_to === undefined ? [] : ["moving_to" as const])];
  const kept = Object.fromEntries(Object.entries(row).filter(([key]) => !(removes as string[]).includes(key))) as SessionContainerRow;
  return accepted({ ...kept, ...next }, [patched(row, next, now, removes)]);
}

export const isActive = (row: SessionContainerRow): boolean => row.state === "preparing" || row.state === "resuming" || row.state === "running" || isPausedContainer(row);

// このマシンで動いているか準備しているか、一時停止しているセッションの数
export const countActiveContainers = async (db: Db, machineId: string): Promise<number> => (await readContainers(db, machineId)).filter(isActive).length;

// ほかの書き込みと並んで外れたら false（次のハートビートか、送り直しで続ける）
export const write = async (db: Db, item: TransactItem): Promise<boolean> => (await writeAtomically(db, [item])).ok;

// 持ち主の席が無くなったチームの、動いているか準備しているセッションの ID。渡したシークレットを使い続けさせないために止める（secrets.md の「消す・移す・外れる」）
export const seatlessSessions = (db: Db, userId: Id<"usr">, rows: readonly SessionContainerRow[]): Promise<ReadonlySet<string>> => seatlessOf(db, userId, rows.filter(isActive));

// 状態によらず、持ち主の席が無いチームのセッション
export async function seatlessOf(db: Db, userId: Id<"usr">, rows: readonly SessionContainerRow[]): Promise<ReadonlySet<string>> {
  const teams = [...new Set(rows.map((row) => row.team_id as Id<"team">))];
  const seats = await Promise.all(teams.map((id) => seatOf(db, id, userId)));
  return new Set(rows.filter((row) => seats[teams.indexOf(row.team_id as Id<"team">)] === null).map((row) => row.session_id));
}

/** ミッションのセッションの行か。状態は見ない */
export const isMissionRow = (row: SessionContainerRow): boolean => row.consultation?.mission === true;

import type { sessionCarryClaimRequest } from "@nd-factory/contracts/machine-endpoint";
import { type MachineRow, sessionContainerKey, type SessionContainerRow, sessionContainerWriterOf } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { z } from "zod";
import { patched, readContainer } from "./containers.ts";

// 停止中のセッションを別の PC で再開するときの、行の決まり（docs/nd-factory/session-move.md の「2 台で動かさない守り」）。
// 移す準備の間は、元の行が moving_to（移す先）を、移す先の行が moved_from（元の PC）を持つ。元の行の moving_to がある間だけ、移す先は動かしてよい行に替われる。
// 元の行が動くか指示を受けたら moving_to を消すので、移す先は、まとめた後に中身の変わったセッションを起こせない

/** 移す先の行に写す欄。ほかは、元の PC のコンテナと、その指示だけの値である */
const carriedColumns = ({ session_id, project_id, repository, branch, name, started_by, short_id, repository_facts, account_group, account_group_inherited, consultation, push, handover, secrets_noticed, dismissed_runs, dismissed_items, escalated_failures, continue_from, first_message, first_message_from, mission_session_id, connector_team_id, created_at }: SessionContainerRow) => ({ session_id, project_id, repository, branch, name, started_by, short_id, repository_facts, account_group, account_group_inherited, consultation, push, handover, secrets_noticed, dismissed_runs, dismissed_items, escalated_failures, continue_from, first_message, first_message_from, mission_session_id, connector_team_id, created_at });

type Given = Pick<SessionContainerRow, "team_id" | "secret_ids" | "clouds" | "carried"> & Partial<Pick<SessionContainerRow, "repository_facts" | "start_automatic">>;

/**
 * 移す準備を始める書き込み。元の行に印を付けて前の失敗の理由を消し、移す先に始める指示を持つ行を作る。before は移す先に残る移動済みの行（前に移してきたことがある）で、置き換える。
 * 世代は、移す先の PC が前に受けた指示より必ず新しくする
 */
export function moveWrites(source: SessionContainerRow, target: Pick<MachineRow, "machine_id">, before: SessionContainerRow | undefined, given: Given, now: string): { readonly row: Pick<SessionContainerRow, "session_id" | "state">; readonly writes: readonly TransactItem[] } {
  const columns = Object.fromEntries(Object.entries(carriedColumns(source)).filter(([, value]) => value !== undefined)) as ReturnType<typeof carriedColumns>;
  const row: Omit<SessionContainerRow, "incarnation" | "schema_version"> = {
    ...columns,
    ...given,
    version: (before?.version ?? 0) + 1,
    machine_id: target.machine_id,
    moved_from: source.machine_id,
    state: "resuming",
    step: "image",
    problem: null,
    unsaved: null,
    generation: Math.max(source.generation, before?.generation ?? 0) + 1,
    instruction: "start",
    confirmed: null,
    resumed_at: now,
    updated_at: now,
  };
  const put = putIfAbsent({ table: "local", item: rowToCreate(sessionContainerWriterOf(row), row), onConflict: "state_mismatch" });
  return { row, writes: [patched(source, { moving_to: target.machine_id, problem: null }, now, ["fell_at"]), before === undefined ? put : { ...put, condition: cond.eq("version", before.version), stateChange: { from: before.state, to: row.state } }] };
}

/** この行へ移す準備の途中なら、元の行。移していないか、もう動かしてよい行に替わったか、取りやめていれば null */
export async function openSourceOf(db: Db, row: SessionContainerRow): Promise<SessionContainerRow | null> {
  const source = row.moved_from === undefined ? null : await readContainer(db, row.moved_from, row.session_id);
  return source?.moving_to === row.machine_id ? source : null;
}

type Failed = Pick<SessionContainerRow, "step" | "problem"> & Partial<Pick<SessionContainerRow, "repository_facts">>;

// 移す先の行を、動かさない行にする。途中まで作ったコンテナが動いていれば止めさせるために、行は消さずに移動済みで残す
const retired = (target: SessionContainerRow, sourceId: string, now: string, failed: Failed = { step: null, problem: null }): TransactItem =>
  patched(target, { state: "moved", moved_to: sourceId as SessionContainerRow["machine_id"], instruction: null, confirmed: null, ...failed }, now, ["moved_from", "carried"]);

/** 元の行から移す準備の印を消すときに、一緒に書く移す先の行。準備の途中でなければ空 */
export async function retireTargetOf(db: Db, source: SessionContainerRow, now: string): Promise<readonly TransactItem[]> {
  const target = source.moving_to === undefined ? null : await readContainer(db, source.moving_to, source.session_id);
  return target?.moved_from === source.machine_id ? [retired(target, source.machine_id, now)] : [];
}

/** 移す準備を取りやめ、元の行を停止中に戻す書き込み。元の行からも移す先の行からも呼べる。準備の途中でなければ null */
export async function cancelMove(db: Db, row: SessionContainerRow, now: string): Promise<readonly TransactItem[] | null> {
  const source = row.moving_to === undefined ? await openSourceOf(db, row) : row;
  return source === null ? null : [patched(source, {}, now, ["moving_to"]), ...(await retireTargetOf(db, source, now))];
}

/** 移す先の準備が失敗したときの書き込み。元の行は停止中のまま理由を持ち、もう一度移すか、元の PC で再開できる */
export const failedMoveWrites = (source: SessionContainerRow, target: SessionContainerRow, failed: Failed, now: string): readonly TransactItem[] => [patched(source, { problem: failed.problem }, now, ["moving_to"]), retired(target, source.machine_id, now, failed)];

type Claim = { readonly result: "granted" | "closed"; readonly writes: readonly TransactItem[] };
const CLOSED: Claim = { result: "closed", writes: [] };

/**
 * Claude Code とスーパーバイザーを起こす直前の確かめ。このマシンに行の無いセッションは null。今の世代の始める指示なら通し、移す先からなら、
 * 同じトランザクションで元の行を移動済みにする。応答が届かずに確かめ直した回も通す。どの回も、読んだ行のままであることを条件にする
 */
export async function claimSession(db: Db, machineId: string, request: z.infer<typeof sessionCarryClaimRequest>, now: string): Promise<Claim | null> {
  const row = await readContainer(db, machineId, request.session_id);
  if (row === null) return null;
  if (row.generation !== request.generation || row.instruction !== "start") return CLOSED;
  const unchanged: TransactItem = { table: "local", op: "check", key: sessionContainerKey(row), condition: cond.eq("version", row.version), onConflict: "fail" };
  const source = row.moved_from === undefined ? null : await readContainer(db, row.moved_from, row.session_id);
  // 移していないか、元の行を消した後か、もう動かしてよい行に替わっている
  if (source === null || source.moved_to === row.machine_id) return { result: "granted", writes: [unchanged] };
  if (source.moving_to !== row.machine_id) return CLOSED;
  return { result: "granted", writes: [unchanged, patched(source, { state: "moved", moved_to: row.machine_id, carry_settled: false, step: null, problem: null }, now, ["moving_to"])] };
}

/** 元の PC に残る分を、まだ消してはいけないか。移した先が受け取り終えていない間が当たる。移した先の行がもう無ければ、受け取る所が無いので消してよい */
export const isAwaited = async (db: Db, row: SessionContainerRow): Promise<boolean> => row.carry_settled === false && row.moved_to !== undefined && (await readContainer(db, row.moved_to, row.session_id)) !== null;

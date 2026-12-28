import { isAcceptanceOrigin, type LocalInputRow, sessionContainerCodec, sessionContainerKey, type SessionContainerRow, STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import { ACCEPTANCE_START_PREFIX, acceptanceStartCodec, acceptanceStartKey, type AcceptanceStartRow } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { cond, replaceRead, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { load, loadAll, type Loaded } from "../projects/rows.ts";
import { isExpired, readInput } from "./rows.ts";

// 受け入れテストを始めた記録（docs/nd-factory/detail/acceptance-tests.md の「置き場所」）。一覧・「テスト開始」・検証依頼を承認待ちから外す判定が、同じ決まりで読む。
// 通知を送る関数も startedTestOf を使うので、その経路で読むのは 1 行ずつ（GetItem）だけにする。始める操作は acceptance-start-handler.ts に分けてある

export type Delivery = { readonly state: LocalInputRow["state"]; readonly failure: NonNullable<LocalInputRow["failure"]> | null };
export type Started = { readonly row: AcceptanceStartRow; readonly delivery: Delivery };

/** リポジトリの名前は大文字と小文字を見分けない */
export const testKeyOf = (github: string, testId: string): string => `${github.toLowerCase()}#${testId}`;

/** 送った文が届いたか。届かないまま文の期限が切れていれば null */
async function deliveryOf(db: Db, row: AcceptanceStartRow, nowMs: number): Promise<Delivery | null> {
  if (row.delivered_at !== null) return { state: "delivered", failure: null };
  const input = await readInput(db, row.machine_id, row.input_id, nowMs);
  return input === null ? null : { state: input.state, failure: input.failure ?? null };
}

/**
 * 今も始めているテストなら、文が届いたかを添えて返す。始めていないものとするのは、記録か文の期限が切れた・始めたセッションが削除された・文を取り下げた・
 * 文が渡る前にセッションが止まった（再開できなかったときを含む）の、どれか
 */
export async function startedOf(db: Db, row: AcceptanceStartRow, nowMs: number): Promise<Started | null> {
  if (isExpired(row.expire_at, nowMs)) return null;
  const [container, delivery] = await Promise.all([load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey(row), "local"), deliveryOf(db, row, nowMs)]);
  if (container === null || delivery === null || delivery.state === "withdrawn") return null;
  return delivery.state === "pending" && STOPPED_CONTAINER_STATES.includes(container.row.state) ? null : { row, delivery };
}

const loadStarts = (db: Db, userId: string): Promise<Loaded<AcceptanceStartRow>[]> => loadAll<AcceptanceStartRow>(db, acceptanceStartCodec, `USER#${userId}`, ACCEPTANCE_START_PREFIX, "local");

/** 持ち主が始めたテスト。キーは testKeyOf */
export async function readStarts(db: Db, userId: string, nowMs: number): Promise<ReadonlyMap<string, Started>> {
  const read = await Promise.all((await loadStarts(db, userId)).map(({ row }) => startedOf(db, row, nowMs)));
  return new Map(read.flatMap((started) => (started === null ? [] : [[testKeyOf(started.row.github, started.row.test_id), started] as const])));
}

/** 持ち主が始めたテスト 1 つの記録。始めていなければ null。「このテストは要らない」（drop）は、テストを始めた記録に数えない */
export async function startedTestOf(db: Db, key: Pick<AcceptanceStartRow, "user_id" | "github" | "test_id">, nowMs: number): Promise<Loaded<AcceptanceStartRow> | null> {
  const read = await load<AcceptanceStartRow>(db, acceptanceStartCodec, acceptanceStartKey(key), "local");
  return read === null || read.row.kind !== "test" || (await startedOf(db, read.row, nowMs)) === null ? null : read;
}

/** 会話に渡った文の行から、始めた記録に届いた時刻を書く。文の行は 24 時間で消えるので、記録にも残す */
export async function acceptanceDeliveredWrites(db: Db, userId: Id<"usr">, delivered: readonly LocalInputRow[], nowMs: number): Promise<TransactItem[]> {
  const inputIds = new Set(delivered.filter(({ origin }) => isAcceptanceOrigin(origin)).map(({ input_id }) => input_id as string));
  if (inputIds.size === 0) return [];
  return (await loadStarts(db, userId))
    .filter(({ row }) => inputIds.has(row.input_id))
    .map((read) => replaceRead({ table: "local", codec: acceptanceStartCodec, read, next: { ...read.row, delivered_at: new Date(nowMs).toISOString() }, onConflict: "fail" }));
}

/** そのセッションの一覧から外れたテストの、始めた記録を消す。ほかのセッションで始めた記録は残す */
export async function deleteStarts(db: Db, userId: string, sessionId: string, github: string, isGone: (testId: string) => boolean): Promise<void> {
  const gone = (await loadStarts(db, userId)).filter(({ row }) => row.session_id === sessionId && row.github.toLowerCase() === github.toLowerCase() && isGone(row.test_id));
  // 読んだ後に始め直した記録は消さない
  for (const { row } of gone) await writeAtomically(db, [{ table: "local", op: "delete", key: acceptanceStartKey(row), condition: cond.eq("start_id", row.start_id), onConflict: "fail" }]);
}

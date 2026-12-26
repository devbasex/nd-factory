import { type LocalInputRow, sessionContainerCodec, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import { ACCEPTANCE_START_PREFIX, acceptanceStartCodec, acceptanceStartKey, type AcceptanceStartRow } from "@nd-factory/contracts/rows/local/acceptance-tests";
import type { Db } from "@nd-factory/core/db";
import { load, loadAll, type Loaded } from "../projects/rows.ts";
import { isExpired, readInput } from "./rows.ts";

// 受け入れテストを始めた記録の読み取り（docs/nd-factory/detail/acceptance-tests.md の「置き場所」）。一覧と、検証依頼を承認待ちから外す判定が、同じ決まりで読む。
// 通知を送る関数も使うので、読むのは 1 行ずつ（GetItem）だけにする（loadAll を使う readStarts を除く）

type Delivery = { readonly state: LocalInputRow["state"]; readonly failure: NonNullable<LocalInputRow["failure"]> | null };
export type Started = { readonly row: AcceptanceStartRow; readonly delivery: Delivery };

/** リポジトリの名前は大文字と小文字を見分けない */
export const testKeyOf = (github: string, testId: string): string => `${github.toLowerCase()}#${testId}`;

/** 送った文が届いたか。届かないまま文の期限が切れていれば null */
async function deliveryOf(db: Db, row: AcceptanceStartRow, nowMs: number): Promise<Delivery | null> {
  if (row.delivered_at !== null) return { state: "delivered", failure: null };
  const input = await readInput(db, row.machine_id, row.input_id, nowMs);
  return input === null ? null : { state: input.state, failure: input.failure ?? null };
}

/** 今も始めているか。始めたセッションが削除されたか、文が届かないまま期限が切れた記録は、始めていないものとして null */
async function startedOf(db: Db, row: AcceptanceStartRow, nowMs: number): Promise<Started | null> {
  if (isExpired(row.expire_at, nowMs)) return null;
  const [container, delivery] = await Promise.all([load(db, sessionContainerCodec, sessionContainerKey(row), "local"), deliveryOf(db, row, nowMs)]);
  return container === null || delivery === null ? null : { row, delivery };
}

/** 持ち主が始めたテスト */
export async function readStarts(db: Db, userId: string, nowMs: number): Promise<ReadonlyMap<string, Started>> {
  const rows = await loadAll<AcceptanceStartRow>(db, acceptanceStartCodec, `USER#${userId}`, ACCEPTANCE_START_PREFIX, "local");
  const read = await Promise.all(rows.map(({ row }) => startedOf(db, row, nowMs)));
  return new Map(read.flatMap((started) => (started === null ? [] : [[testKeyOf(started.row.github, started.row.test_id), started] as const])));
}

/** 持ち主が始めたテスト 1 つの記録。始めていなければ null。「このテストは要らない」（drop）は、テストを始めた記録に数えない */
export async function startedTestOf(db: Db, key: Pick<AcceptanceStartRow, "user_id" | "github" | "test_id">, nowMs: number): Promise<Loaded<AcceptanceStartRow> | null> {
  const read = await load<AcceptanceStartRow>(db, acceptanceStartCodec, acceptanceStartKey(key), "local");
  return read === null || read.row.kind !== "test" || (await startedOf(db, read.row, nowMs)) === null ? null : read;
}

import { chunkRequest, TAIL_BYTES, type ChunkItem, type ChunkResponse } from "@nd-factory/contracts/machine-endpoint";
import type { LocalSessionRow } from "@nd-factory/contracts/rows/local";
import { transactionsOf, withMarks } from "@nd-factory/core/change-marks";
import { TRANSACT_MAX_ITEMS, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { createHash } from "node:crypto";
import type { Machine } from "../machines/machine-form.ts";
import { addStoredBytes, judgeStorage, storedBytesIn30Days } from "./quota.ts";
import { retentionOf, type Retention } from "./consultations.ts";
import { moveConversation, readPosition } from "./conversation-form.ts";
import { buildAccept, hasTailRow, liveFile, machineStatusWrites, readSession, readTail } from "./rows.ts";

// チャンクの受け取り（エンドポイント machine の machine.local_messages.create）。本文の中身は読まない。読むのはメタデータと、本文の長さと SHA-256 だけ（決定 4）。
// チャンクごとに位置と直前の 4 KB の要約値で照合し、受けるチャンクの書き込みを返す。自分では書かない（手元のマシンのモジュールがマシンの行の照合の書き込みと 1 回で書く）

// 1 つのトランザクションの大きさの上限（DynamoDB の 4 MB）
const TRANSACT_MAX_BYTES = 4 * 1024 * 1024;
// 本文のほかに 1 項目が持つ列（鍵・メタデータ・files の写像）の見積もり
const ITEM_OVERHEAD_BYTES = 8 * 1024;
// 手元のマシンのモジュールが同じトランザクションに入れる項目（新しい形のマシンの、照合の行・proof の行・保存した量の行・マシンの行と、操作の記録と、PC の変化の印の行）
const RESERVED_ITEMS = 6;

type FileCursor = LocalSessionRow["files"][string];

export type OffsetVerdict =
  | { readonly kind: "accept" }
  | { readonly kind: "duplicate"; readonly nextOffset: number }
  | { readonly kind: "gap"; readonly expectedOffset: number }
  | { readonly kind: "changed"; readonly expectedOffset: number };

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// 位置と、末尾の 4 KB（続く本文の行が無いか TTL を過ぎていれば空）の要約値で、チャンクを受けるかを決める。行を読み書きしない
export function judgeOffset(file: FileCursor | undefined, tail: Uint8Array, env: { readonly offset: number; readonly length: number; readonly sha256: string; readonly prev_tail_sha256: string }, gap: boolean): OffsetVerdict {
  // 行に無い ID（新しい ID と、行から落とした ID の続き）は要約値を照合せずに受ける
  if (file === undefined) return { kind: "accept" };
  const next = file.next_offset;
  if (env.offset === next) {
    if (gap) return { kind: "accept" };
    // 直前のバイト列がそろっていなければ照合しない（欠落範囲の後・落とした ID の続き・本文の行が TTL で消えた後）
    if (tail.length < Math.min(next, TAIL_BYTES)) return { kind: "accept" };
    return sha256Of(tail) === env.prev_tail_sha256 ? { kind: "accept" } : { kind: "changed", expectedOffset: next };
  }
  const last = file.last;
  if (env.offset < next && last !== undefined && last.offset === env.offset && last.length === env.length && last.sha256 === env.sha256) return { kind: "duplicate", nextOffset: next };
  return { kind: "gap", expectedOffset: next };
}

type ChunkResultItem = ChunkResponse["results"][number];

export type MessagesCreateInput = {
  readonly machineId: Id<"mch">;
  // 照合の元にしたマシンの行（保存した量と状態の行のキーを読む）
  readonly machine: Machine;
  readonly body: unknown;
  readonly nowMs: number;
  readonly maxStoredBytes: number;
  readonly log?: Logger;
};

export type MessagesCreateResult =
  // 本文の形が違う・長さか SHA-256 がメタデータと合わない（要求の全体を 400 にする）
  | { readonly kind: "invalid" }
  // 30 日の保存した量が上限に達している（何も書かずに 429 storage_limit）
  | { readonly kind: "limited"; readonly retryAfterSeconds: number }
  | {
      readonly kind: "ok";
      readonly results: readonly ChunkResultItem[];
      // 受けるチャンクと状態の行の書き込み（マシンの行の照合の書き込みと同じトランザクションに入れる）
      readonly writes: readonly TransactItem[];
      // マシンの行の照合の書き込みに重ねる列（保存した量・状態の行のキー）
      readonly machineSet: Readonly<Record<string, unknown>>;
    };

// 本文つきのチャンクの本文のバイト列（欠落範囲のマーカーは null）
const bodyOf = (item: ChunkItem): Uint8Array<ArrayBuffer> | null => ("body" in item ? new Uint8Array(Buffer.from(item.body, "base64")) : null);

// 書き込みの大きさの見積もり（本文のバイト列と、項目ごとの列）
const sizeOf = (writes: readonly TransactItem[], body: Uint8Array | null): number => writes.length * ITEM_OVERHEAD_BYTES + (body?.length ?? 0);

// 受けたバイト列の長さと SHA-256 が、どのチャンクのメタデータとも合うか（欠落範囲のマーカーは照合しない）
const bodiesMatch = (chunks: readonly ChunkItem[], bodies: readonly (Uint8Array | null)[]): boolean =>
  chunks.every((item, i) => {
    const body = bodies[i] ?? null;
    return body === null || (body.length === item.length && sha256Of(body) === item.sha256);
  });

// 受けないと決めたチャンクの結果
function refusedResult(verdict: Exclude<OffsetVerdict, { readonly kind: "accept" }>): ChunkResultItem {
  switch (verdict.kind) {
    case "duplicate":
      return { result: "duplicate", next_offset: verdict.nextOffset };
    case "gap":
      return { result: "offset_gap", expected_offset: verdict.expectedOffset };
    case "changed":
      return { result: "log_changed", expected_offset: verdict.expectedOffset };
  }
}

// 1 つのトランザクションへ積む書き込みの束。上限を超えるチャンクが来たら、それから後ろは書かない
type Batch = { readonly writes: TransactItem[]; bytes: number; deferring: boolean; storedBytes: number };

function newBatch(writes: TransactItem[]): Batch {
  return { writes, bytes: sizeOf(writes, null), deferring: false, storedBytes: 0 };
}

// 受けるチャンクの書き込みを束へ足す。足すと、変化の印の行を含めて 100 項目か 4 MB を超えるなら足さずに、後ろを書かない印を立てて false を返す
function addToBatch(batch: Batch, accepted: readonly TransactItem[], body: Uint8Array | null): boolean {
  const size = sizeOf(accepted, body);
  if (RESERVED_ITEMS + withMarks([...batch.writes, ...accepted]).length > TRANSACT_MAX_ITEMS || batch.bytes + size > TRANSACT_MAX_BYTES) {
    batch.deferring = true;
    return false;
  }
  batch.writes.push(...accepted);
  batch.bytes += size;
  if (body !== null) batch.storedBytes += body.length;
  return true;
}

type ChunkContext = { readonly db: Db; readonly machineId: Id<"mch">; readonly nowMs: number; readonly retention: Retention };

// 1 つのチャンクを照合し、受けるなら束へ足して結果を返す
async function acceptChunk(ctx: ChunkContext, batch: Batch, item: ChunkItem, body: Uint8Array<ArrayBuffer> | null): Promise<ChunkResultItem> {
  if (batch.deferring) return { result: "deferred" };
  const { db, machineId, nowMs, retention } = ctx;
  const session = await readSession(db, machineId, item.container_id, item.session_id, item.agent_id ?? null);
  const accepting = session === null ? null : { session, held: await readPosition(db, session) };
  const file = liveFile(accepting?.held ?? null, item.file_id, nowMs, retention(item.container_id));
  // 末尾は、前の本文にそのまま続く本文を照らすときだけ読む
  const tail = session === null || file?.next_offset !== item.offset || body === null ? new Uint8Array() : await readTail(db, machineId, session, item.file_id, item.offset, nowMs);
  const verdict = judgeOffset(file, tail, item, body === null);
  if (verdict.kind !== "accept") return refusedResult(verdict);
  // 前の形の会話は、受けると決めてから移す。移した会話の位置の行は、版 1 から始まる
  const moved = accepting === null || accepting.session.whole === null ? accepting : { session: await moveConversation(db, accepting.session), held: { ...accepting.held, version: 1 } };
  const accepted = buildAccept(machineId, moved, await hasTailRow(db, machineId, item), item, body, nowMs, retention(item.container_id));
  return addToBatch(batch, accepted, body) ? { result: "stored", next_offset: item.offset + item.length } : { result: "deferred" };
}

export async function messagesCreate(db: Db, input: MessagesCreateInput): Promise<MessagesCreateResult> {
  const parsed = chunkRequest.safeParse(input.body);
  if (!parsed.success) return { kind: "invalid" };
  const { chunks } = parsed.data;
  const { machineId, machine, nowMs, log } = input;

  const days = machine.stored_bytes_by_day;
  const storage = judgeStorage(days, nowMs, input.maxStoredBytes);
  if (!storage.ok) {
    log?.warn("保存の量の上限で拒んだ", { machine_id: machineId, reason: "storage_limit", stored_bytes: storedBytesIn30Days(days, nowMs) });
    return { kind: "limited", retryAfterSeconds: storage.retryAfterSeconds };
  }

  // 本文の長さと SHA-256 は、受けたバイト列から求めてメタデータと照合する。合わなければ要求の全体を拒む（転送の壊れは全体に及びうる）
  const bodies = chunks.map(bodyOf);
  if (!bodiesMatch(chunks, bodies)) return { kind: "invalid" };

  const retention = await retentionOf(db, machineId);
  const statuses = parsed.data.statuses ?? [];
  // 状態の行が 1 つのトランザクションに収まらなければ、あふれた分を先に確定する。どれも条件の無い上書きなので、後の確定が外れても次の要求が書き直せる
  const groups = transactionsOf(await machineStatusWrites(db, machineId, statuses, nowMs, retention), RESERVED_ITEMS);
  for (const group of groups.slice(0, -1)) await writeAtomically(db, group, log);
  const writes = [...(groups.at(-1) ?? [])];

  const ctx: ChunkContext = { db, machineId, nowMs, retention };
  const batch = newBatch(writes);
  const results: ChunkResultItem[] = [];
  for (const [i, item] of chunks.entries()) results.push(await acceptChunk(ctx, batch, item, bodies[i] ?? null));
  const { storedBytes } = batch;
  const machineSet = storedBytes > 0 ? { stored_bytes_by_day: addStoredBytes(days, storedBytes, nowMs) } : {};

  const counts = results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.result]: (acc[r.result] ?? 0) + 1 }), {});
  log?.info("チャンクを受けた", { machine_id: machineId, chunks: chunks.length, results: counts, stored_bytes: storedBytes, statuses: statuses.length });
  return { kind: "ok", results, writes, machineSet };
}

import { chunkRequest, TAIL_BYTES, type ChunkItem, type ChunkResponse } from "@nd-factory/contracts/machine-endpoint";
import type { LocalSessionRow, MachineRow } from "@nd-factory/contracts/rows/local";
import { TRANSACT_MAX_ITEMS, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { createHash } from "node:crypto";
import { addStoredBytes, judgeStorage, storedBytesIn30Days } from "./quota.ts";
import { retentionOf } from "./consultations.ts";
import { buildAccept, buildStatusWrites, liveFile, readSession, readTail } from "./rows.ts";

// チャンクの受け取り（エンドポイント machine の machine.local_messages.create）。本文の中身は読まない。読むのはメタデータと、本文の長さと SHA-256 だけ（決定 4）。
// チャンクごとに位置と直前の 4 KB の要約値で照合し、受けるチャンクの書き込みを返す。自分では書かない（手元のマシンのモジュールがマシンの行の照合の書き込みと 1 回で書く）

// 1 つのトランザクションの大きさの上限（DynamoDB の 4 MB）
const TRANSACT_MAX_BYTES = 4 * 1024 * 1024;
// 本文と末尾のほかに 1 項目が持つ列（鍵・メタデータ・files の写像）の見積もり
const ITEM_OVERHEAD_BYTES = 8 * 1024;
// 手元のマシンのモジュールが同じトランザクションに入れる項目（マシンの行の照合の書き込みと操作の記録）
const RESERVED_ITEMS = 2;

type FileCursor = LocalSessionRow["files"][string];

export type OffsetVerdict =
  | { readonly kind: "accept" }
  | { readonly kind: "duplicate"; readonly nextOffset: number }
  | { readonly kind: "gap"; readonly expectedOffset: number }
  | { readonly kind: "changed"; readonly expectedOffset: number };

const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

// 位置と、末尾の 4 KB（末尾の行が無いか TTL を過ぎていれば空）の要約値で、チャンクを受けるかを決める。行を読み書きしない
export function judgeOffset(file: FileCursor | undefined, tail: Uint8Array, env: { readonly offset: number; readonly length: number; readonly sha256: string; readonly prev_tail_sha256: string }, gap: boolean): OffsetVerdict {
  // 行に無い ID（新しい ID と、行から落とした ID の続き）は要約値を照合せずに受ける
  if (file === undefined) return { kind: "accept" };
  const next = file.next_offset;
  if (env.offset === next) {
    if (gap) return { kind: "accept" };
    // 直前のバイト列がそろっていなければ照合しない（欠落範囲の後・落とした ID の続き・末尾の行が TTL で消えた後）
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
  readonly machine: MachineRow;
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

// 書き込みの大きさの見積もり（本文と末尾のバイト列と、項目ごとの列）
const sizeOf = (writes: readonly TransactItem[], body: Uint8Array | null): number => writes.length * (ITEM_OVERHEAD_BYTES + TAIL_BYTES) + (body?.length ?? 0);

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
  for (const [i, item] of chunks.entries()) {
    const body = bodies[i] ?? null;
    if (body !== null && (body.length !== item.length || sha256Of(body) !== item.sha256)) return { kind: "invalid" };
  }

  const retention = await retentionOf(db, machineId);
  const writes: TransactItem[] = [];
  const machineSet: Record<string, unknown> = {};
  const statuses = parsed.data.statuses ?? [];
  if (statuses.length > 0) {
    const built = buildStatusWrites(machineId, statuses, new Map(Object.entries(machine.status_keys ?? {})), nowMs, retention);
    writes.push(...built.writes);
    machineSet["status_keys"] = Object.fromEntries(built.statusKeys);
  }

  let items = RESERVED_ITEMS + writes.length;
  let bytes = sizeOf(writes, null);
  let deferring = false;
  let storedBytes = 0;
  const results: ChunkResultItem[] = [];
  for (const [i, item] of chunks.entries()) {
    if (deferring) {
      results.push({ result: "deferred" });
      continue;
    }
    const body = bodies[i] ?? null;
    const agentId = item.agent_id ?? null;
    const session = await readSession(db, machineId, item.container_id, item.session_id, agentId);
    const tail = await readTail(db, machineId, item.container_id, item.session_id, item.file_id, nowMs);
    const verdict = judgeOffset(liveFile(session, item.file_id, nowMs, retention(item.container_id)), tail?.tail ?? new Uint8Array(), item, body === null);
    if (verdict.kind === "duplicate") results.push({ result: "duplicate", next_offset: verdict.nextOffset });
    else if (verdict.kind === "gap") results.push({ result: "offset_gap", expected_offset: verdict.expectedOffset });
    else if (verdict.kind === "changed") results.push({ result: "log_changed", expected_offset: verdict.expectedOffset });
    else {
      const accepted = buildAccept(machineId, session, tail, item, body, nowMs, retention(item.container_id));
      const size = sizeOf(accepted, body);
      // 足すと 100 項目か 4 MB を超えるチャンクから後ろは、この要求では書かない
      if (items + accepted.length > TRANSACT_MAX_ITEMS || bytes + size > TRANSACT_MAX_BYTES) {
        deferring = true;
        results.push({ result: "deferred" });
        continue;
      }
      writes.push(...accepted);
      items += accepted.length;
      bytes += size;
      if (body !== null) storedBytes += body.length;
      results.push({ result: "stored", next_offset: item.offset + item.length });
    }
  }
  if (storedBytes > 0) machineSet["stored_bytes_by_day"] = addStoredBytes(days, storedBytes, nowMs);

  const counts = results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.result]: (acc[r.result] ?? 0) + 1 }), {});
  log?.info("チャンクを受けた", { machine_id: machineId, chunks: chunks.length, results: counts, stored_bytes: storedBytes, statuses: statuses.length });
  return { kind: "ok", results, writes, machineSet };
}

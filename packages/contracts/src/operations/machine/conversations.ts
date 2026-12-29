import { z } from "zod";
import { LOCAL_STATUS_MAX_BYTES, type LocalSessionStatus, parseLocalSessionStatus } from "../../local-session-status.ts";
import { sha256Hex } from "../../rows/common.ts";
import { agentId, BATCH_BODY_LIMIT, BATCH_MAX_CHUNKS, containerId, fileId, gapReason, localRole, wrapperId } from "../../rows/local.ts";
import { utcDateTime } from "../../values.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#399");

export const CONVERSATIONS_OPERATIONS = [
  self("machine", "machine.local_messages.create", "write", PERIODIC),
] as const;

// 1 つのチャンクの本文の上限（バイト）と、末尾として持つ直前のバイト数
export const CHUNK_LIMIT = 262_144;
export const TAIL_BYTES = 4_096;

// 1 つの要求の statuses の個数の上限
export const STATUS_BATCH_MAX = 16;

// base64 の文字列（改行なし・= で埋める）の形。長い文字列でも正規表現の戻りが起きないよう、文字の集合と長さの 4 の倍数で見る
function isBase64(value: string): boolean {
  return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}

// base64 を復号した長さ（バイト）。形が違えば null
export function base64DecodedLength(value: string): number | null {
  if (!isBase64(value)) return null;
  const pad = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return (value.length / 4) * 3 - pad;
}

// 手元の会話 1 つの識別。同じ要求に同じ組が 2 つ入らない
const sessionIdent = (v: { container_id: string; session_id: string; agent_id?: string | undefined }): string => `${v.container_id}\u0000${v.session_id}\u0000${v.agent_id ?? ""}`;

// チャンクのメタデータ（本文は持たない）。container_id・role・agent_id・parent_file_id・tool_use_id は表示のための情報で、認可に使わない（決定 13・20）
const chunkEnvelopeShape = {
  container_id: containerId,
  session_id: wrapperId,
  role: localRole,
  file_id: fileId,
  offset: z.int().min(0),
  length: z.int().min(1).max(CHUNK_LIMIT),
  sha256: z.union([sha256Hex, z.literal("")]),
  // offset の直前の 4,096 バイト（offset が 4,096 より小さければ 0 からの全部）の SHA-256。offset が 0 なら空の文字列
  prev_tail_sha256: z.union([sha256Hex, z.literal("")]),
  read_at: utcDateTime,
  agent_id: agentId.optional(),
  parent_file_id: fileId.optional(),
  tool_use_id: z.string().min(1).max(128).optional(),
};

// サブエージェントの 3 項目の整合と、offset が 0 のときの直前の SHA-256
function checkEnvelope(v: { offset: number; prev_tail_sha256: string; agent_id?: string | undefined; parent_file_id?: string | undefined; tool_use_id?: string | undefined }, ctx: z.RefinementCtx): void {
  if (v.offset === 0 && v.prev_tail_sha256 !== "") ctx.addIssue({ code: "custom", path: ["prev_tail_sha256"], message: "offset が 0 のときは空の文字列" });
  if ((v.agent_id === undefined) !== (v.parent_file_id === undefined)) ctx.addIssue({ code: "custom", path: ["parent_file_id"], message: "agent_id と parent_file_id は両方か、どちらも持たない" });
  if (v.tool_use_id !== undefined && v.agent_id === undefined) ctx.addIssue({ code: "custom", path: ["tool_use_id"], message: "tool_use_id は agent_id があるときだけ" });
}

export const chunkEnvelope = z.strictObject(chunkEnvelopeShape).superRefine(checkEnvelope);

// 本文つきのチャンク。body は本文の base64 で、復号した長さが length と等しい
const bodyChunk = z.strictObject({ ...chunkEnvelopeShape, body: z.string().min(1) }).superRefine((v, ctx) => {
  checkEnvelope(v, ctx);
  const decoded = base64DecodedLength(v.body);
  if (decoded === null) ctx.addIssue({ code: "custom", path: ["body"], message: "base64 の形でない" });
  else if (decoded > CHUNK_LIMIT) ctx.addIssue({ code: "custom", path: ["body"], message: `本文は ${CHUNK_LIMIT} バイトまで` });
  else if (decoded !== v.length) ctx.addIssue({ code: "custom", path: ["body"], message: "復号した長さが length と違う" });
  if (v.sha256 === "") ctx.addIssue({ code: "custom", path: ["sha256"], message: "本文つきのチャンクは sha256 を持つ" });
});

// 欠落範囲のマーカー。本文を持たず、会話ログから読めなくなった範囲を offset と length で指す。sha256 は空の文字列
const gapChunk = z
  .strictObject({ ...chunkEnvelopeShape, gap: z.literal(true), gap_reason: gapReason })
  .superRefine((v, ctx) => {
    checkEnvelope(v, ctx);
    if (v.sha256 !== "") ctx.addIssue({ code: "custom", path: ["sha256"], message: "欠落範囲のマーカーの sha256 は空の文字列" });
  });

// 本文か gap の片方だけを持つ（どちらも持つ・どちらも無いは落ちる）
export const chunkItem = z.union([bodyChunk, gapChunk]);
export type ChunkItem = z.infer<typeof chunkItem>;

// 本文を持つチャンクの復号した長さ（欠落範囲のマーカーは 0）
function bodyLength(item: ChunkItem): number {
  return "body" in item ? (base64DecodedLength(item.body) ?? 0) : 0;
}

// セッションの状態。nd ランタイムが status のファイルを読んだまま、加工せずに載せる。JSON にした UTF-8 の長さが LOCAL_STATUS_MAX_BYTES まで
export const statusItem = z.strictObject({
  container_id: containerId,
  session_id: wrapperId,
  status: z.custom<LocalSessionStatus>((value) => parseLocalSessionStatus(value) !== null && new TextEncoder().encode(JSON.stringify(value)).length <= LOCAL_STATUS_MAX_BYTES, "status の形か大きさが違う"),
  read_at: utcDateTime,
});
export type StatusItem = z.infer<typeof statusItem>;

export const statusList = z.array(statusItem).max(STATUS_BATCH_MAX);

// 同じ組の status が 2 つ入らない（chunkRequest と heartbeatRequest が同じ検査を使う）
export function checkStatuses(statuses: readonly StatusItem[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  for (const [i, s] of statuses.entries()) {
    const key = `${s.container_id}\u0000${s.session_id}`;
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["statuses", i], message: "同じ手元の会話の status が 2 つある" });
    seen.add(key);
  }
}

// chunks は 0 個以上 BATCH_MAX_CHUNKS 個まで、復号した本文の合計が BATCH_BODY_LIMIT まで。同じ手元の会話（container_id・session_id・agent_id の組）は 1 つまで。
// chunks と statuses の少なくとも片方は 1 個以上
export const chunkRequest = z
  .strictObject({
    chunks: z.array(chunkItem).max(BATCH_MAX_CHUNKS),
    statuses: statusList.optional(),
  })
  .superRefine((v, ctx) => {
    const statuses = v.statuses ?? [];
    if (v.chunks.length === 0 && statuses.length === 0) ctx.addIssue({ code: "custom", path: ["chunks"], message: "chunks と statuses の両方が空" });
    let total = 0;
    const seen = new Set<string>();
    for (const [i, c] of v.chunks.entries()) {
      total += bodyLength(c);
      const key = sessionIdent(c);
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["chunks", i], message: "同じ手元の会話のチャンクが 2 つある" });
      seen.add(key);
    }
    if (total > BATCH_BODY_LIMIT) ctx.addIssue({ code: "custom", path: ["chunks"], message: `本文の合計は ${BATCH_BODY_LIMIT} バイトまで` });
    checkStatuses(statuses, ctx);
  });
export type ChunkRequest = z.infer<typeof chunkRequest>;

// チャンクごとの結果。offset_gap と log_changed は要求の全体を 409 にせず、200 の応答の中のそのチャンクの結果として返す。
// deferred はこの要求では書かなかったことを示し、nd ランタイムは同じチャンクを次の要求で送る
export const chunkResult = z.discriminatedUnion("result", [
  z.strictObject({ result: z.literal("stored"), next_offset: z.int().min(0) }),
  z.strictObject({ result: z.literal("duplicate"), next_offset: z.int().min(0) }),
  z.strictObject({ result: z.literal("offset_gap"), expected_offset: z.int().min(0) }),
  z.strictObject({ result: z.literal("log_changed"), expected_offset: z.int().min(0) }),
  z.strictObject({ result: z.literal("deferred") }),
]);

export const chunkResponse = z.strictObject({
  results: z.array(chunkResult).max(BATCH_MAX_CHUNKS),
  // 常に空の配列。フロントからの入力は machine.local_inputs.list で渡す（前の版の nd ランタイムがこの形を確かめるので、項目は残す）
  inputs: z.array(z.never()),
  request_interval_seconds: requestIntervalSeconds,
});
export type ChunkResponse = z.infer<typeof chunkResponse>;

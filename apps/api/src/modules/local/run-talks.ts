import { CHUNK_LIMIT, runTalkChunkRequest, type RunTalkChunkResponse } from "@nd-factory/contracts/machine-endpoint";
import { RUN_TALK_MESSAGES_PAGE_MAX } from "@nd-factory/contracts/operations";
import { readRow } from "@nd-factory/contracts/row-codec";
import { type MachineRow, talkChunkCodec, talkChunkKey, talkChunkPrefix, type TalkChunkRow, talkViewCodec, talkViewKey, type TalkViewRow } from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import { putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler } from "@nd-factory/core/dispatch";
import type { Logger } from "@nd-factory/core/log";
import { createHash } from "node:crypto";
import { load } from "../projects/rows.ts";
import { ownSession } from "./inputs.ts";
import { addStoredBytes, judgeStorage } from "./quota.ts";
import { ANY } from "./rows.ts";
import { EMPTY_LIST } from "./visibility.ts";

// 実行の会話（ndf run と ndf supervisor が工程の中で呼ぶ AI の会話）の会話ログを、開いたときだけ届ける（#1458。session-queues.md の「実行の会話の履歴」）。
// 手元の会話の行（SESSION#…）を作らず、別の行（TALK#…）に置くので、セッションの一覧・検索・通知・承認待ち・問い合わせの頼む先・セッションの数は、この行を読まない

// 開いているとみなす長さ（ミリ秒）。フロントは 2 秒ごとに読み直すので、数回抜けても切らさない
const VIEW_WINDOW_MS = 60_000;
// 行の期限（秒）。開いているとみなす長さを過ぎた行は使わない
const VIEW_TTL_SECONDS = 3_600;
// 同じ会話の行を書き直さない間隔（ミリ秒）。フロントの読み直しのたびに書かない
const VIEW_MIN_GAP = 10_000;
// 会話ログのチャンクを残す長さ（秒）。キューの行と同じ 30 日で、マシンを止めていても開いた会話は読み返せる
const CHUNK_TTL_SECONDS = 30 * 86_400;
// 1 回の応答に入れる本文の合計（バイト）。base64 で増えた応答が Lambda の応答の上限に収まるようにする（手元の会話の読み出しと同じ）
const RESPONSE_BODY_LIMIT = 4 * 1024 * 1024;
// 消すときの 1 回の書き込みの行の数
const PURGE_BATCH = 25;

const pkOf = (machineId: string): string => `MACHINE#${machineId}`;
const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const readView = async (db: Db, machineId: string): Promise<TalkViewRow | null> => (await load<TalkViewRow>(db, talkViewCodec, talkViewKey({ machine_id: machineId }), "local"))?.row ?? null;

/** 人が開いている実行の会話を残す。マシンごとに 1 件で、後から開いたものに替える。書けないときも、読み出しの応答は変えない */
export async function markTalkViewed(db: Db, machineId: string, sessionId: string, talk: string, nowMs: number, log?: Logger): Promise<void> {
  try {
    const view = await readView(db, machineId);
    if (view !== null && view.session_id === sessionId && view.talk === talk && nowMs - Date.parse(view.viewed_at) < VIEW_MIN_GAP) return;
    const item = rowToCreate(talkViewCodec, { version: 1, machine_id: machineId, session_id: sessionId, talk, viewed_at: new Date(nowMs).toISOString(), expire_at: Math.floor(nowMs / 1000) + VIEW_TTL_SECONDS });
    await writeAtomically(db, [{ ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY }]);
  } catch (error) {
    log?.warn("開いている実行の会話を書けない", { error: error instanceof Error ? error.name : "unknown" });
  }
}

/** 会話ログのチャンクを、位置の古い順に 1 ページ読む。from はこの位置から後（含む） */
async function queryChunks(db: Db, machineId: string, sessionId: string, talk: string, opts: { readonly from: number; readonly limit: number; readonly descending: boolean }): Promise<{ readonly rows: TalkChunkRow[]; readonly more: boolean }> {
  const low = talkChunkKey({ machine_id: machineId, session_id: sessionId, talk, offset: opts.from }).sk ?? "";
  const high = `${talkChunkPrefix(sessionId, talk)}~`;
  const page = await db.query("local", { partition: { column: "pk", value: pkOf(machineId) }, sort: { column: "sk", op: "between", low, high } }, { consistent: true, limit: opts.limit, descending: opts.descending });
  const rows = page.items.flatMap((raw) => {
    const read = readRow(talkChunkCodec, raw);
    return read.ok ? [read.row] : [];
  });
  return { rows, more: page.lastKey !== null };
}

/** サーバーが次に受ける会話ログの位置（最後のチャンクの終わり）。まだ受けていなければ 0 */
async function nextOffsetOf(db: Db, machineId: string, sessionId: string, talk: string): Promise<number> {
  const last = (await queryChunks(db, machineId, sessionId, talk, { from: 0, limit: 1, descending: true })).rows[0];
  return last === undefined ? 0 : last.offset + last.length;
}

/** 持ち主が今開いている実行の会話と、サーバーが次に受ける位置。開いていなければ null。ハートビートの応答に載せる */
export async function runTalkViewed(db: Db, machineId: string, nowMs: number): Promise<{ session_id: string; talk: string; offset: number } | null> {
  const view = await readView(db, machineId);
  if (view === null || nowMs - Date.parse(view.viewed_at) > VIEW_WINDOW_MS) return null;
  return { session_id: view.session_id, talk: view.talk, offset: await nextOffsetOf(db, machineId, view.session_id, view.talk) };
}

export type RunTalkChunkResult =
  | { readonly kind: "invalid" }
  | { readonly kind: "limited"; readonly retryAfterSeconds: number }
  | { readonly kind: "ok"; readonly result: Omit<RunTalkChunkResponse, "request_interval_seconds">; readonly writes: readonly TransactItem[]; readonly machineSet: Readonly<Record<string, unknown>> };

/**
 * nd ランタイムが送った実行の会話ログのチャンク 1 つを照らし、受けるなら書き込みを返す（マシンの行の照合の書き込みと 1 回で書く）。
 * 本文の中身は読まない。長さと SHA-256 だけを照らす。持ち主が開いていない会話は受けない（閉じた会話を読み続けない）
 */
export async function runTalkChunkCreate(db: Db, machine: MachineRow, body: unknown, nowMs: number, maxStoredBytes: number): Promise<RunTalkChunkResult> {
  const parsed = runTalkChunkRequest.safeParse(body);
  if (!parsed.success) return { kind: "invalid" };
  const { session_id, talk, offset, length, sha256 } = parsed.data;
  const bytes = new Uint8Array(Buffer.from(parsed.data.body, "base64"));
  if (bytes.length !== length || bytes.length > CHUNK_LIMIT || sha256Of(bytes) !== sha256) return { kind: "invalid" };
  const machineId = machine.machine_id;
  const viewed = await runTalkViewed(db, machineId, nowMs);
  const next = await nextOffsetOf(db, machineId, session_id, talk);
  const reply = (result: RunTalkChunkResponse["result"], nextOffset: number): RunTalkChunkResult => ({ kind: "ok", result: { result, next_offset: nextOffset }, writes: [], machineSet: {} });
  if (viewed === null || viewed.session_id !== session_id || viewed.talk !== talk) return reply("closed", next);
  if (offset < next) return reply("duplicate", next);
  if (offset > next) return reply("offset_gap", next);
  const storage = judgeStorage(machine.stored_bytes_by_day, nowMs, maxStoredBytes);
  if (!storage.ok) return { kind: "limited", retryAfterSeconds: storage.retryAfterSeconds };
  const item = rowToCreate(talkChunkCodec, { machine_id: machineId, session_id, talk, offset, length, sha256, received_at: new Date(nowMs).toISOString(), body: bytes, expire_at: Math.floor(nowMs / 1000) + CHUNK_TTL_SECONDS });
  return {
    kind: "ok",
    result: { result: "stored", next_offset: offset + length },
    writes: [putIfAbsent({ table: "local", item, onConflict: "fail" })],
    machineSet: { stored_bytes_by_day: addStoredBytes(machine.stored_bytes_by_day, length, nowMs) },
  };
}

/**
 * 自分のマシンの 1 つのセッションの、実行の会話 1 つの会話ログを読む（run_talk_messages.list）。読める人はセッションのキューと同じで、見せないセッションと
 * ほかの人のマシンは空の一覧にする。人が読むと、nd ランタイムにその会話ログの続きを送るよう頼む
 */
export const runTalkMessagesListHandler =
  (log?: Logger): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly machine_id: string; readonly session_id: string; readonly talk: string; readonly limit?: number; readonly cursor?: string };
    const own = await ownSession(ctx, item);
    if (own === null) return EMPTY_LIST;
    const machineId = own.machine.machine_id;
    const nowMs = ctx.clock.epochMs();
    if (isSelf(ctx.principal)) await markTalkViewed(ctx.db, machineId, own.sessionId, item.talk, nowMs, log);
    const limit = Math.min(item.limit ?? RUN_TALK_MESSAGES_PAGE_MAX, RUN_TALK_MESSAGES_PAGE_MAX);
    const page = await queryChunks(ctx.db, machineId, own.sessionId, item.talk, { from: item.cursor === undefined ? 0 : Number(item.cursor), limit, descending: false });
    const items: { offset: number; length: number; received_at: string; body: string }[] = [];
    let bytes = 0;
    for (const row of page.rows) {
      if (row.expire_at * 1000 <= nowMs) continue;
      if (items.length > 0 && bytes + row.length > RESPONSE_BODY_LIMIT) break;
      bytes += row.length;
      items.push({ offset: row.offset, length: row.length, received_at: row.received_at, body: Buffer.from(row.body).toString("base64") });
    }
    const last = items.at(-1);
    const cut = items.length < page.rows.filter((row) => row.expire_at * 1000 > nowMs).length;
    return { result: { ok: true, items, next_cursor: last !== undefined && (page.more || cut) ? String(last.offset + last.length) : null }, writes: [] };
  };

/** 削除したセッションの実行の会話の行を消す。開いた会話の行は、期限で消える */
export async function purgeTalks(db: Db, machineId: string, sessionId: string): Promise<void> {
  const pk = pkOf(machineId);
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "begins_with", value: `TALK#${sessionId}#` } }, { limit: PURGE_BATCH, consistent: true, startKey });
    const writes = page.items.map((row): TransactItem => ({ table: "local", op: "delete", key: { pk, sk: String(row["sk"]) }, condition: ANY, onConflict: "fail" }));
    if (writes.length > 0 && !(await writeAtomically(db, writes)).ok) throw new Error("実行の会話の削除が外れた");
    startKey = page.lastKey;
  } while (startKey !== null);
}

import { readRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, readMarkCodec, statusCodec, type LocalSessionRow, type StatusRow } from "@nd-factory/contracts/rows/local";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";

// 手元の会話の行の読み取り。会話の本文（チャンクの行）は読まない。会話ごとの行はマシンのパーティション（MACHINE#<マシン>）に置く

// 会話の読み出しを見ている人がいるとみなす長さ（最終閲覧時刻からのミリ秒）
export const WATCHING_WINDOW = 30_000;

// 1 つの本体の下に返すサブエージェントの会話の数
const SUBAGENT_LIST_MAX = 200;

// ラッパーの ID・コンテナの ID・エージェントの ID に使える文字（英数字と _ . -）はどれも # より後に並ぶ。
// 「~」は、それらのどの文字より後に並ぶ（0x7e）
const AFTER_DESCENDANTS = "#~";

const partitionOf = (machineId: Id<"mch">): string => `MACHINE#${machineId}`;

// 本体の手元の会話の行のソートキー。サブエージェントの会話なら、本体の後ろに #SUB#<エージェントの ID> を付ける
export const sessionSortOf = (containerId: string, sessionId: string, agentId: string | null): string => {
  const base = `SESSION#${containerId}#${sessionId}`;
  return agentId === null ? base : `${base}#SUB#${agentId}`;
};

export const isExpired = (expireAt: number, nowMs: number): boolean => expireAt * 1000 <= nowMs;

// 手元の会話の行を強整合で 1 回読む。無い行と、読めない行（形が合わない版）は null
export async function readSession(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, agentId: string | null): Promise<LocalSessionRow | null> {
  const raw = await db.get("local", { pk: partitionOf(machineId), sk: sessionSortOf(containerId, sessionId, agentId) }, true);
  if (raw === null) return null;
  const read = readRow(localSessionCodec, raw);
  return read.ok ? read.row : null;
}

// 先頭の 1 行、その行の子孫（チャンクとサブエージェントの会話）を飛ばした次の 1 行、を繰り返して、条件に合う行だけを読む。
// 1 つの手元の会話につき問い合わせ 1 回で、30 日分のチャンクを読まない。sort の範囲 [from, to] は両端を含む。
// nowMs があれば、TTL を過ぎてまだ消えていない行を数えずに飛ばし、期限内の行を max 件まで読み進める
async function readSkipping(db: Db, machineId: Id<"mch">, first: string, to: string, depth: number, max: number, nowMs: number | null): Promise<LocalSessionRow[]> {
  const rows: LocalSessionRow[] = [];
  let from = first;
  while (rows.length < max) {
    const page = await db.query("local", { partition: { column: "pk", value: partitionOf(machineId) }, sort: { column: "sk", op: "between", low: from, high: to } }, { limit: 1, consistent: true });
    const raw: StoredRow | undefined = page.items[0];
    if (raw === undefined) break;
    const sk = String(raw["sk"]);
    const parts = sk.split("#");
    // 区切りの数が深い行（本体の行が無いまま残ったチャンクの行など）も、先頭の depth 区切りの行の子孫として飛ばす
    from = `${parts.slice(0, depth).join("#")}${AFTER_DESCENDANTS}`;
    if (parts.length !== depth) continue;
    const read = readRow(localSessionCodec, raw);
    if (read.ok && (nowMs === null || !isExpired(read.row.expire_at, nowMs))) rows.push(read.row);
  }
  return rows;
}

// 本体の手元の会話の行だけを返す（チャンクの行とサブエージェントの会話の行を除く）。1 台 50 本までなので、問い合わせは会話の数 + 1 回
export async function readSessions(db: Db, machineId: Id<"mch">): Promise<readonly LocalSessionRow[]> {
  // 本体の行のソートキーは SESSION#<コンテナの ID>#<ラッパーの ID> の 3 区切り
  return readSkipping(db, machineId, "SESSION#", "SESSION$", 3, Number.POSITIVE_INFINITY, null);
}

// その本体の下のサブエージェントの会話の行だけを返す。TTL を過ぎてまだ消えていない行を除いてから SUBAGENT_LIST_MAX 件で切り、
// 最後にチャンクを受けた時刻の新しい順に返す（期限切れの行が枠を埋めて、期限内の会話が欠けないようにする）
export async function readSubagentSessions(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, nowMs: number): Promise<readonly LocalSessionRow[]> {
  const prefix = `${sessionSortOf(containerId, sessionId, null)}#SUB#`;
  // サブエージェントの会話の行のソートキーは SESSION#<コンテナの ID>#<ラッパーの ID>#SUB#<エージェントの ID> の 5 区切り
  const rows = await readSkipping(db, machineId, prefix, `${prefix}~`, 5, SUBAGENT_LIST_MAX, nowMs);
  return [...rows].sort((a, b) => (b.last_chunk_at ?? "").localeCompare(a.last_chunk_at ?? ""));
}

// セッションの状態の行を <コンテナの ID>#<ラッパーの ID> から行への写像にして返す。TTL を過ぎてまだ消えていない行は除く
export async function readStatuses(db: Db, machineId: Id<"mch">, nowMs: number): Promise<ReadonlyMap<string, StatusRow>> {
  const map = new Map<string, StatusRow>();
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: partitionOf(machineId) }, sort: { column: "sk", op: "begins_with", value: "STATUS#" } }, { consistent: true, startKey });
    for (const raw of page.items) {
      const read = readRow(statusCodec, raw);
      if (read.ok && !isExpired(read.row.expire_at, nowMs)) map.set(`${read.row.container_id}#${read.row.session_id}`, read.row);
    }
    startKey = page.lastKey;
  } while (startKey !== null);
  return map;
}

// 持ち主の最終閲覧時刻の行（USER#<持ち主> / LOCAL_READ）の鍵
export const readMarkKeyOf = (userId: Id<"usr">): { pk: string; sk: string } => ({ pk: `USER#${userId}`, sk: "LOCAL_READ" });

// 最終閲覧時刻の行を読んだ値（保存してある read_at の文字列と、そのミリ秒）。無い行と読めない行は null
export async function readReadMark(db: Db, userId: Id<"usr">, consistent: boolean): Promise<{ readonly readAt: string; readonly readAtMs: number } | null> {
  const raw = await db.get("local", readMarkKeyOf(userId), consistent);
  if (raw === null) return null;
  const read = readRow(readMarkCodec, raw);
  return read.ok ? { readAt: read.row.read_at, readAtMs: Date.parse(read.row.read_at) } : null;
}

// エンドポイント machine の要求の間隔（秒）。最終閲覧時刻が 30 秒以内なら 2、そうでなければ（行が無いときも）60。読み取りの障害では 60
export async function requestIntervalOf(db: Db, ownerId: Id<"usr">, nowMs: number): Promise<2 | 60> {
  try {
    const mark = await readReadMark(db, ownerId, false);
    return mark !== null && nowMs - mark.readAtMs <= WATCHING_WINDOW ? 2 : 60;
  } catch {
    return 60;
  }
}

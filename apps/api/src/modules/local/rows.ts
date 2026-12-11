import { readRow } from "@nd-factory/contracts/row-codec";
import { type HeartbeatSession, type StatusItem } from "@nd-factory/contracts/machine-endpoint";
import { parseLocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { LOCAL_STATUS_ROWS_MAX, localSessionCodec, readMarkCodec, statusCodec, type LocalSessionRow, type StatusRow } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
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

// ---- ハートビートが書く手元の会話の行とセッションの状態の行 ----

// 手元の会話の行とセッションの状態の行の保存期間（秒）。チャンクの本文と同じ 30 日
const RETENTION_SECONDS = 30 * 86_400;
const RETENTION_MS = RETENTION_SECONDS * 1000;

// 値の有無によらず通る条件（状態の行の上書きと消す書き込みに使う）
const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));

// ハートビートのセッションファイル（コンテナの ID とラッパーの ID の組）ごとに、手元の会話の行をまとめて強整合で読み、行ごとの書き込みを返す。自分では書かない。
// 行があり TTL を過ぎていなければ、読んだ版を条件に名前・役割・起動の時刻・NDF のバージョン・コンテナの名前だけを書き、会話ログの ID ごとの位置（files）・連番・TTL は変えない。
// 行が無いか TTL を過ぎていれば、files を空にして作り直し、TTL を今から 30 日にする。連番は、TTL を過ぎてまだ消えていない行では次の値を残し、行が無いときは今のミリ秒から始める
export async function buildSessionWrites(db: Db, machineId: Id<"mch">, sessions: readonly HeartbeatSession[], nowMs: number): Promise<readonly TransactItem[]> {
  // 同じ組が 2 つ並ぶと 1 つのトランザクションで同じ行を 2 回書くので、後の値を取る
  const unique = [...new Map(sessions.map((session) => [`${session.container_id}\u0000${session.session_id}`, session])).values()];
  const existing = await Promise.all(unique.map((session) => readSession(db, machineId, session.container_id, session.session_id, null)));
  const expireAt = Math.floor(nowMs / 1000) + RETENTION_SECONDS;
  return unique.map((session, index): TransactItem => {
    const row = existing[index] ?? null;
    const shared = {
      name: session.name,
      role: session.role,
      started_at: session.started_at,
      ...(session.ndf_version === undefined ? {} : { ndf_version: session.ndf_version }),
      ...(session.container_name === undefined ? {} : { container_name: session.container_name }),
    };
    if (row === null) {
      return putIfAbsent({
        table: "local",
        item: rowToCreate(localSessionCodec, { version: 1, machine_id: machineId, container_id: session.container_id, session_id: session.session_id, ...shared, files: {}, next_seq: nowMs, expire_at: expireAt }),
        onConflict: "fail",
      });
    }
    const key = { pk: partitionOf(machineId), sk: sessionSortOf(session.container_id, session.session_id, null) };
    const expired = isExpired(row.expire_at, nowMs);
    return {
      table: "local",
      op: "update",
      key,
      update: [
        ...Object.entries(shared).map(([path, value]) => ({ kind: "set" as const, path, value })),
        ...(expired
          ? [
              { kind: "set" as const, path: "files", value: {} },
              { kind: "set" as const, path: "expire_at", value: expireAt },
            ]
          : []),
        { kind: "increment" as const, path: "version", by: 1 },
      ],
      condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
      onConflict: "fail",
    };
  });
}

// セッションの状態の行の書き込み。known はマシンの行の status_keys（<コンテナの ID>#<ラッパーの ID> から、最後に書いた時刻のミリ秒）。
// 30 日より前に書いたキーを落とし、要素ごとに状態の行を条件なしで上書きする。キーが無く満ちていれば、最も前に書いたキー（この要求で書くキーを除く）を落として状態の行を消す。
// status は parseLocalSessionStatus で読み、知らない項目を落とした値を書く
export function buildStatusWrites(machineId: Id<"mch">, statuses: readonly StatusItem[], known: ReadonlyMap<string, number>, nowMs: number): { readonly writes: readonly TransactItem[]; readonly statusKeys: ReadonlyMap<string, number> } {
  const keys = new Map([...known].filter(([, at]) => at > nowMs - RETENTION_MS));
  const writes: TransactItem[] = [];
  const written = new Set(statuses.map((item) => `${item.container_id}#${item.session_id}`));
  const receivedAt = new Date(nowMs).toISOString();
  const expireAt = Math.floor(nowMs / 1000) + RETENTION_SECONDS;
  // 期限で落ちたキーの状態の行は、DynamoDB の TTL が消す
  for (const item of statuses) {
    const status = parseLocalSessionStatus(item.status);
    if (status === null) continue;
    const key = `${item.container_id}#${item.session_id}`;
    if (!keys.has(key) && keys.size >= LOCAL_STATUS_ROWS_MAX) {
      const oldest = [...keys].filter(([candidate]) => !written.has(candidate)).sort((a, b) => a[1] - b[1])[0];
      if (oldest !== undefined) {
        keys.delete(oldest[0]);
        writes.push({ table: "local", op: "delete", key: { pk: partitionOf(machineId), sk: `STATUS#${oldest[0]}` }, condition: ANY, onConflict: "fail" });
      }
    }
    keys.set(key, nowMs);
    const created = putIfAbsent({
      table: "local",
      item: rowToCreate(statusCodec, { version: 1, machine_id: machineId, container_id: item.container_id, session_id: item.session_id, status, received_at: receivedAt, expire_at: expireAt }),
      onConflict: "fail",
    });
    writes.push({ ...created, condition: ANY });
  }
  return { writes, statusKeys: keys };
}

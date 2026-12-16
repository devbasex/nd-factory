import { readRow } from "@nd-factory/contracts/row-codec";
import { TAIL_BYTES, type ChunkItem, type HeartbeatSession, type StatusItem } from "@nd-factory/contracts/machine-endpoint";
import { parseLocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { chunkCodec, LOCAL_STATUS_ROWS_MAX, localSessionCodec, readMarkCodec, runsCodec, runsKey, statusCodec, tailCodec, type LocalSessionRow, type RunEntry, type StatusRow, type TailRow } from "@nd-factory/contracts/rows/local";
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
export const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));

// ハートビートのセッションファイル（コンテナの ID とラッパーの ID の組）ごとに、手元の会話の行をまとめて強整合で読み、行ごとの書き込みを返す。自分では書かない。
// 行があり TTL を過ぎていなければ、読んだ版を条件に名前・役割・タイトル・起動の時刻・開いている問い・会話の状態・NDF のバージョン・コンテナの名前だけを書き、会話ログの ID ごとの位置（files）・連番・TTL は変えない。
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
      open_questions: session.open_questions ?? [],
      ...(session.title === undefined ? {} : { title: session.title }),
      ...(session.state === undefined ? {} : { state: session.state }),
      ...(session.ndf_version === undefined ? {} : { ndf_version: session.ndf_version }),
      ...(session.container_name === undefined ? {} : { container_name: session.container_name }),
      ...(session.continues === undefined ? {} : { continues: session.continues }),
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
        // 状態の分からない会話に、前の状態を残さない（古い版の nd ランタイムで続けた会話が「終わった」のままにならない）
        ...(session.state === undefined ? [{ kind: "remove" as const, path: "state" }] : []),
        ...(session.title === undefined ? [{ kind: "remove" as const, path: "title" }] : []),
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

// ndf run の進み具合の行を、送られた一覧で丸ごと上書きする書き込み。自分では書かない
export function buildRunsWrite(machineId: Id<"mch">, runs: readonly RunEntry[], nowMs: number): TransactItem {
  const item = rowToCreate(runsCodec, { version: 1, machine_id: machineId, runs: [...runs], expire_at: Math.floor(nowMs / 1000) + RETENTION_SECONDS });
  return { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY };
}

// マシンの ndf run の進み具合。行が無い・読めない・TTL を過ぎていれば空
export async function readRuns(db: Db, machineId: Id<"mch">, nowMs: number): Promise<readonly RunEntry[]> {
  const raw = await db.get("local", runsKey({ machine_id: machineId }), true);
  if (raw === null) return [];
  const read = readRow(runsCodec, raw);
  return read.ok && !isExpired(read.row.expire_at, nowMs) ? read.row.runs : [];
}

// ---- チャンクの受け取りが書く行（手元の会話の行・チャンクの行・末尾の行） ----

// 手元の会話の行が持つ会話ログの ID の数の上限
const FILES_MAX = 32;

const tailSortOf = (containerId: string, sessionId: string, fileId: string): string => `TAIL#${containerId}#${sessionId}#${fileId}`;

// その会話ログの ID の末尾の行を強整合で読む。無い行・読めない行・TTL を過ぎてまだ消えていない行は null
export async function readTail(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, fileId: string, nowMs: number): Promise<TailRow | null> {
  const raw = await db.get("local", { pk: partitionOf(machineId), sk: tailSortOf(containerId, sessionId, fileId) }, true);
  if (raw === null) return null;
  const read = readRow(tailCodec, raw);
  return read.ok && !isExpired(read.row.expire_at, nowMs) ? read.row : null;
}

// 手元の会話の行の会話ログの ID ごとの位置。TTL を過ぎてまだ消えていない行は空として扱う
function liveFiles(session: LocalSessionRow | null, nowMs: number): LocalSessionRow["files"] {
  return session === null || isExpired(session.expire_at, nowMs) ? {} : session.files;
}

// 最後に受けてから 30 日を過ぎた会話ログの ID か（30 日ちょうどは残す）
const isStaleFile = (file: LocalSessionRow["files"][string], nowMs: number): boolean => nowMs - Date.parse(file.last_at) > RETENTION_MS;

// 照合に使う会話ログの ID の位置。会話の行が TTL を過ぎているか、その ID の last_at が 30 日を過ぎていれば、行に無い ID として扱う
// （同じラッパーの別 ID の受信で会話の行が残っていても、期限切れの ID の再送を duplicate にしない）
export function liveFile(session: LocalSessionRow | null, fileId: string, nowMs: number): LocalSessionRow["files"][string] | undefined {
  const file = liveFiles(session, nowMs)[fileId];
  return file === undefined || isStaleFile(file, nowMs) ? undefined : file;
}

// 受けた後の files と、落とす ID。last_at が 30 日より前の ID と、新しい ID で 33 個になるときの最も古い ID を落とす
function nextFiles(files: LocalSessionRow["files"], fileId: string, entry: LocalSessionRow["files"][string], nowMs: number): { readonly files: LocalSessionRow["files"]; readonly dropped: readonly string[] } {
  const dropped: string[] = [];
  const kept = Object.entries(files).filter(([id, file]) => {
    const stale = id !== fileId && isStaleFile(file, nowMs);
    if (stale) dropped.push(id);
    return !stale;
  });
  if (!kept.some(([id]) => id === fileId) && kept.length >= FILES_MAX) {
    const oldest = [...kept].sort((a, b) => Date.parse(a[1].last_at) - Date.parse(b[1].last_at))[0];
    if (oldest !== undefined) {
      dropped.push(oldest[0]);
      kept.splice(kept.indexOf(oldest), 1);
    }
  }
  return { files: { ...Object.fromEntries(kept.filter(([id]) => id !== fileId)), [fileId]: entry }, dropped };
}

// 受けた後の末尾の 4 KB とその最も古いバイトを受けた時刻。欠落範囲のマーカーでは空にする（null。末尾の行を消す）
function nextTail(prev: TailRow | null, body: Uint8Array<ArrayBuffer> | null, nowIso: string): { readonly tail: Uint8Array<ArrayBuffer>; readonly since: string } | null {
  if (body === null) return null;
  const before = prev?.tail ?? new Uint8Array();
  const joined = new Uint8Array(before.length + body.length);
  joined.set(before, 0);
  joined.set(body, before.length);
  const tail = joined.slice(Math.max(0, joined.length - TAIL_BYTES));
  // 新しい末尾がこのチャンクの本文だけでできていれば今の時刻。前のバイトが残るなら前の時刻のまま（早めに捨てる側へ倒す）
  const since = prev === null || before.length === 0 || body.length >= TAIL_BYTES ? nowIso : prev.tail_since;
  return { tail, since };
}

// 受けるチャンクの書き込み。手元の会話の行の版を条件に files・連番・最後に受けた時刻・TTL を進め、チャンクの行を作り、末尾の行を上書きする（欠落範囲のマーカーでは消す）。
// 落とす ID の末尾の行を消す書き込みも同じ並びに入れる。行が無ければ「無いときだけ作る」書き込みにし、連番を nowMs から始める。自分では書かない。
// body は本文のバイト列（欠落範囲のマーカーは null）。手元の会話の行の TTL は今から 30 日、末尾の行の TTL は tail_since から 30 日
export function buildAccept(machineId: Id<"mch">, session: LocalSessionRow | null, tail: TailRow | null, item: ChunkItem, body: Uint8Array<ArrayBuffer> | null, nowMs: number): readonly TransactItem[] {
  const nowIso = new Date(nowMs).toISOString();
  const expireAt = Math.floor(nowMs / 1000) + RETENTION_SECONDS;
  const agentId = item.agent_id ?? null;
  const seq = Math.max(session?.next_seq ?? nowMs, nowMs);
  const entry = { next_offset: item.offset + item.length, ...(body === null ? {} : { last: { offset: item.offset, length: item.length, sha256: item.sha256 } }), last_at: nowIso };
  const { files, dropped } = nextFiles(liveFiles(session, nowMs), item.file_id, entry, nowMs);
  const writes: TransactItem[] = [];

  if (session === null) {
    writes.push(
      putIfAbsent({
        table: "local",
        item: rowToCreate(localSessionCodec, {
          version: 1,
          machine_id: machineId,
          container_id: item.container_id,
          session_id: item.session_id,
          ...(agentId === null ? {} : { agent_id: agentId }),
          ...(item.parent_file_id === undefined ? {} : { parent_file_id: item.parent_file_id }),
          ...(item.tool_use_id === undefined ? {} : { tool_use_id: item.tool_use_id }),
          // 名前・起動の時刻・NDF のバージョンは次のハートビートで入る（サブエージェントの会話は持たない）
          name: "",
          role: item.role,
          started_at: nowIso,
          files,
          next_seq: seq + 1,
          last_chunk_at: nowIso,
          expire_at: expireAt,
        }),
        onConflict: "fail",
      }),
    );
  } else {
    writes.push({
      table: "local",
      op: "update",
      key: { pk: partitionOf(machineId), sk: sessionSortOf(item.container_id, item.session_id, agentId) },
      update: [
        { kind: "set", path: "files", value: files },
        { kind: "set", path: "next_seq", value: seq + 1 },
        { kind: "set", path: "last_chunk_at", value: nowIso },
        { kind: "set", path: "expire_at", value: expireAt },
        // サブエージェントの会話の tool_use_id は、後から届いたときだけ書き足す
        ...(agentId !== null && session.tool_use_id === undefined && item.tool_use_id !== undefined ? [{ kind: "set" as const, path: "tool_use_id", value: item.tool_use_id }] : []),
        { kind: "increment", path: "version", by: 1 },
      ],
      condition: cond.and(cond.exists("pk"), cond.eq("version", session.version)),
      onConflict: "fail",
    });
  }

  writes.push(
    putIfAbsent({
      table: "local",
      item: rowToCreate(chunkCodec, {
        machine_id: machineId,
        container_id: item.container_id,
        session_id: item.session_id,
        ...(agentId === null ? {} : { agent_id: agentId }),
        seq,
        file_id: item.file_id,
        offset: item.offset,
        length: item.length,
        sha256: item.sha256,
        read_at: item.read_at,
        received_at: nowIso,
        gap: body === null,
        ...("gap_reason" in item ? { gap_reason: item.gap_reason } : {}),
        ...(body === null ? {} : { body }),
        expire_at: expireAt,
      }),
      onConflict: "fail",
    }),
  );

  const tailKey = { pk: partitionOf(machineId), sk: tailSortOf(item.container_id, item.session_id, item.file_id) };
  const next = nextTail(tail, body, nowIso);
  if (next === null) {
    writes.push({ table: "local", op: "delete", key: tailKey, condition: ANY, onConflict: "fail" });
  } else {
    const created = putIfAbsent({
      table: "local",
      item: rowToCreate(tailCodec, {
        version: 1,
        machine_id: machineId,
        container_id: item.container_id,
        session_id: item.session_id,
        file_id: item.file_id,
        tail: next.tail,
        tail_since: next.since,
        expire_at: Math.floor(Date.parse(next.since) / 1000) + RETENTION_SECONDS,
      }),
      onConflict: "fail",
    });
    writes.push({ ...created, condition: ANY });
  }
  for (const id of dropped) {
    writes.push({ table: "local", op: "delete", key: { pk: partitionOf(machineId), sk: tailSortOf(item.container_id, item.session_id, id) }, condition: ANY, onConflict: "fail" });
  }
  return writes;
}

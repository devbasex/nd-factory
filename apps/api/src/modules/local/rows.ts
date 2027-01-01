import { readRow, sameValue } from "@nd-factory/contracts/row-codec";
import { TAIL_BYTES, type ChunkItem, type HeartbeatRequest, type HeartbeatSession, type StatusItem } from "@nd-factory/contracts/machine-endpoint";
import { parseLocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import type { RowKey } from "@nd-factory/contracts/rows/common";
import { chunkCodec, HOST_CONTAINER_ID, LOCAL_STATUS_ROWS_MAX, localInputCodec, type LocalInputRow, localSessionCodec, localSessionFormsCodec, localSessionRowV2, readMarkCodec, sessionCommandsCodec, sessionCommandsKey, type SessionCommandsRow, statusCodec, statusRow, tailCodec, type SessionContainerRow, type StatusRow, type TailRow } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically, writeOne } from "@nd-factory/core/conditional-write";
import type { Db, Page, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import type { Machine } from "../machines/machine-form.ts";
import type { Retention } from "./consultations.ts";
import { settledInput } from "./held-inputs.ts";
import { assembleConversation, type Conversation, hasNews, type HeldPosition, IS_MOVED, isWorthSaving, moveConversation, positionWrite } from "./conversation-form.ts";

/** ハートビートの会話と、開いている質問を上限で切って載せなかった残りの数 */
export type ReportedSession = HeartbeatSession & { readonly open_questions_remaining?: number };

// 手元の会話の行の読み取り。会話の本文（チャンクの行）は読まない。会話ごとの行はマシンのパーティション（MACHINE#<マシン>）に置く

// 読んだ版を条件に列を書き換える。並んだ 2 つの書き換えの片方だけが通る
export const patchedRow = (key: RowKey, version: number, patch: Readonly<Record<string, unknown>>, nowMs: number, onConflict: TransactItem["onConflict"]): TransactItem => ({
  table: "local",
  op: "update",
  key,
  update: [...Object.entries({ ...patch, updated_at: new Date(nowMs).toISOString() }).map(([path, value]) => ({ kind: "set" as const, path, value })), { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.exists("pk"), cond.eq("version", version)),
  onConflict,
});

/** 別の PC へ移したセッションの、元の PC に残る行か（取りやめた移す先の行も当たる）。残る分を削除している途中も含む。今のセッションとして扱わない */
export const isMovedAway = (row: Pick<SessionContainerRow, "state" | "moved_to">): boolean => row.state === "moved" || row.moved_to !== undefined;

// 会話の読み出しを見ている人がいるとみなす長さ（最終閲覧時刻からのミリ秒）
export const WATCHING_WINDOW = 30_000;

// 1 つの本体の下に返すサブエージェントの会話の数
const SUBAGENT_LIST_MAX = 200;

const partitionOf = (machineId: Id<"mch">): string => `MACHINE#${machineId}`;

// 本体の手元の会話の行のソートキー。サブエージェントの会話なら、本体の後ろに #SUB#<エージェントの ID> を付ける
export const sessionSortOf = (containerId: string, sessionId: string, agentId: string | null): string => {
  const base = `SESSION#${containerId}#${sessionId}`;
  return agentId === null ? base : `${base}#SUB#${agentId}`;
};

export const isExpired = (expireAt: number, nowMs: number): boolean => expireAt * 1000 <= nowMs;

// PC のシェルの会話のもの（0.2 台までの nd ランタイムが届けた行）か。期限で消えるまで、一覧とマシンへ渡す入力から除く（1 件を指す読み出しと操作は、入力の形が host を受けない）。
// 最小の版を 0.3.0 に上げた反映から 30 日たち、行が消えたら消す
export const isPcConversation = (row: { readonly container_id: string }): boolean => row.container_id === HOST_CONTAINER_ID;

// 手元の会話の行を強整合で 1 回読む。無い行と、読めない行（形が合わない版）は null
export async function readSession(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, agentId: string | null): Promise<Conversation | null> {
  const raw = await db.get("local", { pk: partitionOf(machineId), sk: sessionSortOf(containerId, sessionId, agentId) }, true);
  return raw === null ? null : assembleConversation(raw);
}

// 会話で使える命令と、その Skill の残りの数。別の行に無ければ（まだ移していない会話）、会話の行に残る前の値（残りの数は無い）。どちらも無ければ null
export async function readCommands(db: Db, session: Conversation, nowMs: number): Promise<Pick<SessionCommandsRow, "commands" | "skills_remaining"> | null> {
  const raw = await db.get("local", sessionCommandsKey(session), true);
  const read = raw === null ? null : readRow(sessionCommandsCodec, raw);
  if (read?.ok === true && !isExpired(read.row.expire_at, nowMs)) return read.row;
  return session.commands === undefined ? null : { commands: session.commands };
}

// 手元の会話の行だけが載る索引（tables.ts）。マシンの区切りの起動の時刻を持つ行は、会話の行だけである
const SESSIONS_INDEX = "local-sessions";

// 並べて読む会話の行。送り済みの位置（files・next_seq）と、前の形の行に残る使える命令（commands）は受け取らない（列を絞っても、読み取りの費用は行の大きさのまま減らない）
export type ListedSessionRow = Omit<Conversation, "whole" | "commands" | "open_questions_remaining">;
const LISTED_COLUMNS = Object.keys(localSessionRowV2.shape).filter((column) => !["files", "next_seq", "commands", "open_questions_remaining"].includes(column));
// 受け取らなかった位置の代わり。版 1 の行の形を通すためだけに補う
const UNREAD_POSITION = { files: {}, next_seq: 0 };

// 同じ会話の行を、コンテナごとに引く索引（tables.ts）。マシンの 30 日分の会話の代わりに、求めるコンテナの会話だけを読む
const CONTAINER_SESSIONS_INDEX = "container-sessions";

// 索引の 1 つの区切りを、最後の頁まで引く。索引をまだ読めなければ（read が null）、null を返す
async function allPages<Unreadable extends null = never>(read: (startKey: StoredRow | null) => Promise<Page | Unreadable>): Promise<StoredRow[] | Unreadable> {
  const found: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: Page | Unreadable = await read(startKey);
    if (page === null) return page;
    found.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  return found;
}

// マシンの会話の候補のうち、isWanted に合う置き場のもの
const ofMachine = async (db: Db, machineId: Id<"mch">, isWanted: (containerId: string) => boolean): Promise<StoredRow[]> =>
  (await allPages<never>((startKey) => db.queryIndex("local", SESSIONS_INDEX, { partition: { column: "pk", value: partitionOf(machineId) } }, { startKey }))).filter((raw) => isWanted(String(raw["container_id"])));

// 渡したコンテナの会話の候補。コンテナの ID はマシンの間で重なりうるので、ほかのマシンの行を落とす。
// 索引 container-sessions を埋め終わるまでは、マシンの会話の全部から同じ候補を選ぶ
async function ofContainers(db: Db, machineId: Id<"mch">, containerIds: Iterable<string>): Promise<StoredRow[]> {
  const wanted = new Set(containerIds);
  const found = await Promise.all([...wanted].map((id) => allPages((startKey) => db.queryNewIndex("local", CONTAINER_SESSIONS_INDEX, { partition: { column: "container_id", value: id } }, { startKey }))));
  const readable = found.filter((rows) => rows !== null);
  if (readable.length < found.length) return ofMachine(db, machineId, (id) => wanted.has(id));
  return readable.flat().filter((raw) => raw["machine_id"] === machineId);
}

// 索引で引いた候補のうち、ソートキーが prefix で始まり、区切りの数が depth の会話の行を、ソートキーの順に返す。行は本体をまとめて強整合で読む。
// 往復の回数は会話の数によらず、30 日分のチャンクも読まない。PC のシェルの会話は、行を読む前に候補から落とす
async function readListed(db: Db, machineId: Id<"mch">, candidates: readonly StoredRow[], prefix: string, depth: number): Promise<ListedSessionRow[]> {
  // 頁の間に起動の時刻が替わった会話は、索引に 2 回出うる
  const sorts = new Set(candidates.filter((raw) => raw["container_id"] !== HOST_CONTAINER_ID).map((raw) => String(raw["sk"])).filter((sk) => sk.startsWith(prefix) && sk.split("#").length === depth));
  const found = await db.getMany("local", [...sorts].map((sk) => ({ pk: partitionOf(machineId), sk })), true, LISTED_COLUMNS);
  const sortOf = (row: ListedSessionRow): string => sessionSortOf(row.container_id, row.session_id, row.agent_id ?? null);
  return found
    .flatMap((raw) => {
      const read = readRow(localSessionFormsCodec, { ...raw, ...UNREAD_POSITION });
      return read.ok ? [read.row] : [];
    })
    .sort((a, b) => (sortOf(a) < sortOf(b) ? -1 : 1));
}

// コンテナの中の本体の手元の会話の行だけを返す（チャンクの行とサブエージェントの会話の行を除く）。isWanted を渡せば、その置き場の会話だけを読む
export async function readSessions(db: Db, machineId: Id<"mch">, isWanted: (containerId: string) => boolean = () => true): Promise<readonly ListedSessionRow[]> {
  // 本体の行のソートキーは SESSION#<コンテナの ID>#<ラッパーの ID> の 3 区切り
  return readListed(db, machineId, await ofMachine(db, machineId, isWanted), "SESSION#", 3);
}

// 渡したコンテナの中の、本体の手元の会話の行だけを返す。読む量は、ほかのコンテナの会話の数によらない。求めるコンテナが分かっているときに readSessions の代わりに使う
export async function readContainerSessions(db: Db, machineId: Id<"mch">, containerIds: Iterable<string>): Promise<readonly ListedSessionRow[]> {
  return readListed(db, machineId, await ofContainers(db, machineId, containerIds), "SESSION#", 3);
}

// 本体の会話の行だけが、並べる列ごと載る索引（tables.ts）
const LISTED_SESSIONS_INDEX = "listed-sessions";

// 写していない世代の代わり。読むためだけに使い、書かない
const FILLER_INCARNATION = "00000000-0000-4000-8000-000000000000";

// 索引の 1 件を会話の行にする。鍵にある値は写していないので、鍵から戻す。写していない版と会話ログの位置は、行の形を通すためだけに補う
function listedOf(machineId: Id<"mch">, raw: StoredRow): ListedSessionRow[] {
  const [, container_id, session_id] = String(raw["sk"]).split("#");
  const read = readRow(localSessionCodec, { ...raw, schema_version: 1, version: 1, incarnation: FILLER_INCARNATION, machine_id: machineId, container_id, session_id, ...UNREAD_POSITION });
  return read.ok ? [read.row] : [];
}

/**
 * 動いている置き場の、本体の会話の行。1 つのセッションに、引継ぎで替わった終わった会話が 30 日分たまるので、行を 1 本ずつ（1 本 1 単位）でなく、索引でまとめて読む（#2950）。
 * 索引を埋め終わるまでと、前からある行に listed_container_id を付け終わるまで（isListed が偽）は、本体の行から同じ値を読む
 */
export async function readLiveSessions(db: Db, machineId: Id<"mch">, containerIds: readonly string[], isListed: boolean): Promise<readonly ListedSessionRow[]> {
  if (!isListed) return readContainerSessions(db, machineId, containerIds);
  const found = await Promise.all(containerIds.map((id) => allPages((startKey) => db.queryNewIndex("local", LISTED_SESSIONS_INDEX, { partition: { column: "listed_container_id", value: id } }, { startKey }))));
  const readable = found.filter((rows) => rows !== null);
  if (readable.length < found.length) return readContainerSessions(db, machineId, containerIds);
  // コンテナの ID はマシンの間で重なりうる。頁の間に起動の時刻が替わった会話は 2 回出うる
  const rows = new Map(readable.flat().filter((raw) => raw["pk"] === partitionOf(machineId)).map((raw) => [String(raw["sk"]), raw]));
  return [...rows].sort(([a], [b]) => (a < b ? -1 : 1)).flatMap(([, raw]) => listedOf(machineId, raw));
}

// 1 回のハートビートで listed_container_id を付ける行の数
const LISTED_PER_BEAT = 100;

/** listed_container_id の無い、前からある本体の会話の行に付ける。どの行にも付いたら真を返す */
export async function listSessionRows(db: Db, machineId: Id<"mch">): Promise<boolean> {
  const sorts = [...new Set((await ofMachine(db, machineId, () => true)).map((raw) => String(raw["sk"])).filter((sk) => sk.split("#").length === 3))];
  const rows = await db.getMany("local", sorts.map((sk) => ({ pk: partitionOf(machineId), sk })), true, ["pk", "sk", "container_id", "listed_container_id"]);
  const left = rows.filter((raw) => raw["listed_container_id"] === undefined);
  // 途中で消えた行は、条件が外れるだけで残りに数えない
  await Promise.all(
    left.slice(0, LISTED_PER_BEAT).map((raw) =>
      writeOne(db, { table: "local", op: "update", key: { pk: String(raw["pk"]), sk: String(raw["sk"]) }, update: [{ kind: "set", path: "listed_container_id", value: raw["container_id"] }], condition: cond.exists("pk"), onConflict: "fail" }),
    ),
  );
  return left.length <= LISTED_PER_BEAT;
}

// その本体の下のサブエージェントの会話の行だけを返す。TTL を過ぎてまだ消えていない行を除いてから SUBAGENT_LIST_MAX 件で切り、
// 最後にチャンクを受けた時刻の新しい順に返す（期限切れの行が枠を埋めて、期限内の会話が欠けないようにする）。
// remaining は、上限で切って返さなかった残りの数（切っていなければ 0）。期限切れの行は数えない
export async function readSubagentSessions(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, nowMs: number): Promise<{ readonly rows: readonly ListedSessionRow[]; readonly remaining: number }> {
  // サブエージェントの会話の行のソートキーは SESSION#<コンテナの ID>#<ラッパーの ID>#SUB#<エージェントの ID> の 5 区切り
  const found = await readListed(db, machineId, await ofContainers(db, machineId, [containerId]), `${sessionSortOf(containerId, sessionId, null)}#SUB#`, 5);
  const alive = found.filter((row) => !isExpired(row.expire_at, nowMs));
  const rows = alive.slice(0, SUBAGENT_LIST_MAX);
  return { rows: rows.sort((a, b) => (b.last_chunk_at ?? "").localeCompare(a.last_chunk_at ?? "")), remaining: alive.length - rows.length };
}

// 状態を読む、置き場ごとの終わった会話の数。新しい会話の状態がまだ届かない間、フロントが前の会話の状態で補う
const ENDED_STATUSES = 2;

/** 一覧で状態を返す会話。終わっていない会話と、置き場ごとに新しく始まった 2 本。それより前の終わった会話の状態は、その会話を指して読む */
export function withShownStatus(rows: readonly ListedSessionRow[]): readonly ListedSessionRow[] {
  const newest = [...rows].sort((a, b) => b.started_at.localeCompare(a.started_at));
  const seen = new Map<string, number>();
  return newest.filter((row) => {
    const nth = (seen.get(row.container_id) ?? 0) + 1;
    seen.set(row.container_id, nth);
    return nth <= ENDED_STATUSES || row.state?.kind !== "ended";
  });
}

const STATUS_COLUMNS = Object.keys(statusRow.shape);

// 状態は 5 秒ごとに読み直す表示の値なので、いつもは結果整合で読む（読み取りの費用が半分になる）。
// 渡した会話のセッションの状態の行を <コンテナの ID>#<ラッパーの ID> から行への写像にして返す。TTL を過ぎてまだ消えていない行は除く
export async function readStatuses(db: Db, machineId: Id<"mch">, sessions: readonly Pick<ListedSessionRow, "container_id" | "session_id">[], nowMs: number, consistent = false): Promise<ReadonlyMap<string, StatusRow>> {
  const keys = sessions.map((row) => ({ pk: partitionOf(machineId), sk: `STATUS#${row.container_id}#${row.session_id}` }));
  const map = new Map<string, StatusRow>();
  for (const raw of await db.getMany("local", keys, consistent, STATUS_COLUMNS)) {
    const read = readRow(statusCodec, raw);
    if (read.ok && !isExpired(read.row.expire_at, nowMs)) map.set(`${read.row.container_id}#${read.row.session_id}`, read.row);
  }
  return map;
}

// 持ち主の最終閲覧時刻の行（USER#<持ち主> / LOCAL_READ）の鍵
export const readMarkKeyOf = (userId: Id<"usr">): { pk: string; sk: string } => ({ pk: `USER#${userId}`, sk: "LOCAL_READ" });

// 最終閲覧時刻の行を読んだ値（保存してある read_at の文字列と、そのミリ秒）。無い行と読めない行は null
export async function readReadMark(db: Db, userId: Id<"usr">, consistent: boolean, log?: Logger): Promise<{ readonly readAt: string; readonly readAtMs: number } | null> {
  const raw = await db.get("local", readMarkKeyOf(userId), consistent);
  if (raw === null) return null;
  const read = readRow(readMarkCodec, raw);
  if (read.ok) return { readAt: read.row.read_at, readAtMs: Date.parse(read.row.read_at) };
  log?.warn("最終閲覧時刻の行の形が違う", { user_id: userId });
  return null;
}

// エンドポイント machine の要求の間隔（秒）。最終閲覧時刻が 30 秒以内なら 2、そうでなければ（行が無いときも）60。
// 読み取りの障害と読めない行でも 60 を返し、見ている人がいないときと分けられるよう、ログに残す（#3520）
export async function requestIntervalOf(db: Db, ownerId: Id<"usr">, nowMs: number, log: Logger): Promise<2 | 60> {
  try {
    const mark = await readReadMark(db, ownerId, false, log);
    return mark !== null && nowMs - mark.readAtMs <= WATCHING_WINDOW ? 2 : 60;
  } catch (error) {
    log.warn("最終閲覧時刻を読めない。要求の間隔を 60 秒にする", { user_id: ownerId, error: errorNameOf(error) });
    return 60;
  }
}

// ---- ハートビートが書く手元の会話の行とセッションの状態の行 ----


// 値の有無によらず通る条件（状態の行の上書きと消す書き込みに使う）
export const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));

// 消すときの 1 回の書き込みの行の数
const PURGE_BATCH = 25;

/** マシンの区切りの、ソートキーが頭 prefix にそろう行を全部消す */
export async function purgePrefix(db: Db, machineId: string, prefix: string): Promise<void> {
  const pk = `MACHINE#${machineId}`;
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("local", { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "begins_with", value: prefix } }, { limit: PURGE_BATCH, consistent: true, startKey });
    // 消したセッションの印の行を作り直さないよう、変化の印を進めない
    const writes = page.items.map((row): TransactItem => ({ table: "local", op: "delete", key: { pk, sk: String(row["sk"]) }, condition: ANY, onConflict: "fail", marks: [] }));
    if (writes.length > 0 && !(await writeAtomically(db, writes)).ok) throw new Error("セッションの行の削除が外れた");
    startKey = page.lastKey;
  } while (startKey !== null);
}

// 届いた使える命令と、会話の行に残る前の形の使える命令を、別の行に書く。会話の行から前の値を外す書き込み（buildSessionWrites）より先に確定させる。
// 大きい行が会話の数だけ並ぶと 1 つのトランザクションの上限を超えるので、1 行ずつ書く。同じ値の上書きなので、後の確定が外れても次の要求が書き直せる
async function moveCommands(db: Db, machineId: Id<"mch">, sessions: readonly HeartbeatSession[], skillsRemaining: HeartbeatRequest["session_skills_remaining"], existing: readonly (Conversation | null)[], nowMs: number, retention: Retention): Promise<void> {
  await Promise.all(
    sessions.map(async ({ container_id, session_id, commands: sent }, index) => {
      const commands = sent ?? existing[index]?.commands;
      if (commands === undefined) return;
      const count = skillsRemaining?.find((one) => one.container_id === container_id && one.session_id === session_id)?.count;
      const row = rowToCreate(sessionCommandsCodec, { version: 1, machine_id: machineId, container_id, session_id, commands, ...(count === undefined ? {} : { skills_remaining: count }), expire_at: Math.floor(nowMs / 1000) + retention(container_id) });
      await writeAtomically(db, [{ ...putIfAbsent({ table: "local", item: row, onConflict: "fail" }), condition: ANY }]);
    }),
  );
}

// ハートビートのセッションファイル（コンテナの ID とラッパーの ID の組）ごとに、手元の会話の行をまとめて強整合で読み、行ごとの書き込みを返す。自分で書くのは、使える命令の行（moveCommands）と、前の形の会話を新しい形へ移す書き込み（moveConversation）だけ。
// 行があり TTL を過ぎていなければ、値が変わったとき（確かめた時刻だけなら 60 秒ごと）だけ、読んだ版を条件に名前・役割・起動の時刻・開いている問いとその残りの数・会話の状態・NDF のバージョン・コンテナの名前だけを書き（残りの数と会話の状態と NDF のバージョンは、載せなければ消す）、会話ログの ID ごとの位置（files）・連番・TTL は変えない。
// 行が無ければ作り、TTL を過ぎていれば TTL を今から残す長さ（retention）にする（送り済みの位置の行は、その行の期限で空とみなす）。連番は、TTL を過ぎてまだ消えていない行では次の値を残し、行が無いときは今のミリ秒から始める
export async function buildSessionWrites(db: Db, machineId: Id<"mch">, { sessions, session_skills_remaining }: Pick<HeartbeatRequest, "session_skills_remaining"> & { readonly sessions: readonly ReportedSession[] }, nowMs: number, retention: Retention): Promise<readonly TransactItem[]> {
  // 同じ組が 2 つ並ぶと 1 つのトランザクションで同じ行を 2 回書くので、後の値を取る
  const unique = [...new Map(sessions.map((session) => [`${session.container_id}\u0000${session.session_id}`, session])).values()];
  const existing = await Promise.all(unique.map((session) => readSession(db, machineId, session.container_id, session.session_id, null)));
  await moveCommands(db, machineId, unique, session_skills_remaining, existing, nowMs, retention);
  const writes = await Promise.all(unique.map(async (session, index): Promise<TransactItem[]> => {
    const expireAt = Math.floor(nowMs / 1000) + retention(session.container_id);
    const read = existing[index] ?? null;
    // 0 は切っていないこと
    const questionsRemaining = session.open_questions_remaining || undefined;
    const shared = {
      name: session.name,
      role: session.role,
      started_at: session.started_at,
      open_questions: session.open_questions ?? [],
      ...(questionsRemaining === undefined ? {} : { open_questions_remaining: questionsRemaining }),
      ...(session.state === undefined ? {} : { state: session.state }),
      ...(session.ndf_version === undefined ? {} : { ndf_version: session.ndf_version }),
      ...(session.container_name === undefined ? {} : { container_name: session.container_name }),
      ...(session.continues === undefined ? {} : { continues: session.continues }),
      listed_container_id: session.container_id,
    };
    if (read === null) {
      const created = putIfAbsent({
        table: "local",
        item: rowToCreate(localSessionFormsCodec, { version: 1, machine_id: machineId, container_id: session.container_id, session_id: session.session_id, ...shared, expire_at: expireAt }),
        onConflict: "fail",
      });
      return [created];
    }
    const key = { pk: partitionOf(machineId), sk: sessionSortOf(session.container_id, session.session_id, null) };
    const expired = isExpired(read.expire_at, nowMs);
    const facts = { ...shared, state: session.state, ndf_version: session.ndf_version, open_questions_remaining: questionsRemaining };
    if (!expired && read.commands === undefined && !isWorthSaving(read, facts)) return [];
    // 1 つのトランザクションの行の数を超えないよう、前の形の会話は 1 件ずつ先に移す
    const row = await moveConversation(db, read);
    const updated: TransactItem = {
      table: "local",
      op: "update",
      key,
      update: [
        ...Object.entries(shared).map(([path, value]) => ({ kind: "set" as const, path, value })),
        // 状態の分からない会話に、前の状態を残さない（古い版の nd ランタイムで続けた会話が「終わった」のままにならない）
        ...(session.state === undefined ? [{ kind: "remove" as const, path: "state" }] : []),
        // NDF のバージョンも、最後のハートビートの値にそろえる。載せなくなった会話に、前のバージョンを残さない
        ...(session.ndf_version === undefined ? [{ kind: "remove" as const, path: "ndf_version" }] : []),
        // 切らなくなった会話に、前の残りの数を残さない
        ...(questionsRemaining === undefined ? [{ kind: "remove" as const, path: "open_questions_remaining" }] : []),
        // 使える命令は別の行へ移した（moveCommands）
        ...(row.commands === undefined ? [] : [{ kind: "remove" as const, path: "commands" }]),
        ...(expired ? [{ kind: "set" as const, path: "expire_at", value: expireAt }] : []),
        { kind: "increment" as const, path: "version", by: 1 },
      ],
      condition: cond.and(cond.eq("version", row.version), IS_MOVED),
      onConflict: "fail",
      // 確かめた時刻を進めるだけなら、変化の印を進めない
      ...(expired || hasNews(read, facts) ? {} : { marks: [] }),
    };
    return [updated];
  }));
  return writes.flat();
}

// 状態の行のキー（<コンテナの ID>#<ラッパーの ID>）から、最後に書いた時刻のミリ秒への写像
type StatusKeys = ReadonlyMap<string, number>;

const statusKeyOf = (row: StoredRow): string => `${String(row["container_id"])}#${String(row["session_id"])}`;
const statusKeysOf = (rows: readonly StoredRow[]): StatusKeys => new Map(rows.map((row) => [statusKeyOf(row), Date.parse(String(row["received_at"]))]));

// 状態を書くときに照らす、今ある状態の行。どの会話にも状態の行がもうあれば、行は増えないので数えず、その会話の分だけを返す
async function storedStatuses(db: Db, machineId: Id<"mch">, statuses: readonly StatusItem[]): Promise<readonly StoredRow[]> {
  const pk = partitionOf(machineId);
  const sorts = new Set(statuses.map((item) => `STATUS#${item.container_id}#${item.session_id}`));
  const held = await db.getMany("local", [...sorts].map((sk) => ({ pk, sk })), true, ["container_id", "session_id", "received_at", "status"]);
  if (held.length === sorts.size) return held;
  return await allPages<never>((startKey) => db.query("local", { partition: { column: "pk", value: pk }, sort: { column: "sk", op: "begins_with", value: "STATUS#" } }, { consistent: true, startKey }));
}

// 状態の行のソートキーのうち、セッションのコンテナ（ses_…）の分を飛ばした 2 つの幅。キーは文字の順に並ぶ
const OTHER_STATUSES = [
  { low: "STATUS#", high: "STATUS#ses_" },
  { low: "STATUS#ses`", high: "STATUS$" },
];

/**
 * 状態の行がある、セッションのコンテナでない置き場。前の形の行に status_keys が残っていればその列から、無ければ状態の行そのものから引く（要求がマシンの行を書くときは、移しても移さなくても status_keys を外すので、残っている間の一覧は古くない）。
 * 会話の索引から引かない。30 日分の会話を読むうえ、状態の届いていない置き場まで動いているとみなし、一覧の中身が変わる
 */
export async function statusPlaces(db: Db, machine: Machine, consistent: boolean, nowMs: number): Promise<readonly string[]> {
  if (machine.status_keys !== undefined) return Object.keys(machine.status_keys).map((key) => key.split("#")[0] ?? "");
  const partition = { column: "pk", value: partitionOf(machine.machine_id as Id<"mch">) };
  const found = await Promise.all(OTHER_STATUSES.map((range) => allPages<never>((startKey) => db.query("local", { partition, sort: { column: "sk", op: "between", ...range } }, { consistent, startKey }))));
  return found.flat().filter((row) => !isExpired(Number(row["expire_at"]), nowMs)).map((row) => String(row["container_id"]));
}

/**
 * セッションの状態の行の書き込み。今ある状態の行から数え、マシンの行には何も書かない（同じ事実を 2 か所に持たない）
 */
export async function machineStatusWrites(db: Db, machineId: Id<"mch">, statuses: readonly StatusItem[], nowMs: number, retention: Retention): Promise<readonly TransactItem[]> {
  if (statuses.length === 0) return [];
  const held = await storedStatuses(db, machineId, statuses);
  const before = new Map(held.map((row) => [statusKeyOf(row), row["status"]]));
  // 中身が前と同じ状態の行は、受けた時刻だけを進め、変化の印を進めない
  return buildStatusWrites(machineId, statuses, statusKeysOf(held), nowMs, retention).map((write) => {
    const status = write.item === undefined ? undefined : before.get(statusKeyOf(write.item));
    return status !== undefined && sameValue(status, write.item?.["status"]) ? { ...write, marks: [] } : write;
  });
}

// known は今ある状態の行のキー。残す長さ（retention）より前に書いたキーを落とし、要素ごとに状態の行を条件なしで上書きする。キーが無く満ちていれば、最も前に書いたキー（この要求で書くキーを除く）を落として状態の行を消す。
// status は parseLocalSessionStatus で読み、知らない項目を落とした値を書く
export function buildStatusWrites(machineId: Id<"mch">, statuses: readonly StatusItem[], known: StatusKeys, nowMs: number, retention: Retention): readonly TransactItem[] {
  const keys = new Map([...known].filter(([key, at]) => at > nowMs - retention(key.split("#")[0] ?? "") * 1000));
  const writes: TransactItem[] = [];
  const written = new Set(statuses.map((item) => `${item.container_id}#${item.session_id}`));
  const receivedAt = new Date(nowMs).toISOString();
  // 期限で落ちたキーの状態の行は、DynamoDB の TTL が消す
  for (const item of statuses) {
    const status = parseLocalSessionStatus(item.status);
    if (status === null) continue;
    const key = `${item.container_id}#${item.session_id}`;
    if (!keys.has(key) && keys.size >= LOCAL_STATUS_ROWS_MAX) {
      const oldest = [...keys].filter(([candidate]) => !written.has(candidate)).sort((a, b) => a[1] - b[1])[0];
      if (oldest !== undefined) {
        keys.delete(oldest[0]);
        writes.push({ table: "local", op: "delete", key: { pk: partitionOf(machineId), sk: `STATUS#${oldest[0]}` }, condition: ANY, onConflict: "fail", marks: [] });
      }
    }
    keys.set(key, nowMs);
    const created = putIfAbsent({
      table: "local",
      item: rowToCreate(statusCodec, { version: 1, machine_id: machineId, container_id: item.container_id, session_id: item.session_id, status, received_at: receivedAt, expire_at: Math.floor(nowMs / 1000) + retention(item.container_id) }),
      onConflict: "fail",
    });
    writes.push({ ...created, condition: ANY });
  }
  return writes;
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

type Files = HeldPosition["files"];

// 会話ログの ID ごとの位置。TTL を過ぎてまだ消えていない行は空として扱う
function liveFiles(held: HeldPosition | null, nowMs: number): Files {
  return held === null || isExpired(held.expire_at, nowMs) ? {} : held.files;
}

// 最後に受けてから残す長さ（秒）を過ぎた会話ログの ID か（ちょうどは残す）
const isStaleFile = (file: Files[string], nowMs: number, keepSeconds: number): boolean => nowMs - Date.parse(file.last_at) > keepSeconds * 1000;

// 照合に使う会話ログの ID の位置。位置を持つ行が TTL を過ぎているか、その ID の last_at が残す長さを過ぎていれば、行に無い ID として扱う
// （同じラッパーの別 ID の受信で会話の行が残っていても、期限切れの ID の再送を duplicate にしない）
export function liveFile(held: HeldPosition | null, fileId: string, nowMs: number, keepSeconds: number): Files[string] | undefined {
  const file = liveFiles(held, nowMs)[fileId];
  return file === undefined || isStaleFile(file, nowMs, keepSeconds) ? undefined : file;
}

// 受けた後の files と、落とす ID。last_at が残す長さより前の ID と、新しい ID で 33 個になるときの最も古い ID を落とす
function nextFiles(files: Files, fileId: string, entry: Files[string], nowMs: number, keepSeconds: number): { readonly files: Files; readonly dropped: readonly string[] } {
  const dropped: string[] = [];
  const kept = Object.entries(files).filter(([id, file]) => {
    const stale = id !== fileId && isStaleFile(file, nowMs, keepSeconds);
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

/** 本文を受ける会話と、その送り済みの位置 */
export type Accepting = { readonly session: Conversation; readonly held: HeldPosition };

// 受けるチャンクの書き込み。手元の会話の行の版を条件に files・連番・最後に受けた時刻・TTL を進め、チャンクの行を作り、末尾の行を上書きする（欠落範囲のマーカーでは消す）。
// 落とす ID の末尾の行を消す書き込みも同じ並びに入れる。行が無ければ「無いときだけ作る」書き込みにし、連番を nowMs から始める。自分では書かない。
// body は本文のバイト列（欠落範囲のマーカーは null）。手元の会話の行の TTL は今から、末尾の行の TTL は tail_since から、keepSeconds の長さにする
export function buildAccept(machineId: Id<"mch">, accepting: Accepting | null, tail: TailRow | null, item: ChunkItem, body: Uint8Array<ArrayBuffer> | null, nowMs: number, keepSeconds: number): readonly TransactItem[] {
  const nowIso = new Date(nowMs).toISOString();
  const expireAt = Math.floor(nowMs / 1000) + keepSeconds;
  const agentId = item.agent_id ?? null;
  const seq = Math.max(accepting?.held.next_seq ?? nowMs, nowMs);
  const entry = { next_offset: item.offset + item.length, ...(body === null ? {} : { last: { offset: item.offset, length: item.length, sha256: item.sha256 } }), last_at: nowIso };
  const { files, dropped } = nextFiles(liveFiles(accepting?.held ?? null, nowMs), item.file_id, entry, nowMs, keepSeconds);
  const writes: TransactItem[] = [];

  const talk = { machine_id: machineId, container_id: item.container_id, session_id: item.session_id, ...(agentId === null ? {} : { agent_id: agentId }) };
  writes.push(positionWrite(talk, { files, next_seq: seq + 1, expire_at: expireAt, version: (accepting?.held.version ?? 0) + 1 }));
  if (accepting === null) {
    writes.push(
      putIfAbsent({
        table: "local",
        item: rowToCreate(localSessionFormsCodec, {
          version: 1,
          ...talk,
          ...(agentId === null ? { listed_container_id: item.container_id } : {}),
          ...(item.parent_file_id === undefined ? {} : { parent_file_id: item.parent_file_id }),
          ...(item.tool_use_id === undefined ? {} : { tool_use_id: item.tool_use_id }),
          // 名前・起動の時刻・NDF のバージョンは次のハートビートで入る（サブエージェントの会話は持たない）
          name: "",
          role: item.role,
          started_at: nowIso,
          last_chunk_at: nowIso,
          expire_at: expireAt,
        }),
        onConflict: "fail",
      }),
    );
  } else {
    const { session } = accepting;
    writes.push({
      table: "local",
      op: "update",
      key: { pk: partitionOf(machineId), sk: sessionSortOf(item.container_id, item.session_id, agentId) },
      update: [
        { kind: "set", path: "last_chunk_at", value: nowIso },
        { kind: "set", path: "expire_at", value: expireAt },
        // サブエージェントの会話の tool_use_id は、後から届いたときだけ書き足す
        ...(agentId !== null && session.tool_use_id === undefined && item.tool_use_id !== undefined ? [{ kind: "set" as const, path: "tool_use_id", value: item.tool_use_id }] : []),
        { kind: "increment", path: "version", by: 1 },
      ],
      condition: cond.and(cond.eq("version", session.version), IS_MOVED),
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
        expire_at: Math.floor(Date.parse(next.since) / 1000) + keepSeconds,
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

/** 会話へ送った文 1 つ。無いか、期限を過ぎていれば null。渡す期限を過ぎた人の文は「渡せなかった」に替える */
export async function readInput(db: Db, machineId: string, inputId: string, nowMs: number): Promise<LocalInputRow | null> {
  const raw = await db.get("local", { pk: `MACHINE#${machineId}`, sk: `INPUT#${inputId}` }, true);
  const read = raw === null ? null : readRow(localInputCodec, raw);
  return read?.ok === true && !isExpired(read.row.expire_at, nowMs) ? settledInput(read.row, nowMs) : null;
}

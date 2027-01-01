import { readRow } from "@nd-factory/contracts/row-codec";
import { chunkCodec, chunkSeqKey, readMarkCodec, CHUNK_SEQ_DIGITS, type ChunkRow, isListedConversation, isSessionContainer, type MachineRow, type StatusRow, STOPPED_CONTAINER_STATES } from "@nd-factory/contracts/rows/local";
import { isSelf, type Principal } from "@nd-factory/core/auth";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { noteReading } from "@nd-factory/core/read-meter";
import { parseId, type Id } from "@nd-factory/core/ids";
import { LOCAL_MESSAGES_PAGE_MAX } from "@nd-factory/contracts/operations";
import { record } from "../machines/registry.ts";
import { readMachine, readOwnerMachines } from "../machines/rows.ts";
import type { LocalDeps } from "./index.ts";
import type { Machine } from "../machines/machine-form.ts";
import type { Conversation } from "./conversation-form.ts";
import { hiddenContainers, readContainers } from "./consultations.ts";
import { isExpired, type ListedSessionRow, readCommands, readLiveSessions, readMarkKeyOf, readReadMark, readSession, readSessions, readStatuses, readSubagentSessions, sessionSortOf, statusPlaces, WATCHING_WINDOW, withShownStatus } from "./rows.ts";
import { EMPTY_LIST, localReadAllowed } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";

// 手元の会話の 2 つの読み出し（local_sessions.list・local_messages.list）、最終閲覧時刻の書き込み。
// 読めるのはマシンの持ち主の本人のログインと、持ち主が範囲に手元のマシンを選んだふつうの委任だけで、チームの席は読まない（machines.md の決定 218・I30）。
// 読めない主体・登録を解除したマシン・無いマシンは、一覧は空、1 件を指す読み出しは 404 にして、存在を漏らさない

// 1 回の応答に入れる本文の合計（復号したバイト数）。base64 で増えた応答が Lambda の応答の上限（6 MB）に収まるようにする。
// 要素ごとでなく要求（HTTP の応答）の全体で共有し、要素の順に残りを配る（複数の要素の一括取得でも上限を超えない）
const RESPONSE_BODY_LIMIT = 4 * 1024 * 1024;

// 1 回の応答に入れるチャンクの応答の形（base64 の本文と、連番などの値を含む JSON）の合計のバイト数。
// Lambda の応答の上限（6 MiB）から、要素の結果の包みと応答の包みの分に 256 KiB を残す。本文の合計と同じく要求の全体で共有する
export const RESPONSE_ENCODED_LIMIT = 6 * 1024 * 1024 - 256 * 1024;

// 要求の全体で使った量。dispatch が要求ごとに作る requestScope に置き、同じ要求の要素どうしで共有する
type ResponseBudget = { bodyBytes: number; encodedBytes: number };
const BUDGET_KEY = Symbol("local_messages.response_budget");

function budgetOf(ctx: HandlerContext): ResponseBudget {
  const existing = ctx.requestScope.get(BUDGET_KEY) as ResponseBudget | undefined;
  if (existing !== undefined) return existing;
  const created: ResponseBudget = { bodyBytes: 0, encodedBytes: 0 };
  ctx.requestScope.set(BUDGET_KEY, created);
  return created;
}

// 最終閲覧時刻を書き直さない間隔（ミリ秒）。並んだ読み出しが同じ行へ書き込みを重ねないようにする
const READ_MARK_MIN_GAP = 10_000;

// 最終閲覧時刻の行の TTL（秒）
const READ_MARK_TTL_SECONDS = 86_400;

const NOT_FOUND = { ok: false, status: 404, reason: "not_found" } as const;
const ITEM_INVALID = { ok: false, status: 400, reason: "item_invalid" } as const;

const textOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

// 読み出しの持ち主。人のログインと委任は、利用者の ID が持ち主の候補で、手元の会話を読める主体でなければ null
export function readerOf(principal: Principal): Id<"usr"> | null {
  if (!isSelf(principal) && principal.kind !== "delegation") return null;
  return localReadAllowed(principal, principal.userId) ? principal.userId : null;
}

// 最終閲覧時刻を書く。本人のログイン（委任でない）の読み出しだけが呼ぶ。
// 保存した時刻が 10 秒より古いか行が無いときだけ、読んだ値を条件に今の時刻で上書きする。
// 条件に外れた書き込みと障害は投げず、ログに残す（読み出しの応答を変えない）。
// 書けて、前の時刻が 30 秒より古いか無かったときは、持ち主のマシンの接続へ wake を送る（wakeMachines）。返す値は、起こしたか
// 短い間隔で読み直す呼び手だけが、consistent を偽にして前の時刻を結果整合で読む。古い時刻を読んでも、書き込みの条件が外れるだけである
export async function touchReadMark(deps: LocalDeps, db: Db, userId: Id<"usr">, nowMs: number, consistent = true): Promise<boolean> {
  try {
    const mark = await readReadMark(db, userId, consistent);
    if (mark !== null && nowMs - mark.readAtMs < READ_MARK_MIN_GAP) return false;
    const readAt = new Date(nowMs).toISOString();
    const expireAt = Math.floor(nowMs / 1000) + READ_MARK_TTL_SECONDS;
    const item: TransactItem =
      mark === null
        ? putIfAbsent({ table: "local", item: rowToCreate(readMarkCodec, { version: 1, user_id: userId, read_at: readAt, expire_at: expireAt }), onConflict: "fail" })
        : {
            table: "local",
            op: "update",
            key: readMarkKeyOf(userId),
            update: [
              { kind: "set", path: "read_at", value: readAt },
              { kind: "set", path: "expire_at", value: expireAt },
              { kind: "increment", path: "version", by: 1 },
            ],
            condition: cond.and(cond.exists("pk"), cond.eq("read_at", mark.readAt)),
            onConflict: "fail",
          };
    await db.writeOne(item);
    const wake = mark === null || nowMs - mark.readAtMs > WATCHING_WINDOW;
    // 見ている人が来た（前の時刻が 30 秒より古いか無い）。持ち主のすべてのマシンの接続へ wake を送る。送れなくても応答を変えない
    if (wake) await wakeMachines(deps, db, userId);
    return wake;
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    // 条件の外れ（並んだ読み出しが先に書いた）は通常の動きで、障害だけを warn にする
    if (name === "ConditionalCheckFailedException" || name === "TransactionConflictException") deps.log?.info("最終閲覧時刻の書き込みが外れた", { error: name });
    else deps.log?.warn("最終閲覧時刻を書けない", { error: name });
    return false;
  }
}

// 置き場の状態。マシンの行の places のそのコンテナの状態で、places に無ければ unknown
function placeStateOf(machine: MachineRow, containerId: string): "running" | "stopped" | "removed" | "unknown" {
  return machine.places?.find((place) => place.container_id === containerId)?.state ?? "unknown";
}

// 応答にする会話の行。使える命令は長く、開いている質問の残りの数は一覧の索引に写していないので、1 つの会話を指して読んだ本体の行にだけ付ける
type ViewedSessionRow = ListedSessionRow & Pick<Conversation, "commands" | "open_questions_remaining"> & { readonly skills_remaining?: number | undefined; readonly subagents_remaining?: number | undefined };

// 行に無い任意の項目は null で返す。keys の順に並べる
function nullsOf<K extends keyof ViewedSessionRow>(row: ViewedSessionRow, keys: readonly K[]): Record<K, ViewedSessionRow[K] | null> {
  return Object.fromEntries(keys.map((key) => [key, row[key] ?? null])) as Record<K, ViewedSessionRow[K] | null>;
}

function sessionView(machine: MachineRow, row: ViewedSessionRow, statuses: ReadonlyMap<string, StatusRow>): Record<string, unknown> {
  // サブエージェントの会話は状態を持たない
  const status = row.agent_id === undefined ? statuses.get(`${row.container_id}#${row.session_id}`) : undefined;
  return {
    machine_id: row.machine_id,
    container_id: row.container_id,
    place: { name: row.container_name ?? null },
    place_state: placeStateOf(machine, row.container_id),
    session_id: row.session_id,
    ...nullsOf(row, ["agent_id", "parent_file_id", "tool_use_id"]),
    name: row.name,
    role: row.role,
    started_at: row.started_at,
    ...nullsOf(row, ["last_chunk_at"]),
    status: status === undefined ? null : status.status,
    status_received_at: status === undefined ? null : status.received_at,
    open_questions: row.open_questions ?? [],
    ...(row.open_questions_remaining === undefined ? {} : { open_questions_remaining: row.open_questions_remaining }),
    ...nullsOf(row, ["state", "continues", "ndf_version"]),
    commands: row.commands ?? null,
    ...(row.skills_remaining === undefined ? {} : { skills_remaining: row.skills_remaining }),
    ...(row.subagents_remaining === undefined ? {} : { subagents_remaining: row.subagents_remaining }),
  };
}

// 会話の置き場が止まっても消えてもいないマシンの置き場。セッションのコンテナならその状態で、ほかの置き場はマシンが届けた置き場の状態で決める（フロントの一覧の停止中と同じ分け方）。
// 行の無いセッションのコンテナは、削除したもの。状態の届いていない置き場は、会話の状態が届いていれば動いているとみなす（作ったばかりで、次のハートビートが置き場を届ける）。
// 会話の行を読まずに決めるので、終わった会話が増えても読む量は変わらない（#2940）
async function livePlacesOf(db: Db, machine: Machine, consistent: boolean, nowMs: number): Promise<ReadonlySet<string>> {
  const containers = (await readContainers(db, machine.machine_id, consistent)).filter((row) => !STOPPED_CONTAINER_STATES.includes(row.state)).map((row) => row.session_id as string);
  const others = [...(machine.places ?? []).map((place) => place.container_id), ...(await statusPlaces(db, machine, consistent, nowMs))].filter((id) => {
    const state = placeStateOf(machine, id);
    return !isSessionContainer(id) && state !== "stopped" && state !== "removed";
  });
  return new Set([...containers, ...others]);
}

// 読める持ち主のマシンの手元の会話を返す。入力の machine_id があればそのマシンだけ、container_id と session_id があればその本体と
// 下のサブエージェントの会話だけ、container_id だけならその置き場の本体だけ、どちらも無ければ本体だけを返す。state があれば、置き場が止まっていない（active）か止まった（ended）会話だけを返す。マシンごとの行の数に上限があるので（1 台 50 本とサブエージェントの会話 200 本）、
// ページ送りは持たず、limit と cursor は読まない（next_cursor は常に null）。
// TTL を過ぎてまだ消えていない行と、バトラーの会話（人が話す会話でない）は出さない
export function localSessionsListHandler(deps: LocalDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const body = record(item);
    const containerId = textOf(body["container_id"]);
    const sessionId = textOf(body["session_id"]);
    const state = textOf(body["state"]);
    const isPointed = containerId !== null && sessionId !== null;
    // 読む量が桁で違うので、診断の関数が分けて数えられるよう残す（docs/nd-factory/detail/cost.md の「読み取りの量の見張り」）
    noteReading(isPointed ? "conversation" : containerId !== null ? "session" : (state ?? "all"));
    const owner = readerOf(ctx.principal);
    if (owner === null) return EMPTY_LIST;
    const nowMs = ctx.clock.epochMs();
    const only = textOf(body["machine_id"]);
    // 一覧は 5 秒ごとに読み直すので、マシンとコンテナの行を結果整合で読む。1 つの会話を指した読み出しは強整合のまま
    const machines = (await readOwnerMachines(ctx.db, owner, isPointed)).filter((m) => only === null || m.machine_id === only).sort((a, b) => (a.machine_id < b.machine_id ? -1 : a.machine_id > b.machine_id ? 1 : 0));
    const hidden = await hiddenContainers(ctx);
    const items: Record<string, unknown>[] = [];
    for (const machine of machines) {
      const machineId = machine.machine_id as Id<"mch">;
      const live = state === null ? null : await livePlacesOf(ctx.db, machine, isPointed, nowMs);
      const isShown = (container: string): boolean => (containerId === null || container === containerId) && !hidden.has(container) && (live === null || live.has(container) === (state === "active"));
      const rows = (await (isPointed ? pointedRowsOf(ctx.db, machineId, containerId, sessionId, isShown, nowMs) : state === "active" && live !== null ? readLiveSessions(ctx.db, machineId, [...live].filter(isShown), machine.sessions_listed === true) : readSessions(ctx.db, machineId, isShown))).filter((row) => isListedConversation(row) && !isExpired(row.expire_at, nowMs));
      const bodies = rows.filter((row) => row.agent_id === undefined);
      const statuses = await readStatuses(ctx.db, machineId, state === "active" && !isPointed ? withShownStatus(bodies) : bodies, nowMs);
      for (const row of rows) items.push(sessionView(machine, row, statuses));
    }
    // 変化の印を使うフロントでは、数秒ごとに読む change_marks.get が書く
    if (isSelf(ctx.principal) && (await deps.flags?.isOn("change_marks", owner)) !== true) await touchReadMark(deps, ctx.db, owner, nowMs);
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };
}

// 1 つの会話の本体と、その下のサブエージェントの会話。本体の行は、期限を過ぎていれば除く。サブエージェントの会話を切った残りの数は、先頭の行に付ける
async function pointedRowsOf(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, isShown: (containerId: string) => boolean, nowMs: number): Promise<readonly ViewedSessionRow[]> {
  if (!isShown(containerId)) return [];
  const [main, subagents] = await Promise.all([readSession(db, machineId, containerId, sessionId, null), readSubagentSessions(db, machineId, containerId, sessionId, nowMs)]);
  const body = main === null || isExpired(main.expire_at, nowMs) ? [] : [{ ...main, ...(await commandsFor(db, main, nowMs)) }];
  const [first, ...others]: readonly ViewedSessionRow[] = [...body, ...subagents.rows];
  if (first === undefined) return [];
  return [subagents.remaining === 0 ? first : { ...first, subagents_remaining: subagents.remaining }, ...others];
}

async function commandsFor(db: Db, session: Conversation, nowMs: number): Promise<Pick<ViewedSessionRow, "commands" | "skills_remaining">> {
  const read = await readCommands(db, session, nowMs);
  return { commands: read?.commands, skills_remaining: read?.skills_remaining };
}

const CURSOR_PATTERN = /^\d{1,16}$/;
const SEQ_MAX = 10 ** CHUNK_SEQ_DIGITS - 1;

// チャンクの 1 件の応答の形。本文は base64、欠落範囲のマーカーは null
function messageView(row: ChunkRow): Record<string, unknown> {
  return {
    seq: row.seq,
    file_id: row.file_id,
    offset: row.offset,
    length: row.length,
    read_at: row.read_at,
    gap: row.gap,
    gap_reason: row.gap_reason ?? null,
    body: row.body === undefined ? null : Buffer.from(row.body).toString("base64"),
  };
}

// 読める持ち主のマシンの手元の会話のチャンクを、direction の向きに 50 チャンクか本文の合計 4 MB の早い方まで返す。
// newer はカーソルの次から昇順に、older はカーソルの前から降順に問い合わせて、どちらも連番の古い順に並べて返す。
// next_cursor は、件数の上限に達したときか本文の合計で切ったときだけ、newer なら最も新しい連番、older なら最も古い連番を入れる
export function localMessagesListHandler(deps: LocalDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const owner = readerOf(ctx.principal);
    if (owner === null) return { result: NOT_FOUND, writes: [] };
    const body = record(item);
    const machineId = parseId("mch", String(body["machine_id"]));
    const machine = machineId === null ? null : await readMachine(ctx.db, owner, machineId);
    if (machine === null || machineId === null || machine.state === "deleted") return { result: NOT_FOUND, writes: [] };
    const containerId = String(body["container_id"]);
    const sessionId = String(body["session_id"]);
    if ((await hiddenContainers(ctx)).has(containerId)) return { result: NOT_FOUND, writes: [] };
    const agentId = textOf(body["agent_id"]);
    const session = await readSession(ctx.db, machineId, containerId, sessionId, agentId);
    if (session === null) return { result: NOT_FOUND, writes: [] };
    const cursorText = textOf(body["cursor"]);
    if (cursorText !== null && !CURSOR_PATTERN.test(cursorText)) return { result: ITEM_INVALID, writes: [] };
    const direction = body["direction"] === "older" ? "older" : "newer";
    const limit = Math.min(typeof body["limit"] === "number" ? body["limit"] : LOCAL_MESSAGES_PAGE_MAX, LOCAL_MESSAGES_PAGE_MAX);
    const nowMs = ctx.clock.epochMs();
    const page = await readChunks(ctx, budgetOf(ctx), machineId, `${sessionSortOf(containerId, sessionId, agentId)}#CHUNK#`, direction, cursorText === null ? null : Number(cursorText), limit, nowMs);
    if (isSelf(ctx.principal)) await touchReadMark(deps, ctx.db, owner, nowMs);
    return { result: { ok: true, items: page.views, next_cursor: page.more ? nextCursorOf(page, direction) : null }, writes: [] };
  };
}

type ChunkPage = {
  readonly views: Record<string, unknown>[];
  readonly bytes: number;
  readonly more: boolean;
  // 返した行の端の連番（newer なら最も新しい、older なら最も古い）。返した行が無ければ null
  readonly edgeSeq: number | null;
  // 応答の上限に収まらず切った行の連番。切っていなければ null
  readonly cutSeq: number | null;
};

// 続きを読むカーソル。返した行があればその端の連番、上限が前の要素で尽きて 1 行も返せなかったときは、切った行の 1 つ手前（newer は -1、older は +1）。
// 連番は受けた時刻のミリ秒の値なので、手前の値が 0 未満や桁あふれになることは実際には無く、そのときは null
function nextCursorOf(page: ChunkPage, direction: "newer" | "older"): string | null {
  if (page.edgeSeq !== null) return String(page.edgeSeq);
  if (page.cutSeq === null) return null;
  const before = direction === "newer" ? page.cutSeq - 1 : page.cutSeq + 1;
  const text = String(before);
  return before >= 0 && CURSOR_PATTERN.test(text) ? text : null;
}

// チャンクの行を、連番の古い順に limit 件か応答の上限まで読む。上限は要求の全体で共有する budget の残りで、読んだ分を budget に足す。
// more は、件数の上限に達したか、次のチャンクが上限に収まらず切ったか
async function readChunks(ctx: HandlerContext, budget: ResponseBudget, machineId: Id<"mch">, prefix: string, direction: "newer" | "older", cursor: number | null, limit: number, nowMs: number): Promise<ChunkPage> {
  const first = `${prefix}${"0".repeat(CHUNK_SEQ_DIGITS)}`;
  const last = `${prefix}${"9".repeat(CHUNK_SEQ_DIGITS)}`;
  let low = first;
  let high = last;
  if (cursor !== null) {
    // カーソルの先に連番が残らないときは空
    if (direction === "newer" ? cursor >= SEQ_MAX : cursor <= 0) return { views: [], bytes: 0, more: false, edgeSeq: null, cutSeq: null };
    if (direction === "newer") low = `${prefix}${chunkSeqKey(cursor + 1)}`;
    else high = `${prefix}${chunkSeqKey(cursor - 1)}`;
  }
  const rows: { seq: number; view: Record<string, unknown> }[] = [];
  let bytes = 0;
  let cutSeq: number | null = null;
  let startKey: StoredRow | null = null;
  scan: while (rows.length < limit) {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await ctx.db.query(
      "local",
      { partition: { column: "pk", value: `MACHINE#${machineId}` }, sort: { column: "sk", op: "between", low, high } },
      { limit: limit - rows.length, descending: direction === "older", consistent: true, startKey },
    );
    for (const raw of page.items) {
      const read = readRow(chunkCodec, raw);
      // 読めない行と、TTL を過ぎてまだ消えていない行は出さない
      if (!read.ok || isExpired(read.row.expire_at, nowMs)) continue;
      const size = read.row.body?.length ?? 0;
      const view = messageView(read.row);
      // 応答の配列の 1 件の大きさ（区切りの「,」を含む）
      const encoded = Buffer.byteLength(JSON.stringify(view)) + 1;
      if (budget.bodyBytes + size > RESPONSE_BODY_LIMIT || budget.encodedBytes + encoded > RESPONSE_ENCODED_LIMIT) {
        cutSeq = read.row.seq;
        break scan;
      }
      rows.push({ seq: read.row.seq, view });
      bytes += size;
      budget.bodyBytes += size;
      budget.encodedBytes += encoded;
    }
    if (page.lastKey === null) break;
    startKey = page.lastKey;
  }
  const edge = rows.at(-1);
  if (direction === "older") rows.reverse();
  return { views: rows.map((r) => r.view), bytes, more: cutSeq !== null || rows.length >= limit, edgeSeq: edge === undefined ? null : edge.seq, cutSeq };
}

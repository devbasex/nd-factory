import type { HeartbeatQueue, QueueOrderResult, QueueOrderWanted } from "@nd-factory/contracts/machine-endpoint";
import { failureTitle, isEscalated, queueFailures, queueStops, strayStops } from "@nd-factory/contracts/queue-failures";
import { orderableItems, sameMembers, sameOrder } from "@nd-factory/contracts/queue-order";
import type { Triager } from "@nd-factory/contracts/triage";
import { type Disconnection, disconnectionsOf } from "@nd-factory/contracts/triage-window";
import { sameValue } from "@nd-factory/contracts/row-codec";
import { DISMISSED_RUNS_MAX, FAILURE_TEXT_MAX, type LocalInputRow, type MachineRow, QUEUE_REASON_MAX, type QueueRunTarget, sessionContainerCodec, sessionContainerKey, type SessionContainerRow, sessionQueueCodec, sessionQueueKey, type SessionQueue, type SessionQueueRow } from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import { putIfAbsent, rowToCreate, type TransactItem, writeAtomically, writeOne } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newIdempotencyKey } from "@nd-factory/core/ids";
import { redact } from "@nd-factory/core/redact";
import { stateOf } from "../../machines/limits.ts";
import { recordFirstTask } from "../../first-guides/index.ts";
import { load } from "../../projects/rows.ts";
import type { LocalDeps } from "../deps.ts";
import { readContainers } from "../consultations.ts";
import { ownSession, readInputs, sharedOwnMachine } from "../inputs.ts";
import { type AskAudit, askedFailures, type AutoAsks, autoAskWrites, failureOfDigest, triagerOf } from "../queue-asks.ts";
import { ANY, type ListedSessionRow, readContainerSessions, readSessions } from "../rows.ts";
import { markQueueViewed } from "../queue-views.ts";
import { EMPTY_LIST } from "../visibility.ts";
import { type Change, changeHandler } from "./changes.ts";
import { NOT_FOUND, type Patch, STATE_MISMATCH, accepted, patched, refuse } from "./rows.ts";
import { developmentRefused } from "./starts.ts";

// セッションのキューの読み出し・操作・ハートビート・順番待ちの並べ替え

// セッションのキューを残す長さ（秒）。セッションを削除すると、待たずに消す
const QUEUE_RETENTION_SECONDS = 30 * 86_400;

// セッション 1 つの、最後に届いたキュー。まだ届いていないか期限を過ぎていれば null
export async function readQueue(db: Db, machineId: string, sessionId: string, nowMs: number, consistent = true): Promise<SessionQueueRow | null> {
  const row = (await load<SessionQueueRow>(db, sessionQueueCodec, sessionQueueKey({ machine_id: machineId, session_id: sessionId }), "local", consistent))?.row ?? null;
  return row === null || row.expire_at * 1000 <= nowMs ? null : row;
}

// 自分のマシンの 1 つのセッションのキュー。ほかのセッションの行は読まない。まだ届いていないか期限を過ぎていれば空
// run は、フロントが詳細を開いている実行。人が読んだときだけ残し、nd ランタイムにその 1 件の工程ごとの経過を読むよう頼む（#1371）
const queuesListHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const item = raw as { readonly machine_id: string; readonly session_id: string; readonly run?: QueueRunTarget };
  // フロントは、すべてのセッションの分を 1 回の要求で読む
  const own = await ownSession(ctx, item, sharedOwnMachine);
  if (own === null) return EMPTY_LIST;
  const { machine, sessionId } = own;
  const nowMs = ctx.clock.epochMs();
  if (isSelf(ctx.principal) && item.run !== undefined) await markQueueViewed(ctx.db, machine.machine_id, sessionId, item.run, nowMs, deps.log);
  const row = await readQueue(ctx.db, machine.machine_id, sessionId, nowMs);
  if (row === null) return EMPTY_LIST;
  const triage = await failureTriageOf(ctx.db, machine, row, nowMs);
  return { result: { ok: true, items: [{ machine_id: row.machine_id, session_id: row.session_id, queue: row.queue, received_at: row.received_at, ...triage }], next_cursor: null }, writes: [] };
};

// キューの失敗の捌き（#1507）。会話へ頼んだ失敗・今捌ける会話の役・捌く者が人へ回した失敗・PC の接続が切れていた間。失敗が無ければ、会話と会話への文を読まない
async function failureTriageOf(db: Db, machine: MachineRow, { session_id, queue }: SessionQueueRow, nowMs: number) {
  const stops = queueStops(queue, nowMs);
  if (stops.length === 0) return { asked: [] };
  const machineId = machine.machine_id as Id<"mch">;
  const [container, sessions, inputs] = await Promise.all([load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id }), "local"), readContainerSessions(db, machineId, [session_id]), readInputs(db, machineId, nowMs, false)]);
  const escalated = (container?.row.escalated_failures ?? []).filter((e) => stops.some((s) => s.repo === e.repo && s.name === e.name && s.reason === e.reason && isEscalated(s.since, e.at)));
  return { asked: askedFailures(session_id, stops, inputs, sessions), triager: container === null ? null : triagerOf(container.row, sessions, nowMs), escalated, disconnections: [...disconnectionsOf(machine, nowMs)] };
}

/**
 * 捌く者がキューの失敗を人へ回した（#1507）。理由と人がすることを、セッションのコンテナの行に残す。同じ失敗への前の印は置き換える。
 * 要約値が指す失敗が今のキューに無ければ null。by は返した者（頼んだ会話の役。分からなければ今捌ける役）
 */
export async function escalateFailure(
  db: Db,
  machineId: Id<"mch">,
  { container_id, digest, reason, todo }: { readonly container_id: string; readonly digest: string; readonly reason: string; readonly todo: string },
  nowMs: number,
  audit: (by: Triager) => TransactItem,
): Promise<{ readonly written: boolean; readonly by: Triager; readonly title: string; readonly repository: string } | null> {
  const container = (await load(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: container_id }), "local"))?.row ?? null;
  const queue = container === null ? null : await readQueue(db, machineId, container_id, nowMs);
  const fact = queue === null ? null : failureOfDigest(queue.queue, digest, nowMs);
  if (container === null || fact === null) return null;
  const [sessions, inputs] = await Promise.all([readSessions(db, machineId), readInputs(db, machineId, nowMs)]);
  const by = askedFailures(container_id, [fact], inputs, sessions)[0]?.asks.at(-1)?.by ?? triagerOf(container, sessions, nowMs) ?? "organizer";
  const at = new Date(nowMs).toISOString();
  const rest = (container.escalated_failures ?? []).filter((e) => e.repo !== fact.repo || e.name !== fact.name);
  // 会話の AI が書いた文なので、伏せ字を通す
  const clean = (text: string): string => [...(redact(text) as string)].slice(0, FAILURE_TEXT_MAX).join("");
  const escalated = { repo: fact.repo, name: fact.name, reason: fact.reason, why: clean(reason), todo: clean(todo), at, kind: "escalated" as const };
  const { ok } = await writeAtomically(db, [patched(container, { escalated_failures: [...rest, escalated].slice(-DISMISSED_RUNS_MAX) }, at), audit(by)]);
  return { written: ok, by, title: failureTitle(fact), repository: container.repository };
}

// 実行の無いキューの項目（リリースの失敗など）を、対処済みにして「承認待ち・問い合わせ」から外す。フロントが見せた理由と今の理由が違えば、
// 新しい失敗を見ていないので断る。同じ項目の前の印は、新しい理由のものに置き換える。
// 同じリポジトリ・名前の項目は 2 つ並びうる（NDF は、失敗したリリースと、同じ種別を出すかの質問を同じ名前で返す）ので、理由まで同じものを指す
const dismissItem: Change = async (row, ctx, _machine, { repo, name, reason = null }) => {
  const queue = await readQueue(ctx.db, row.machine_id, row.session_id, ctx.clock.epochMs());
  const shown = queue?.queue.items.find((item) => item.repo === repo && item.name === name && item.reason === reason) ?? null;
  if (shown === null) return STATE_MISMATCH;
  const before = row.dismissed_items ?? [];
  if (before.some((d) => d.repo === shown.repo && d.name === shown.name && d.reason === reason)) return accepted(row);
  const rest = before.filter((d) => d.repo !== shown.repo || d.name !== shown.name);
  return accepted(row, [patched(row, { dismissed_items: [...rest, { repo: shown.repo, name: shown.name, reason }].slice(-DISMISSED_RUNS_MAX) }, ctx.clock.iso())]);
};

// 順番待ちの並び順を変える指示を残す（#1580。session-queues.md の「順番待ちの並び順」）。セッションのコンテナの指示（instruction）は使わず、
// 行の queue_order に最新の 1 つを持ち、ハートビートの応答で nd ランタイムへ渡す。停止・再開などの指示と並んでも、どちらも止めない。
// フロントが見せた順番待ちの項目と、最後に届いたキューのそのリポジトリの順番待ちの項目がそろわなければ、見せた後に変わったので断る
const orderQueue: Change = async (row, ctx, machine, { repo, names }) => {
  if (repo === undefined || names === undefined) return NOT_FOUND;
  const refused = developmentRefused(row, machine);
  if (refused !== null) return refused;
  if (row.state !== "running") return STATE_MISMATCH;
  if (stateOf(machine, ctx.clock.epochMs()) !== "online" || machine.paused === true) return refuse(409, "containers_unavailable");
  const queue = await readQueue(ctx.db, row.machine_id, row.session_id, ctx.clock.epochMs());
  const items = queue === null ? [] : orderableItems(queue.queue, repo);
  const github = items.find((item) => item.github !== undefined)?.github;
  if (queue?.queue.order !== true || github === undefined) return refuse(409, "order_unavailable");
  if (!sameMembers(items.map((item) => item.name), names)) return STATE_MISMATCH;
  const last = row.queue_order;
  const done = (orderId: string, writes: readonly TransactItem[] = []): HandlerOutput => ({ result: { ok: true, item: { session_id: row.session_id, order_id: orderId } }, writes });
  // 同じ指示の 2 回目
  if (last?.state === "pending" && last.repo === repo && sameOrder(last.names, names)) return done(last.order_id);
  const now = ctx.clock.iso();
  const order = { order_id: newIdempotencyKey(ctx.clock), repo, github, names: [...names], state: "pending" as const, problem: null, at: now };
  return done(order.order_id, [patched(row, { queue_order: order }, now)]);
};

/**
 * キューの項目に、今の結果と理由で初めて届いた時刻（since）を付ける。NDF は項目の時刻を返さないので、前に届いたキューに同じ項目
 * （リポジトリ・名前・結果・理由が同じ）があればその時刻を引き継ぎ、無ければ届いた時刻にする。フロントは、古い失敗かを見分けるのに使う。
 * 計画に載っていない止まった実行にも、同じ止まり（最終更新まで同じ）の時刻を引き継いで付ける。失敗を捌く期限を、ここから数える（#1507）
 */
function stampSince(queue: SessionQueue, before: SessionQueue | null, receivedAt: string): SessionQueue {
  const items = queue.items.map(({ since: _sent, ...item }) => {
    const same = before?.items.find((b) => b.repo === item.repo && b.name === item.name && b.result === item.result && b.reason === item.reason);
    return { ...item, since: same?.since ?? receivedAt };
  });
  const stray = new Set(strayStops(queue));
  const strayBefore = before === null ? [] : strayStops(before);
  const runs = queue.runs.map((run) => {
    const { since: _sent, ...rest } = run;
    if (!stray.has(run)) return rest;
    const same = strayBefore.find((b) => b.repo === run.repo && b.issue === run.issue && b.result === run.result && b.updated_at === run.updated_at);
    return { ...rest, since: same?.since ?? receivedAt };
  });
  return { ...queue, items, runs };
}

/**
 * 題の無い項目と実行に、前に届いたキューの同じ Issue の題を引き継ぐ。nd ランタイムが題を読めない間も、番号だけの行にしない（#2277）。
 * 管理先の種類が違う値の題は、番号が同じでも別の Issue のものなので引き継がない（#2357）
 */
function keepTitles(queue: SessionQueue, before: SessionQueue | null): SessionQueue {
  if (before === null) return queue;
  const keyOf = ({ repo, tracker }: Pick<SessionQueue["items"][number], "repo" | "tracker">, name: string): string => `${tracker?.kind ?? "github"}:${repo}/${name}`;
  const known = new Map([...before.runs.map((run) => [keyOf(run, `#${run.issue}`), run.title ?? null] as const), ...before.items.map((item) => [keyOf(item, item.name), item.title] as const)].filter(([, title]) => title !== null));
  const runs = queue.runs.map((run) => {
    const title = run.title ?? known.get(keyOf(run, `#${run.issue}`));
    return title == null ? run : { ...run, title };
  });
  return { ...queue, items: queue.items.map((item) => ({ ...item, title: item.title ?? known.get(keyOf(item, item.name)) ?? null })), runs };
}

/** キューの失敗を会話へ自動で頼むのに要るもの（#1084）。clock は会話への文の ID と時刻、audit は頼んだことを残す操作の記録の行、disconnections はこの PC の接続が切れていた間 */
export type QueueAsk = { readonly clock: Clock; readonly audit: AskAudit; readonly disconnections: readonly Disconnection[] };

/** キューと、そのセッションのコンテナの行 */
type Triaged = { readonly container: SessionContainerRow; readonly queue: SessionQueue | null };

// 送られたセッションのキューで、行を丸ごと上書きする。このマシンに行の無いセッション（削除したものと、知らないもの）のキューは捨てる
async function writeSentQueues(db: Db, machineId: Id<"mch">, queues: readonly HeartbeatQueue[], containers: readonly SessionContainerRow[], nowMs: number): Promise<Triaged[]> {
  const received_at = new Date(nowMs).toISOString();
  const written: Triaged[] = [];
  for (const { session_id, queue: sent } of queues) {
    const container = containers.find((row) => row.session_id === session_id);
    if (container === undefined) continue;
    // 項目も、止まった実行も、題の無い実行も無ければ、前のキューを読まない
    const isPlain = sent.items.length === 0 && strayStops(sent).length === 0 && sent.runs.every((run) => run.title != null);
    const before = isPlain ? null : ((await readQueue(db, machineId, session_id, nowMs))?.queue ?? null);
    const queue = keepTitles(stampSince(sent, before, received_at), before);
    const item = rowToCreate(sessionQueueCodec, { version: 1, machine_id: machineId, session_id, queue, received_at, expire_at: Math.floor(nowMs / 1000) + QUEUE_RETENTION_SECONDS });
    const isSame = before !== null && sameValue(before, queue);
    await writeOne(db, { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY, ...(isSame ? { marks: [] } : {}) });
    written.push({ container, queue });
  }
  return written;
}

// 送られなかった動いているセッションのうち、段の期限（failure_due）を過ぎたもののキューを読む（#1656）
async function readOverdueQueues(db: Db, machineId: Id<"mch">, containers: readonly SessionContainerRow[], sent: ReadonlySet<string>, nowMs: number): Promise<Triaged[]> {
  const read: Triaged[] = [];
  for (const container of containers) {
    const { session_id, state, failure_due } = container;
    if (sent.has(session_id) || state !== "running" || failure_due == null || Date.parse(failure_due) > nowMs) continue;
    read.push({ container, queue: (await readQueue(db, machineId, session_id, nowMs))?.queue ?? null });
  }
  return read;
}

// キューの失敗の段を決めて、今頼む段のものをそのセッションの会話へ頼む（queue-asks.ts）
async function askFailures(db: Db, machineId: Id<"mch">, triaged: readonly Triaged[], nowMs: number, ask: QueueAsk): Promise<void> {
  // 会話と会話への文の行は、失敗があるときに 1 回だけ、見るセッションの分を読む
  const ids = triaged.map(({ container }) => container.session_id);
  let read: { sessions: readonly ListedSessionRow[]; inputs: readonly LocalInputRow[] } | null = null;
  for (const { container, queue } of triaged) {
    const failing = queue !== null && queueFailures(queue, nowMs).length > 0;
    if (failing) read ??= { sessions: await readContainerSessions(db, machineId, ids), inputs: await readInputs(db, machineId, nowMs) };
    const asks = failing && read !== null ? autoAskWrites({ machineId, container, queue, ...read, ...ask }) : { writes: [], marks: [], due: null };
    const writes = [...asks.writes, ...triageMarks(container, asks, new Date(nowMs).toISOString())];
    // 書けなければ、次のハートビートで同じ失敗をまた頼む
    if (writes.length > 0) await writeAtomically(db, writes);
  }
}

// 送られたセッションのキューを書く。ask があれば、キューの失敗を会話へ頼む。頼めなくてもキューは書く。
// キューは変わったときだけ届くので、送られなかった動いているセッションも、段の期限を過ぎていれば次の段へ頼む（#1656）
export async function queuesHeartbeat(db: Db, machineId: Id<"mch">, queues: readonly HeartbeatQueue[], nowMs: number, ask?: QueueAsk): Promise<void> {
  if (queues.length === 0 && ask === undefined) return;
  const containers = await readContainers(db, machineId);
  const written = await writeSentQueues(db, machineId, queues, containers, nowMs);
  if (ask !== undefined) {
    const overdue = await readOverdueQueues(db, machineId, containers, new Set(queues.map((queue) => queue.session_id)), nowMs);
    await askFailures(db, machineId, [...written, ...overdue], nowMs, ask);
  }
  // 最後に残す。書けなくても、キューと失敗の知らせを止めない
  await recordFirstTask(db, written);
}

// 段を尽くした失敗の印と、次に段の期限を見る時刻を、セッションのコンテナの行に書く。変わらなければ書かない
function triageMarks(container: SessionContainerRow, { marks, due }: Pick<AutoAsks, "marks" | "due">, now: string): TransactItem[] {
  const escalated = marks.length === 0 ? null : [...(container.escalated_failures ?? []).filter((e) => !marks.some((m) => m.repo === e.repo && m.name === e.name)), ...marks].slice(-DISMISSED_RUNS_MAX);
  const patch: Patch = { ...(escalated === null ? {} : { escalated_failures: escalated }), ...(due === (container.failure_due ?? null) ? {} : { failure_due: due }) };
  return Object.keys(patch).length === 0 ? [] : [patched(container, patch, now)];
}

// まだ結果を受けていない順番待ちの並び順の指示。動いているセッションの分だけを、セッションの ID の順に返す（#1580）
export async function queueOrdersWanted(db: Db, machineId: string): Promise<QueueOrderWanted[]> {
  const rows = await readContainers(db, machineId);
  return rows.flatMap(({ session_id, state, queue_order: order }) => (state !== "running" || order?.state !== "pending" ? [] : [{ session_id: session_id as Id<"ses">, order_id: order.order_id, repo: order.repo, github: order.github, names: order.names }]));
}

/** nd ランタイムが打った指示を NDF が受けなかった理由。行ごとに伏せてから切る。受けたなら null */
export const problemText = ({ state, text }: Pick<QueueOrderResult, "state" | "text">): string | null =>
  state === "failed" ? [...(text ?? "").split("\n").map((line) => redact(line) as string).join("\n")].slice(0, QUEUE_REASON_MAX).join("") : null;

// nd ランタイムが打った並び順の指示の結果を書く。今の指示と違う ID（後から別の順を指示した）の結果は捨てる。理由の文は行ごとに伏せてから書く
export async function queueOrderResults(db: Db, machineId: string, results: readonly QueueOrderResult[], nowMs: number): Promise<void> {
  if (results.length === 0) return;
  const rows = await readContainers(db, machineId);
  const now = new Date(nowMs).toISOString();
  for (const result of results) {
    const row = rows.find((r) => r.session_id === result.session_id);
    const order = row?.queue_order;
    if (row === undefined || order?.order_id !== result.order_id || order.state !== "pending") continue;
    // 書けなければ、nd ランタイムが次のハートビートで同じ結果を送り直す
    await writeOne(db, patched(row, { queue_order: { ...order, state: result.state, problem: problemText(result), at: now } }, now));
  }
}

export const queueHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_queues.list": queuesListHandler(deps),
  "session_queue_items.dismiss": changeHandler(dismissItem),
  "session_queue_order.update": changeHandler(orderQueue),
});

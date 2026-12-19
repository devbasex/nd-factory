import { isAnswerable } from "@nd-factory/contracts/answerable";
import { isGaveUpStop, isRefereeHeld } from "@nd-factory/contracts/queue-failures";
import { askIdOf, ndfListsQueuedRuns } from "@nd-factory/contracts/ndf-run";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { isAboutIssue, sameRepository } from "./session-place.ts";

// セッションのキューと実行を、進捗のパネルの組と帯の件数に分ける（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）。
// NDF の状態の語は nd ランタイムが訳さずに送るので、ここで知っている語だけを言い換え、知らない語は NDF の文をそのまま出す。
// 題・並び順・待つ理由・上限を持たない前の NDF の値でも、読めた範囲で組む

export type QueueRow = ListRow<"session_queues.list">;
export type SessionQueue = QueueRow["queue"];
/** @internal テストが行を作るのに使う */
export type QueueItem = SessionQueue["items"][number];
/** @internal テストが行を作るのに使う */
export type QueueRun = SessionQueue["runs"][number];

/** パネルの組。並びはパネルに出す順で、人が動くと変わるものを先にする */
export const GROUPS = ["approval", "failed", "running", "human_work", "paused", "waiting", "blocked", "other", "done"] as const;
export type QueueGroup = (typeof GROUPS)[number];

/**
 * パネルのカード（#1103・#1165）。yours は人が今答えれば進むもの（承認待ちと、人が手を打てる止まり）、moving は実行中だけ、waiting は順番を待つもの（待機中）、
 * later はほかのすべて。前工程待ちは、スロットが空いても始まらないので later に置く。
 * 人が手を打てるかは「承認待ち・問い合わせ」と同じ isAnswerable だけで決め、カードごとの例外を足さない
 */
export type QueueCard = "yours" | "moving" | "waiting" | "later";

/** 状態の出し方。知っている語は文言の鍵、知らない語は NDF の語をそのまま */
export type StateLabel = { key: MessageKey } | { text: string };
/** 待つ理由の出し方。issues は blocked by の相手で、同じリポジトリなら番号だけ */
export type WaitLabel = { key: MessageKey; issues: string } | { text: string };

export type QueueEntry = {
  /** 行の鍵と、実行の詳細を開く値。Issue でない行（リリースの判断・認証）は issue が null */
  key: string;
  repo: string;
  /** リポジトリの GitHub の owner/name（nd ランタイムが origin から読んだもの）。前の nd ランタイムの行には無く null。画面は githubOfEntry で引く */
  github: string | null;
  issue: number | null;
  name: string;
  /** リリースの判断を問う行か。name は出すバージョンの種類（patch など）だけなので、画面では何の行かを添える */
  release: boolean;
  title: string | null;
  group: QueueGroup;
  state: StateLabel;
  reason: string | null;
  position: number | null;
  waits: WaitLabel[];
  run: QueueRun | null;
  /** 失敗でなく、途中で中断した実行か。stop はセッションの停止、lost は進めていたプロセスが消えた（理由は分からない） */
  interrupted: "stop" | "lost" | null;
  /** キューの項目が今の結果と理由で初めて届いた時刻（API が付ける）。キューに無い実行と、付ける前に届いた項目は null */
  since: string | null;
  /** キューの項目から作った行か。キューに無い実行は偽 */
  planned: boolean;
  /** キューの項目が待つ理由の種類（blocked_by など）。キューに無い実行は空 */
  waitKinds: readonly string[];
  /** 失敗か中断で止まり、人が手を打てる（流し直す・会話に頼む・対処済みにする）か。queueView が isAnswerable で決める */
  actionable: boolean;
  /** レフェリーが捌いている止まりか（#1330）。人が手を打てるものにせず、進捗のパネルで読めるようにだけする */
  refereeHeld: boolean;
};

export type QueueView = {
  groups: Record<QueueGroup, QueueEntry[]>;
  /** 同時実行の数（実行中だけを数える）と上限。上限を持たない前の NDF では null */
  slots: { running: number; limit: number | null; over: boolean };
  /** 計画が中断しているか（中断を求めて止まるのを待っている間も含む） */
  paused: boolean;
};

/** キューの `ndf supervisor --status` の語。組と、状態の文言 */
const ITEM_RESULTS: Readonly<Record<string, { group: QueueGroup; key: MessageKey }>> = {
  running: { group: "running", key: "local.queue.result.running" },
  queued: { group: "waiting", key: "local.queue.result.queued" },
  blocked: { group: "blocked", key: "local.queue.result.blocked" },
  locked: { group: "waiting", key: "local.queue.result.locked" },
  answered: { group: "waiting", key: "local.queue.result.answered" },
  asking: { group: "approval", key: "local.queue.result.asking" },
  // 承認をまだ問わない（PR がマージ先と衝突しているなど）。揃えば asking になるので、今は人が答えられず、承認待ちに入れない（#1182）
  approval_held: { group: "other", key: "local.queue.result.approval_held" },
  human_work: { group: "human_work", key: "local.queue.result.human_work" },
  // スロットが空いても始まらず、先に終わるべき Issue を待つのでもないので、待機中にも前工程待ちにも入れない
  waiting_on: { group: "other", key: "local.queue.result.waiting_on" },
  stuck: { group: "failed", key: "local.queue.result.stuck" },
  repeated: { group: "failed", key: "local.queue.result.repeated" },
  auth_stopped: { group: "failed", key: "local.queue.result.auth_stopped" },
  verifying: { group: "done", key: "local.queue.result.verifying" },
  done: { group: "done", key: "local.queue.result.done" },
};

/** レフェリーが同じ止まりを 2 回捌いても直らず、オーガナイザーへ上げた項目（`escalated`。#1330）。決められなかった `decide:` の行は NDF の語のまま出す */
const GAVE_UP: { group: QueueGroup; key: MessageKey } = { group: "failed", key: "local.queue.result.escalated" };

/** 実行の `ndf run --status` の語。キューに無い実行（会話から流したものと、終わったもの）に使う */
const RUN_RESULTS: Readonly<Record<string, { group: QueueGroup; key: MessageKey }>> = {
  running: { group: "running", key: "local.queue.result.running" },
  queued: { group: "waiting", key: "local.queue.result.queued" },
  waiting: { group: "approval", key: "local.queue.result.asking" },
  stopped: { group: "failed", key: "local.queue.result.stuck" },
  lost: { group: "paused", key: "local.queue.result.lost" },
  stopped_by_user: { group: "paused", key: "local.queue.result.paused" },
  done: { group: "done", key: "local.queue.result.done" },
  partial: { group: "done", key: "local.queue.result.verifying" },
  skipped_closed: { group: "done", key: "local.queue.result.skipped_closed" },
};

/** 実行が承認を待っていても、答えられる承認の依頼が無いとき（計画が承認を問うのを止めているなど）の出し方（#1182） */
const HELD_RUN: { group: QueueGroup; key: MessageKey } = { group: "other", key: "local.queue.result.approval_held" };

/** 待つ理由（`waits[].kind`） */
const WAIT_KEYS: Readonly<Record<string, MessageKey>> = {
  slot: "local.queue.wait.slot",
  blocked_by: "local.queue.wait.blocked_by",
  account_limit: "local.queue.wait.account_limit",
  auth: "local.queue.wait.auth",
  paused: "local.queue.wait.paused",
  other_machine: "local.queue.wait.other_machine",
};

const PAUSED_STATES = new Set(["paused", "pausing"]);

const issueOf = (name: string): number | null => (/^#\d+$/.test(name) ? Number(name.slice(1)) : null);

function waitOf(wait: NonNullable<QueueItem["waits"]>[number], repo: string): WaitLabel {
  const key = WAIT_KEYS[wait.kind];
  if (key === undefined) return { text: wait.kind };
  return { key, issues: wait.issues.map((i) => `${sameRepository(i.repo, repo) ? "" : i.repo}#${i.number}`).join("・") };
}

function itemEntry(item: QueueItem, run: QueueRun | null, paused: boolean): QueueEntry {
  // 止まった Issue の続きを流すと、キューの行より先に実行の方が、待機中か実行中になる
  const resumed = ITEM_RESULTS[item.result]?.group === "failed" && (run?.result === "running" || run?.result === "queued");
  const known = resumed ? ITEM_RESULTS[run.result] : isGaveUpStop(item) ? GAVE_UP : ITEM_RESULTS[item.result];
  // リリースの判断を問う行は、承認待ちと同じ組で、文言を分ける
  const state: StateLabel = known === undefined ? { text: item.result } : item.kind === "release" && item.result === "asking" ? { key: "local.queue.result.release" } : { key: known.key };
  const running = known?.group === "running";
  return {
    key: `${item.repo}/${item.name}`,
    repo: item.repo,
    github: item.github ?? run?.github ?? null,
    issue: item.kind === "issue" ? issueOf(item.name) : null,
    name: item.name,
    release: item.kind === "release",
    title: item.title ?? run?.title ?? null,
    // 中断している計画の実行中は、中断として出す（同時実行に数えない）
    group: known === undefined ? "other" : running && paused ? "paused" : known.group,
    state: running && paused ? { key: "local.queue.result.paused" } : state,
    reason: resumed ? run.reason : item.reason,
    position: item.position ?? run?.position ?? null,
    waits: (item.waits ?? []).map((wait) => waitOf(wait, item.repo)),
    run,
    interrupted: null,
    since: item.since ?? null,
    planned: true,
    waitKinds: (item.waits ?? []).map((wait) => wait.kind),
    actionable: false,
    refereeHeld: isRefereeHeld(item),
  };
}

/**
 * キューに無い実行の行。approvals はこの会話で待っている承認の依頼で、渡すと、実行の waiting は、同じ Issue の答えられる依頼があるときだけ
 * 承認待ちにする（#1182）。渡さなければ（null）依頼を照らさず、waiting を承認待ちにする
 */
function runEntry(run: QueueRun, approvals: readonly ApprovalRow[] | null): QueueEntry {
  const held = run.result === "waiting" && approvals !== null && !approvals.some((row) => row.answerable !== false && isSameApproval({ issue: run.issue, repo: run.repo }, row));
  const known = held ? HELD_RUN : RUN_RESULTS[run.result];
  return {
    key: `${run.repo}/#${run.issue}`,
    repo: run.repo,
    github: run.github ?? null,
    issue: run.issue,
    name: `#${run.issue}`,
    release: false,
    title: run.title ?? null,
    group: known?.group ?? "other",
    state: known === undefined ? { text: run.result } : { key: known.key },
    reason: run.continue_problem ?? run.reason,
    position: run.position ?? null,
    waits: [],
    run,
    interrupted: run.result === "lost" ? "lost" : run.interrupted === true ? "stop" : null,
    since: null,
    planned: false,
    waitKinds: [],
    actionable: false,
    refereeHeld: false,
  };
}

/** 動いているか、これから動く組。コンテナが止まれば、どれも進まない */
const MOVING_GROUPS: ReadonlySet<QueueGroup> = new Set(["running", "waiting", "blocked"]);

/**
 * 止まったコンテナの 1 件。止まる間に変わった値は届かないので、最後に動いていたか順番を待っていたと届いたものを、中断にする。順番を待つ理由と並び順は出さない。
 * キューの分は再開で続くので、人の対処を待つもの（interrupted）にしない
 */
function haltedEntry(entry: QueueEntry, planned: boolean): QueueEntry {
  if (!MOVING_GROUPS.has(entry.group)) return entry;
  const order = entry.group === "running" ? {} : { position: null, waits: [], reason: null };
  return { ...entry, ...order, group: "paused", state: { key: "local.queue.result.paused" }, interrupted: planned ? null : "stop" };
}

/** 失敗したか、途中で中断して人の対処を待つ行か */
const isStop = (entry: QueueEntry): boolean => entry.group === "failed" || (entry.group === "paused" && entry.interrupted !== null);

/** API が会話へ自動で対処を頼んだ失敗（#1084）。項目と理由で指し、理由が変われば別の失敗 */
export type AskedFailure = NonNullable<QueueRow["asked"]>[number];

/**
 * 会話が受け持っている失敗か（#1084）。API が会話へ自動で対処を頼み、その会話のコンテナが動いていて、頼んだ後に実行がまた止まっていないもの。
 * 頼める会話が無かった失敗（API は頼まない）と、頼んだ後も同じ理由で止まった失敗は、人に出す。stoppedAt は実行の最終更新で、実行が無ければ null
 */
export const isHanded = (askedAt: string | null, stoppedAt: string | null, live: boolean): boolean => askedAt !== null && live && !(stoppedAt !== null && stoppedAt > askedAt);

/** 会話へ頼んだ時刻。中断は頼まないので null */
const askedAtOf = (entry: QueueEntry, asked: readonly AskedFailure[]): string | null =>
  entry.interrupted !== null ? null : (asked.find((a) => a.repo === entry.repo && a.name === entry.name && a.reason === entry.reason)?.at ?? null);

/**
 * 止まった行に、人が手を打てるかを付ける。手を打てない失敗（Issue が閉じた・他のマシンの受け持ち・待てば進む）は失敗の組から外し、
 * Issue が閉じたものは完了、ほかはそのほかの状態に置く（#1103）。会話かレフェリーが受け持つ失敗（handed）は、失敗の組に残したまま、手を打てないものにする
 */
function judgedEntry(entry: QueueEntry, asked: readonly AskedFailure[], live: boolean): QueueEntry {
  if (!isStop(entry)) return entry;
  const settled = entry.run?.settled === true;
  const handed = isHanded(askedAtOf(entry, asked), entry.run?.updated_at ?? null, live);
  if (handed) return { ...entry, actionable: false };
  const actionable = isAnswerable({ kind: "stopped", step: entry.run?.step ?? null, waits: entry.waitKinds, settled });
  // レフェリーが捌いている止まりは、失敗の組に残したまま、会話が受け持つものと同じく人が手を打てるものにしない（#1330）
  if (actionable) return { ...entry, actionable: !entry.refereeHeld };
  if (entry.group !== "failed") return { ...entry, actionable };
  return settled ? { ...entry, actionable, group: "done", state: { key: "local.queue.result.closed" } } : { ...entry, actionable, group: "other" };
}

/** 行のカード。承認待ちと人が手を打てる止まりは yours、実行中は moving、待機中は waiting、ほかは later */
export function cardOf(entry: Pick<QueueEntry, "group" | "actionable">): QueueCard {
  if (entry.group === "approval" || entry.actionable) return "yours";
  if (entry.group === "running") return "moving";
  return entry.group === "waiting" ? "waiting" : "later";
}

/**
 * キューを組に分ける。キューの行を先に、キューに無い実行を後に置き、待機中と前工程待ちは並び順に並べる。halted は、セッションのコンテナが
 * 止まっているか（session-list.ts の isHalted）、再開した後の値がまだ届いていないか（同じく isBeforeResume）。帯・パネル・「承認待ち・問い合わせ」の一覧は、どれもここで決めた組と状態を使う。
 * asked は API が会話へ頼んだ失敗で、渡すと、会話が受け持つ失敗を人が手を打てるものにしない（ベルと同じ isHanded。コンテナが動いている間だけ受け持つ）。
 * approvals はこの会話で待っている承認の依頼で、渡すと、キューに無い実行の waiting を、答えられる依頼があるときだけ承認待ちにする（runEntry）
 */
export function queueView(queue: SessionQueue, halted = false, asked: readonly AskedFailure[] = [], approvals: readonly ApprovalRow[] | null = null): QueueView {
  const paused = queue.state !== null && PAUSED_STATES.has(queue.state);
  const runOf = (item: QueueItem): QueueRun | null => {
    const issue = item.kind === "issue" ? issueOf(item.name) : null;
    return issue === null ? null : (queue.runs.find((r) => r.issue === issue && r.repo === item.repo) ?? null);
  };
  const fromItems = queue.items.map((item) => itemEntry(item, runOf(item), paused));
  const listed = new Set(fromItems.map((e) => e.key));
  const fromRuns = queue.runs.filter((run) => !listed.has(`${run.repo}/#${run.issue}`)).map((run) => runEntry(run, approvals));
  const groups = Object.fromEntries(GROUPS.map((g) => [g, [] as QueueEntry[]])) as Record<QueueGroup, QueueEntry[]>;
  const entries = (halted ? [...fromItems.map((e) => haltedEntry(e, true)), ...fromRuns.map((e) => haltedEntry(e, false))] : [...fromItems, ...fromRuns]).map((entry) => judgedEntry(entry, asked, !halted));
  for (const entry of entries) groups[entry.group].push(entry);
  for (const group of [groups.waiting, groups.blocked]) group.sort((a, b) => (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER));
  // 同時実行に数えるのは実行中の組だけ。NDF の数（queue.running）は、キューに無い実行を含まないので使わない。計画の中断とコンテナの停止で止まった分は、上で中断の組へ移してある
  const running = groups.running.length;
  const limit = queue.concurrency;
  return { groups, slots: { running, limit, over: limit !== null && running > limit }, paused };
}

/** 会話の見出しの下の帯の件数。キューの無いセッションでは null。待機中は、読み取りに失敗したときか、待機を返さない前の NDF で、1 件も読めなければ、無いとは言えないので null。止まっていれば待つものは無い */
export function queueCounts(queue: SessionQueue | null, halted = false): { failed: number; running: number; paused: number; blocked: number; waiting: number | null } | null {
  if (!hasQueue(queue)) return null;
  const { groups } = queueView(queue, halted);
  const unknown = !halted && groups.waiting.length === 0 && (queue.unread === true || !ndfListsQueuedRuns(queue.command));
  return { failed: groups.failed.length, running: groups.running.length, paused: groups.paused.length, blocked: groups.blocked.length, waiting: unknown ? null : groups.waiting.length };
}

/**
 * 失敗したか中断して人の対処を待つ Issue 1 つと、そのセッションのコンテナ。since は止まった時刻で、実行があればその最終更新、無ければ API が付けた
 * キューの項目の初めて届いた時刻。run は実行の最終更新・止まった工程の ID・実行の理由で、実行が無ければ null
 */
export type QueueFailure = Pick<QueueEntry, "name" | "title" | "issue" | "reason" | "interrupted"> & {
  machine_id: string;
  session_id: string;
  repo: string | null;
  step: string | null;
  since: string | null;
  run: { updatedAt: string; stepId: string | null; reason: string | null } | null;
  /** キューの項目（リポジトリのディレクトリの名前・名前・理由）。対処済みにするときに指す。キューに無い実行は null */
  item: { repo: string; name: string; reason: string | null } | null;
  continueProblem: string | null;
  /** キューの項目が待つ理由の種類（blocked_by など）。キューに無い実行は空 */
  waits: readonly string[];
  /** Issue が閉じたか PR がマージされたか */
  settled: boolean;
  /** 会話へ自動で対処を頼んだ時刻（API の asked。#1084）。頼んでいなければ null。前の版が端末に残した写しには無い */
  askedAt?: string | null;
  /** リポジトリの GitHub の owner/name（nd ランタイムが送ったもの）。送られていなければ null。前の版が端末に残した写しには無い（#1307） */
  github?: string | null;
  /** レフェリーが捌いている止まりか（#1330）。前の版が端末に残した写しには無い */
  refereeHeld?: boolean;
};

/** 人に出す行が指す、キューの項目 1 つとそのセッションのコンテナ。失敗・中断の行と承認待ちの行が同じ値で指す */
type EntryOn = Pick<QueueEntry, "name" | "title" | "issue" | "reason"> & { machine_id: string; session_id: string; repo: string | null };
const entryOn = (machine_id: string, session_id: string, entry: QueueEntry): EntryOn => ({
  machine_id,
  session_id,
  repo: repoLabel(entry),
  name: entry.name,
  title: entry.title,
  issue: entry.issue,
  reason: entry.reason,
});

/**
 * そのキューの、失敗したか中断した Issue。halted は queueView と同じ。手を打てない失敗は queueView が失敗の組から外してある。
 * 中断の行に人が手を打てるかと、会話へ頼んだ失敗を人に出すかは、「承認待ち・問い合わせ」が同じ isAnswerable で決める
 */
export function failuresOf({ machine_id, session_id, queue, asked = [] }: QueueRow, halted = false): QueueFailure[] {
  const { groups } = queueView(queue, halted);
  const waiting = [...groups.failed, ...groups.paused.filter((entry) => entry.interrupted !== null)];
  return waiting.map((entry) => ({
    ...entryOn(machine_id, session_id, entry),
    interrupted: entry.interrupted,
    step: entry.run === null ? null : (stepNow(entry.run)?.label ?? null),
    since: entry.run?.updated_at ?? entry.since,
    run: entry.run === null ? null : { updatedAt: entry.run.updated_at, stepId: entry.run.step, reason: entry.run.reason },
    item: entry.planned ? { repo: entry.repo, name: entry.name, reason: entry.reason } : null,
    continueProblem: entry.run?.continue_problem ?? null,
    waits: entry.waitKinds,
    settled: entry.run?.settled === true,
    askedAt: askedAtOf(entry, asked),
    github: entry.github,
    refereeHeld: entry.refereeHeld,
  }));
}

/**
 * 止まったセッションに、中断したキューか実行が残っているか。終わっていない分があれば中断とする。失敗・承認待ち・人が止めた実行と、
 * Issue が閉じたか PR がマージされたものは数えない
 */
export function isInterrupted(queue: SessionQueue): boolean {
  const { groups, paused } = queueView(queue);
  const left = [...groups.running, ...groups.waiting, ...groups.blocked, ...groups.paused.filter((entry) => paused || entry.interrupted !== null)];
  return left.some((entry) => entry.run?.settled !== true);
}

/** キューか実行があるか、読み取りに失敗して無いとは言えないか。無ければ、何をすれば始まるかを案内する */
export function hasQueue(queue: SessionQueue | null): queue is SessionQueue {
  return queue !== null && (queue.unread === true || queue.state !== null || queue.items.length > 0 || queue.runs.length > 0);
}

/** 進みが見えるよう、パネルを初めから開いておくか。動いている・人を待つ実行か、動いているキューの待ちがあるとき */
export function isQueueActive(queue: SessionQueue | null, halted = false): boolean {
  if (queue === null) return false;
  const { groups, paused } = queueView(queue, halted);
  return groups.running.length > 0 || groups.approval.length > 0 || (queue.state !== null && !paused && groups.waiting.length + groups.blocked.length > 0);
}

/** 今の工程と、工程の並びの中の位置。工程ごとの経過を返さない前の NDF では、工程の名前だけ（place は null） */
export function stepNow(run: QueueRun): { label: string; place: { at: number; total: number } | null } | null {
  if (run.step === null) return null;
  const index = run.steps?.findIndex((step) => step.id === run.step) ?? -1;
  const step = run.steps?.[index];
  if (run.steps === null || step === undefined) return { label: run.step, place: null };
  return { label: step.label, place: { at: index + 1, total: run.steps.length } };
}

/** リポジトリの名前。キューに無い実行では分からない（nd ランタイムが `-` を送る）ので null */
export const repoLabel = (entry: QueueEntry): string | null => (entry.repo === "-" ? null : entry.repo);

/**
 * 行のリポジトリの GitHub の owner/name。nd ランタイムが送っていればそれを、無ければ（前の nd ランタイムの行）、短い名前と同じ名前の
 * 知っているリポジトリ（セッションのリポジトリと、プロジェクトに登録したリポジトリ）から引く。キューに無い実行（`-`）はセッションのリポジトリ。
 * 引けなければ null で、画面は文字だけで出す
 */
export function githubOfEntry(entry: Pick<QueueEntry, "repo" | "github">, known: Readonly<{ session: string | null; repositories: readonly string[] }>): string | null {
  if (entry.github !== null) return entry.github;
  if (entry.repo === "-") return known.session;
  const found = [known.session, ...known.repositories].filter((repo): repo is string => repo !== null && repo.includes("/") && sameRepository(repo, entry.repo));
  // 同じ短い名前が持ち主違いで 2 つあれば、どちらか決まらない
  return new Set(found.map((repo) => repo.toLowerCase())).size === 1 ? found[0]! : null;
}

/** 実行の詳細に出す 1 件。name は Issue なら `#番号`。キューにも実行にも無ければ null */
export function findEntry(queue: SessionQueue | null, repo: string | null, name: string | null, halted = false): QueueEntry | null {
  if (queue === null || name === null) return null;
  const { groups } = queueView(queue, halted);
  return GROUPS.flatMap((g) => groups[g]).find((e) => e.name === name && (repo === null || e.repo === repo)) ?? null;
}

/** 工程の状態（`step_progress[].state`）の文言。知らない語は NDF の語をそのまま */
const STEP_KEYS: Readonly<Record<string, MessageKey>> = {
  done: "local.queue.step.done",
  running: "local.queue.step.running",
  failed: "local.queue.step.failed",
  waiting: "local.queue.step.waiting",
  pending: "local.queue.step.pending",
  skipped: "local.queue.step.skipped",
};
export const stepLabel = (state: string): StateLabel => (STEP_KEYS[state] === undefined ? { text: state } : { key: STEP_KEYS[state] });

/** かかった時間を分と秒に分ける */
export const minutesOf = (seconds: number): { m: number; s: number } => ({ m: Math.floor(seconds / 60), s: seconds % 60 });

export type ApprovalRow = ListRow<"approvals.list">;
/** 「承認待ち」の組の 1 行。キューの行と承認の依頼の、どちらかだけのこともある */
export type ApprovalEntry = { entry: QueueEntry; approval: ApprovalRow | null } | { entry: null; approval: ApprovalRow };

/** キューの承認待ちの行と承認の依頼が、同じ Issue かリリースのものか。置き場（コンテナ）は見ない */
export const isSameApproval = (entry: Pick<QueueEntry, "issue" | "repo">, row: Pick<ApprovalRow, "gate" | "issues" | "place">): boolean => {
  // 検証依頼は対象の Issue を指すが、キューの承認待ちとは別のもの（マージ後の確認待ちの行から開く）
  if (row.gate === "verify") return false;
  return entry.issue === null ? (row.gate === "release" || row.gate === "release_pull") && sameRepository(row.place?.repository, entry.repo) : isAboutIssue(row, entry.repo, entry.issue);
};

/** キューの承認待ちの行に、同じ Issue かリリースの承認の依頼を結ぶ。同じ依頼を 2 行にせず、キューに無い依頼は先に並べる */
export function approvalEntries(entries: readonly QueueEntry[], waiting: readonly ApprovalRow[]): ApprovalEntry[] {
  const left = [...waiting];
  const paired = entries.map((entry) => {
    const at = left.findIndex((row) => isSameApproval(entry, row));
    return { entry, approval: at < 0 ? null : left.splice(at, 1)[0]! };
  });
  return [...left.map((approval) => ({ entry: null, approval })), ...paired];
}

/** キューが人の承認か回答を待つ Issue かリリース 1 つと、そのセッションのコンテナ。since は実行の最終更新で、実行が無ければ null */
export type QueueAsking = Pick<QueueEntry, "name" | "title" | "issue" | "reason"> & {
  machine_id: string;
  session_id: string;
  repo: string | null;
  since: string | null;
  /** キューの項目（リポジトリのディレクトリの名前・名前・理由）。対処済みにするときに指す。キューに無い実行は null。前の版が端末に残した写しには無い */
  item?: { repo: string; name: string; reason: string | null } | null;
};

/**
 * そのキューの、承認待ちの組の行（`ndf supervisor --status` の asking と、`ndf run --status` の waiting）。承認の依頼として登録されていなくても、
 * 人の答えを待つことは変わらない。答えを受けて実行が動き出した（実行中か待機中になった）ものは、キューの行が変わる前でも除く
 */
export function askingOf({ machine_id, session_id, queue }: QueueRow, halted = false): QueueAsking[] {
  const { groups } = queueView(queue, halted);
  // 理由が `ndf ask` の質問を指す行は、質問の行に任せて出さない（decisions.md の「人に問うもののただ 1 つの元」）
  return groups.approval
    .filter((entry) => entry.run?.result !== "running" && entry.run?.result !== "queued" && askIdOf(entry.reason) === null)
    .map((entry) => ({
      ...entryOn(machine_id, session_id, entry),
      since: entry.run?.updated_at ?? null,
      item: entry.planned ? { repo: entry.repo, name: entry.name, reason: entry.reason } : null,
    }));
}

/** 中身の無い差し込みの跡（`{{null}}` など）と、NDF が添える、条件の行に印を付ける案内の 1 文。画面で読む人には要らない */
const NOISE = /\{\{[^{}]*\}\}|[^。\n]*行の先頭を[^。\n]*。?/g;
/** 人の作業の条件の頭。前の条件との区切り（` / ` か箇条の印）も含む */
const HUMAN_HEAD = /(?:\s+\/\s+|\s*[-*]\s+(?:\[[ xX]\]\s+)?)?\bhuman:/;

/** 実行の詳細に出す理由。NDF の文から、人がすること（conditions）を 1 件ずつに分け、残りを text にする */
export function reasonOf({ group, reason }: Pick<QueueEntry, "group" | "reason">): { text: string | null; conditions: string[] } {
  const [lead = "", ...rest] = (reason ?? "").replace(NOISE, "").split(HUMAN_HEAD);
  // マージ後の確認待ちの理由は、条件を ` / ` でつないだ文。`human:` の無い条件は、その区切りだけで分ける
  const split = group === "human_work" ? [...lead.split(" / "), ...rest] : rest;
  const conditions = split.map((text) => text.trim().replace(/。$/, "")).filter((text) => text !== "");
  return { text: group === "human_work" || lead.trim() === "" ? null : lead.trim(), conditions };
}

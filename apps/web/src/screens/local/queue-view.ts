import { isAnswerable } from "@nd-factory/contracts/answerable";
import { failureReasonText, failureStage, isEscalated, isGaveUpStop, isLoginStop, isPlanWaitStop, isStrayStop, itemOwner, type StopHolder, type StopOwner, strayOwner, straySince, UNHANDLED_TODO } from "@nd-factory/contracts/queue-failures";
import { ndfListsQueuedRuns } from "@nd-factory/contracts/ndf-run";
import { byStart, isOrderable } from "@nd-factory/contracts/queue-order";
import type { FailureAsk } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { issueRefText, type Redmine } from "../../ui/github-ref.tsx";
import { sameRepository } from "./session-place.ts";

// セッションのキューと実行を、進捗のカードと帯の件数に分ける（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）。
// NDF の状態の語は nd ランタイムが訳さずに送るので、ここで知っている語だけを言い換え、知らない語は NDF の文をそのまま出す。
// 題・並び順・待つ理由・上限を持たない前の NDF の値でも、読めた範囲で組む

export type QueueRow = ListRow<"session_queues.list">;
export type SessionQueue = QueueRow["queue"];
/** @internal テストが行を作るのに使う */
export type QueueItem = SessionQueue["items"][number];
/** @internal テストが行を作るのに使う */
export type QueueRun = SessionQueue["runs"][number];

/**
 * 行の状態の組。NDF の状態の語（ITEM_RESULTS・RUN_RESULTS）から決め、件数・行のラベル・印の調子に使う。並びは、カードの中で状態の違う行を並べる順。
 * どのカード（工程）に置くかは、組と実行の工程から cardOf が決める。asking（判断待ち）は、オーガナイザーが先に捌くもので、人への承認待ちではない。
 * resuming は、止まった所から流し直す順番を待つ Issue で、動いていない（#3842）。人へ出した依頼は「承認待ち・問い合わせ」のパネルだけに出す（#1432）。other は NDF の知らない語だけ
 */
export const GROUPS = ["failed", "running", "ci_merge", "resuming", "approval_held", "asking", "elsewhere", "paused", "waiting", "answered", "blocked", "waiting_on", "human_work", "handed", "verifying", "other", "done"] as const;
export type QueueGroup = (typeof GROUPS)[number];

/** 工程のカード。並びはパネルに出す順で、リリースに近い工程を上にする（#2035）。見出しは工程の言葉だけにし、状態は行のラベルに出す */
export const STAGE_CARDS = ["release", "verify", "ci_merge", "develop", "operation", "before"] as const;
type StageCard = (typeof STAGE_CARDS)[number];
/** 状態のカード。どの工程でも起きる状態なので、工程のカードの下に、組ごとに 1 枚ずつ置く */
export const STATE_CARDS = ["resuming", "failed", "elsewhere", "paused", "other", "done"] as const satisfies readonly QueueGroup[];
type StateCard = (typeof STATE_CARDS)[number];
export type QueueCard = StageCard | StateCard;

/** 状態の出し方。知っている語は文言の鍵、知らない語は NDF の語をそのまま */
export type StateLabel = { key: MessageKey } | { text: string };
/** 待つ理由の出し方。issues は blocked by の相手で、同じリポジトリなら番号だけ */
export type WaitLabel = { key: MessageKey; issues: string } | { text: string };

/** 捌く者が失敗を人へ回したときに添えた、わけ（why）と人がすること（todo） */
/** 人へ回した失敗の文。unhandled は、段を尽くしても捌かれなかったときの経過（頼んだ時刻と会話の役。#1656）。捌く者が回したものには無い。
 * disconnected は、PC の接続が長く切れていて捌けなかったもの（#3606） */
export type EscalatedNote = { why: string; todo: string; unhandled?: readonly FailureAsk[]; disconnected?: true };

export type QueueEntry = {
  /** 行の鍵と、実行の詳細を開く値。Issue でない行（リリースの判断・認証）は issue が null */
  key: string;
  repo: string;
  /** リポジトリの GitHub の owner/name（nd ランタイムが origin から読んだもの）。前の nd ランタイムの行には無く null。フロントは githubOfEntry で引く */
  github: string | null;
  /** チケットの管理先が Redmine のリポジトリの行なら、その値。GitHub と、管理先を送らない前の nd ランタイムの行は null（#2357） */
  redmine: Redmine | null;
  issue: number | null;
  /** NDF の名前（Issue は `#番号`）。行を指す鍵なので、見せるときは issueRefText の形にする */
  name: string;
  /** リリースの判断を問う行か。name は出すバージョンの種類（patch など）だけなので、フロントでは何の行かを添える */
  release: boolean;
  title: string | null;
  /** 題を Redmine から読めなかった理由。題があるか、理由が届いていなければ null（#2440） */
  titleMissing: NonNullable<QueueRun["title_missing"]> | null;
  group: QueueGroup;
  state: StateLabel;
  reason: string | null;
  /** リポジトリの中の並び順（NDF の position） */
  position: number | null;
  /** 行に出す、計画の全体で何番目に始まる見込みかの番号。NDF が返さない・始まらない理由がある・順番待ちでないなら null（numbered） */
  start: number | null;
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
  /** 失敗を初めに受け持つ者（#1507）。失敗でないものと、人のログインが要る認証切れと、セッションの停止で止めた実行は null */
  owner: StopOwner | null;
  /** 失敗を今受け持っている者と期限。queueView が triage から決める。いれば、人が手を打てるものにせず、進捗のパネルで読めるようにだけする */
  holder: StopHolder | null;
  /** 捌く者が人へ回したか、段を尽くしても捌かれなかった（#1656）わけと、人がすること。どちらでもなければ null */
  escalated: EscalatedNote | null;
  /** 捌く会話が無い（コンテナが止まっているか、バトラーとオーガナイザーの会話が無い）ので、だれも受け持てない失敗か（#1656）。セッションごとに 1 行の再開の案内にまとめる */
  orphan: boolean;
  /** 人がログインし直すまで進まない認証切れか。待たせずに「再ログイン」として出す */
  login: boolean;
  /** マージ後の確かめを流す項目（確認の Issue）なら、確かめる元の Issue の番号の一覧（小さい順）。ほかは null（#1580） */
  verifies: readonly number[] | null;
  /** 作りが始まった記録があるか（実行があるか、確認の Issue が確かめる元の Issue に挙げている）。人の確認を待つものを、マージ後の確認と着手前に分けるのに使う（#2035） */
  built: boolean;
  /** 順番待ちの並び順を変えられる行か（スロットの空きを待つ計画の Issue。#1580）。動かせるかは、ほかに持ち主・セッション・NDF の版で決まる */
  orderable: boolean;
  /** ほかのマシンが流している Issue の今の工程（NDF の工程の名前）。分からなければ null。ほかの行では使わない（#1658） */
  elsewhereStep: string | null;
  /** 流している実行が、マージの工程の中で何をしているか（NDF の merge_phase の語。#1734）。マージの工程にいないか、返さない前の NDF では null */
  mergePhase: string | null;
  /** 運用の Issue の次の手順（step。全部済みなら null）と、続けて同じ人が行う手順の番号。ほかの行と、返さない前の NDF では null（#2513） */
  operation: NonNullable<QueueItem["operation"]> | null;
  /** 始めたリリースの進み（今のステップ・バージョン・PR・始めた時刻）。出すかを問うだけの行・ほかの行と、返さない前の NDF では null（#1968） */
  releaseProgress: NonNullable<QueueItem["release_progress"]> | null;
  /** 上限で切った並びの、届かなかった数（waitIssues は待つ相手の Issue）。切っていないものは項目が無い（#3687） */
  rest: NonNullable<QueueItem["rest"]> & { readonly waitIssues?: number | undefined };
};

export type QueueView = {
  groups: Record<QueueGroup, QueueEntry[]>;
  /** 同時実行の数（スロットを使っている実行の組の行の数）と上限。上限を持たない前の NDF では null */
  slots: { running: number; limit: number | null; over: boolean };
  /** 計画が中断しているか（中断を求めて止まるのを待っている間も含む） */
  paused: boolean;
};

/** キューの `ndf supervisor --status` の語。組と、状態の文言 */
const ITEM_RESULTS: Readonly<Record<string, { group: QueueGroup; key: MessageKey }>> = {
  running: { group: "running", key: "local.queue.result.running" },
  queued: { group: "waiting", key: "local.queue.result.queued" },
  blocked: { group: "blocked", key: "local.queue.result.blocked" },
  // ほかのマシンが流している Issue（#1658）。版上げと棚卸しのロック待ち（Issue でない項目）は、順番待ちに置く（itemEntry）
  locked: { group: "elsewhere", key: "local.queue.result.locked" },
  answered: { group: "answered", key: "local.queue.result.answered" },
  // オーガナイザーが先に捌き、人へ出したものだけが「承認待ち・問い合わせ」のパネルに出る。進捗では状態の語だけにする（#1432）
  asking: { group: "asking", key: "local.queue.result.asking" },
  // 承認をまだ問わない（PR がマージ先と衝突しているなど）。揃えば asking になる（#1182）
  approval_held: { group: "approval_held", key: "local.queue.result.approval_held" },
  human_work: { group: "human_work", key: "local.queue.result.human_work" },
  // スロットが空いても始まらず、先に終わるべき Issue を待つのでもないので、順番待ちにも前工程待ちにも入れない
  waiting_on: { group: "waiting_on", key: "local.queue.result.waiting_on" },
  stuck: { group: "failed", key: "local.queue.result.stuck" },
  repeated: { group: "failed", key: "local.queue.result.repeated" },
  auth_stopped: { group: "failed", key: "local.queue.result.auth_stopped" },
  // 運用の Issue（コードを変えず操作で終わるもの）を、オーガナイザーへ渡している。operation_answered は、人の手順の依頼に回答が来たもの（#2513）
  handed: { group: "handed", key: "local.queue.result.handed" },
  operation_answered: { group: "handed", key: "local.queue.result.operation_answered" },
  verifying: { group: "verifying", key: "local.queue.result.verifying" },
  done: { group: "done", key: "local.queue.result.done" },
};

/** レフェリーが同じ止まりを 2 回捌いても直らず、オーガナイザーへ上げた項目（`escalated`。#1330）。決められなかった `decide:` の行は NDF の語のまま出す */
const GAVE_UP: { group: QueueGroup; key: MessageKey } = { group: "failed", key: "local.queue.result.escalated" };

/** ほかが進める版上げか棚卸しのロックが外れるのを待つ、Issue でない項目（NDF の locked。#6648）。このセッションで順番を待つものと同じに出す */
const LOCK_WAIT: { group: QueueGroup; key: MessageKey } = { group: "waiting", key: "local.queue.result.locked" };

/** 実行の `ndf run --status` の語。キューに無い実行（会話から流したものと、終わったもの）に使う */
const RUN_RESULTS: Readonly<Record<string, { group: QueueGroup; key: MessageKey }>> = {
  running: { group: "running", key: "local.queue.result.running" },
  queued: { group: "waiting", key: "local.queue.result.queued" },
  waiting: { group: "asking", key: "local.queue.result.asking" },
  stopped: { group: "failed", key: "local.queue.result.stuck" },
  lost: { group: "paused", key: "local.queue.result.lost" },
  stopped_by_user: { group: "paused", key: "local.queue.result.paused" },
  done: { group: "done", key: "local.queue.result.done" },
  partial: { group: "verifying", key: "local.queue.result.verifying" },
  skipped_closed: { group: "done", key: "local.queue.result.skipped_closed" },
  closed_after_stop: { group: "done", key: "local.queue.result.closed_after_stop" },
};

/** 待つ理由（`waits[].kind`） */
const WAIT_KEYS: Readonly<Record<string, MessageKey>> = {
  slot: "local.queue.wait.slot",
  blocked_by: "local.queue.wait.blocked_by",
  account_limit: "local.queue.wait.account_limit",
  auth: "local.queue.wait.auth",
  paused: "local.queue.wait.paused",
  other_machine: "local.queue.wait.other_machine",
  operations_full: "local.queue.wait.operations_full",
  postponed: "local.queue.wait.postponed",
  outside_scope: "local.queue.wait.outside_scope",
  open_pulls: "local.queue.wait.open_pulls",
  merge_full: "local.queue.wait.merge_full",
  environment: "local.queue.wait.environment",
  foreign: "local.queue.wait.foreign",
  leaving: "local.queue.wait.leaving",
  disk: "local.queue.wait.disk",
  filter_fault: "local.queue.wait.filter_fault",
};

const PAUSED_STATES = new Set(["paused", "pausing"]);

const issueOf = (name: string): number | null => (/^#\d+$/.test(name) ? Number(name.slice(1)) : null);

/**
 * スロットを返す工程の ID。`ndf run` は、この工程に入るときに `ndf supervisor` のスロットを返し、その後のマージを待つ工程（デプロイを待つ・Issue を閉じる）でも
 * 取り直さない（devbasex/ai-plugins の queue_slot。#6641）。スロットの状態（slot）を返さない前の NDF では、今の工程から決める（#1734）
 */
export const SLOT_FREEING_STEP = "merge";

/** スロットの状態（NDF の slot。#6766）ごとに、作業しているか（running）待っているか（ci_merge）。no_slot と知らない語は、ここに無い */
const SLOT_GROUPS: Readonly<Record<string, "running" | "ci_merge">> = { held: "running", freed: "ci_merge", wanted: "ci_merge" };
/** マージの工程の中で、AI が作業せずに待っている今（NDF の merge_phase）。resolving_conflict と fixing は作業している */
const WAITING_PHASES: ReadonlySet<string> = new Set(["waiting_slot", "waiting_others", "waiting_ci"]);

/** 流している実行のスロットの状態と、マージの工程の中の今。項目の方を先に読み、無ければ実行の方を読む */
type SlotFacts = { slot?: string | undefined; merge_phase?: string | undefined };

/**
 * @internal テストが使う。流している実行を、作業している（running）か、CI とマージを待っている（ci_merge）かに分ける（#1734）。
 * NDF がスロットの状態を出せば、それで分ける。スロットを持たない実行（計画の外で流したもの）は、マージの工程の中の今で、それも無ければ工程で分ける。
 * スロットの状態を出さない前の NDF では、工程で分ける（freedSlot）
 */
export function slotGroup(facts: SlotFacts, run: Pick<QueueRun, "step" | "steps"> | null): "running" | "ci_merge" {
  const known = facts.slot === undefined ? undefined : SLOT_GROUPS[facts.slot];
  if (known !== undefined) return known;
  if (facts.slot === "no_slot" && facts.merge_phase !== undefined) return WAITING_PHASES.has(facts.merge_phase) ? "ci_merge" : "running";
  return freedSlot(run) ? "ci_merge" : "running";
}

/** 項目と実行の、スロットの状態とマージの工程の中の今。項目の方を先に使う */
const slotFactsOf = (item: SlotFacts | null, run: SlotFacts | null): SlotFacts => ({ slot: item?.slot ?? run?.slot, merge_phase: item?.merge_phase ?? run?.merge_phase });

/** @internal テストが使う。実行がスロットを返して CI とマージを待っているか。今の工程がスロットを返す工程か、工程の並びでそれより後なら真。工程を読めなければ偽（スロットを使うとみなす。NDF と同じ） */
export function freedSlot(run: Pick<QueueRun, "step" | "steps"> | null): boolean {
  if (run === null || run.step === null) return false;
  if (run.step === SLOT_FREEING_STEP) return true;
  const ids = run.steps?.map((step) => step.id) ?? [];
  const from = ids.indexOf(SLOT_FREEING_STEP);
  return from >= 0 && ids.indexOf(run.step) > from;
}

function waitOf(wait: NonNullable<QueueItem["waits"]>[number], { repo, github, tracker }: QueueItem): WaitLabel {
  const key = WAIT_KEYS[wait.kind];
  if (key === undefined) return { text: wait.kind };
  // `owner/name#番号` は GitHub を指すので、管理先が Redmine なら、clone のディレクトリの名前が違っても自分のリポジトリのチケットを見分ける。ほかのリポジトリの Issue は、NDF が GitHub で読む
  const isOwn = (other: string): boolean => sameRepository(other, repo) || (tracker !== undefined && sameRepository(other, github));
  return { key, issues: wait.issues.map((i) => (isOwn(i.repo) ? issueRefText(i.number, tracker ?? null) : `${i.repo}#${i.number}`)).join("・") };
}

/** 語から決めた組と状態の文言。知らない語は undefined */
type KnownState = { group: QueueGroup; key: MessageKey } | undefined;

/** 止まった Issue の続きを流している実行。キューの行より先に実行の方が、順番待ちか実行中になる。続きを流していなければ null */
const resumedRun = (item: QueueItem, run: QueueRun | null): QueueRun | null =>
  ITEM_RESULTS[item.result]?.group === "failed" && (run?.result === "running" || run?.result === "queued") ? run : null;

function knownItemState(item: QueueItem): KnownState {
  if (isGaveUpStop(item)) return GAVE_UP;
  return item.result === "locked" && item.kind !== "issue" ? LOCK_WAIT : ITEM_RESULTS[item.result];
}

function itemLabel(item: QueueItem, known: KnownState): StateLabel {
  if (known === undefined) return { text: item.result };
  // リリースの判断を問う行は、計画の asking と同じ組で、文言を分ける
  return { key: item.kind === "release" && item.result === "asking" ? "local.queue.result.release" : known.key };
}

/**
 * 計画が流し直しを待たせている項目か（#3842）。NDF はこれも running で返し、スロットは no_slot にする。計画が動かしている項目はスロットの状態を必ず持つので、
 * 計画の項目の no_slot は流し直し待ちだけである。計画の外で動いている実行は、実行の側が running なので待ちにしない
 */
const isResumeWaiting = (item: QueueItem, run: QueueRun | null): boolean => item.slot === "no_slot" && run?.result !== "running";

/** 行の組と状態の文言。実行中でなければ、語から決めた組のまま */
function itemState(item: QueueItem, run: QueueRun | null, known: KnownState, paused: boolean): Pick<QueueEntry, "group" | "state"> {
  const state = itemLabel(item, known);
  if (known?.group !== "running") return { group: known?.group ?? "other", state };
  // 計画が中断していても、動いているリリースは止まらない（手で始めたものは計画の外で動く。#1968）。中断している計画の実行中は、中断として出す（同時実行に数えない）
  if (paused && item.release_progress === undefined) return { group: "paused", state: { key: "local.queue.result.paused" } };
  if (isResumeWaiting(item, run)) return { group: "resuming", state: { key: "local.queue.result.resuming" } };
  // リリースの版上げは NDF のスロットを使わない（devbasex/ai-plugins の slots_used に入らない）ので、CI とマージを待つ実行と同じく上限の外に置く
  return { group: item.kind === "release" ? "ci_merge" : slotGroup(slotFactsOf(item, run), run), state };
}

/** 項目と実行のどちらも持つ値。項目の方を先に使う */
function sharedFacts(item: QueueItem, run: QueueRun | null): Pick<QueueEntry, "github" | "title" | "titleMissing" | "position"> {
  const title = item.title ?? run?.title ?? null;
  return {
    github: item.github ?? run?.github ?? null,
    title,
    titleMissing: title === null ? (item.title_missing ?? run?.title_missing ?? null) : null,
    position: item.position ?? run?.position ?? null,
  };
}

/** 項目だけが持つ値。返さない前の NDF では null */
const itemFacts = (item: QueueItem): Pick<QueueEntry, "redmine" | "start" | "since" | "verifies" | "elsewhereStep" | "operation" | "releaseProgress" | "rest"> => ({
  redmine: item.tracker ?? null,
  start: item.start_position ?? null,
  since: item.since ?? null,
  verifies: item.verifies ?? null,
  elsewhereStep: item.holder?.step ?? null,
  operation: item.operation ?? null,
  releaseProgress: item.release_progress ?? null,
  rest: { ...item.rest, waitIssues: (item.waits ?? []).reduce((sum, { issues_rest = 0 }) => sum + issues_rest, 0) },
});

function itemEntry(item: QueueItem, run: QueueRun | null, paused: boolean): QueueEntry {
  const resumed = resumedRun(item, run);
  const known = resumed === null ? knownItemState(item) : ITEM_RESULTS[resumed.result];
  const waits = item.waits ?? [];
  return {
    key: `${item.repo}/${item.name}`,
    repo: item.repo,
    issue: item.kind === "issue" ? issueOf(item.name) : null,
    name: item.name,
    release: item.kind === "release",
    ...sharedFacts(item, run),
    ...itemState(item, run, known, paused),
    ...itemFacts(item),
    reason: (resumed ?? item).reason,
    waits: waits.map((wait) => waitOf(wait, item)),
    run,
    interrupted: null,
    planned: true,
    waitKinds: waits.map((wait) => wait.kind),
    actionable: false,
    owner: itemOwner(item),
    holder: null,
    escalated: null,
    orphan: false,
    login: isLoginStop(item),
    built: run !== null,
    orderable: resumed === null && isOrderable(item),
    mergePhase: known?.group === "running" ? (slotFactsOf(item, run).merge_phase ?? null) : null,
  };
}

/** キューに無い実行の行 */
function runEntry(run: QueueRun, queue: SessionQueue, nowMs: number): QueueEntry {
  // 計画が待たせている止まった実行は、揃えば NDF が流し直すので、失敗でなく着手の条件待ちに出す（#1864）
  const known = isPlanWaitStop(run) ? ITEM_RESULTS["waiting_on"] : RUN_RESULTS[run.result];
  return {
    key: `${run.repo}/#${run.issue}`,
    repo: run.repo,
    github: run.github ?? null,
    redmine: run.tracker ?? null,
    issue: run.issue,
    name: `#${run.issue}`,
    release: false,
    title: run.title ?? null,
    titleMissing: run.title == null ? (run.title_missing ?? null) : null,
    group: known?.group === "running" ? slotGroup(slotFactsOf(null, run), run) : (known?.group ?? "other"),
    state: known === undefined ? { text: run.result } : { key: known.key },
    reason: run.continue_problem ?? run.reason,
    position: run.position ?? null,
    start: null,
    waits: [],
    run,
    interrupted: run.result === "lost" ? "lost" : run.interrupted === true ? "stop" : null,
    since: null,
    planned: false,
    waitKinds: [],
    actionable: false,
    owner: isStrayStop(run) ? strayOwner(run, queue, nowMs) : null,
    holder: null,
    escalated: null,
    orphan: false,
    login: false,
    verifies: null,
    built: true,
    orderable: false,
    elsewhereStep: null,
    mergePhase: known?.group === "running" ? (run.merge_phase ?? null) : null,
    operation: null,
    releaseProgress: null,
    rest: {},
  };
}

/** 動いているか、これから動く組。コンテナが止まれば、どれも進まない */
const MOVING_GROUPS: ReadonlySet<QueueGroup> = new Set(["running", "ci_merge", "resuming", "elsewhere", "waiting", "answered", "blocked"]);

/**
 * 止まったコンテナの 1 件。止まる間に変わった値は届かないので、最後に動いていたか順番を待っていたと届いたものを、中断にする。順番を待つ理由と並び順は出さない。
 * キューの分は再開で続くので、人の対処を待つもの（interrupted）にしない
 */
function haltedEntry(entry: QueueEntry, planned: boolean): QueueEntry {
  if (!MOVING_GROUPS.has(entry.group)) return entry;
  const order = entry.group === "running" || entry.group === "ci_merge" ? {} : { position: null, start: null, waits: [], reason: null };
  return { ...entry, ...order, group: "paused", state: { key: "local.queue.result.paused" }, interrupted: planned ? null : "stop", orderable: false };
}

/** 失敗したか、途中で中断して人の対処を待つ行か */
const isStop = (entry: QueueEntry): boolean => entry.group === "failed" || (entry.group === "paused" && entry.interrupted !== null);

/**
 * 失敗の捌きの今の様子（API が行に添える。#1084・#1507・#1656）。asked は会話へ自動で対処を頼んだ失敗と頼みの並び、escalated は人へ回した失敗（どちらも項目と理由で指し、理由が変われば別の失敗）、
 * triager は今捌ける会話の役（無ければ null。前の API は返さないので、オーガナイザーがいるものとする）。nowMs は期限と比べる今の時刻
 */
export type FailureTriage = Pick<QueueRow, "asked" | "triager" | "escalated" | "disconnections"> & { nowMs: number };

type Held = Pick<QueueEntry, "holder" | "escalated" | "orphan">;

/**
 * 失敗の今の段（failureStage。API と同じ決め方）から、今受け持っている者と、人へ回した文と、捌く会話が無いかを決める。コンテナが止まっていれば、だれも捌けない。
 * 人に出すのは、人へ回した印のあるものと、PC の接続が長く切れていて捌けないものだけで、期限を過ぎただけ・段を尽くした直後で印がまだ無いものは出さない
 */
function heldBy(entry: QueueEntry, triage: FailureTriage, live: boolean): Held {
  if (entry.owner === null) return { holder: null, escalated: null, orphan: false };
  const isSame = (f: { repo: string; name: string; reason: string | null }): boolean => f.repo === entry.repo && f.name === entry.name && f.reason === entry.reason;
  const since = entry.planned || entry.run === null ? entry.since : straySince(entry.run);
  const note = (triage.escalated ?? []).find((f) => isSame(f) && isEscalated(since, f.at)) ?? null;
  const escalated = note === null ? null : { why: note.why, todo: note.todo, ...(note.kind === "unhandled" || note.kind === "disconnected" ? { unhandled: note.asks ?? [] } : {}), ...(note.kind === "disconnected" ? { disconnected: true as const } : {}) };
  if (escalated !== null) return { holder: null, escalated, orphan: false };
  if (!live) return { holder: null, escalated: null, orphan: true };
  const { triager = "organizer" } = triage;
  const asks = (triage.asked ?? []).find(isSame)?.asks ?? [];
  const stage = failureStage({ owner: entry.owner, since, triager, asks, escalatedAt: null, disconnections: triage.disconnections ?? [] }, triage.nowMs);
  // 接続が切れている間は API が印を書けないので、つながるのを待たずにここで人へ出す（#3606）
  if (stage.kind === "disconnected") return { holder: null, escalated: { why: failureReasonText(entry.reason), todo: UNHANDLED_TODO, unhandled: asks, disconnected: true }, orphan: false };
  return { holder: stage.kind === "held" ? stage.holder : null, escalated: null, orphan: stage.kind === "orphan" };
}

/**
 * 止まった行に、人が手を打てるかを付ける。Issue が閉じた失敗と中断は、完了に置く（#1103・#2277）。ほかの手を打てない失敗（他のマシンの受け持ち・待てば進む）は、
 * 待てば進むので着手の条件待ちと同じ組に置く。受け持つ者（計画・レフェリー・会話）がいるか、人へ回した印の無い失敗は、
 * 失敗の組に残したまま、手を打てないものにする（#1656）
 */
function judgedEntry(entry: QueueEntry, triage: FailureTriage | null, live: boolean): QueueEntry {
  // 人が止めた実行（isStop でない中断）も、Issue が閉じれば中断に残さない（#2277）
  if ((entry.group === "failed" || entry.group === "paused") && entry.run?.settled === true) return { ...entry, actionable: false, group: "done", state: { key: "local.queue.result.closed" } };
  if (!isStop(entry)) return entry;
  if (isAnswerable({ kind: "stopped", step: entry.run?.step ?? null, waits: entry.waitKinds, settled: false })) {
    if (triage === null) return { ...entry, actionable: true };
    const held = heldBy(entry, triage, live);
    return { ...entry, ...held, actionable: entry.owner === null || held.escalated !== null };
  }
  return { ...entry, actionable: false, ...(entry.group === "failed" ? { group: "waiting_on" as const } : {}) };
}

/** スロットの空きを待つ組か（回答の送信待ちを含む） */
export const isQueuedGroup = (group: QueueGroup): boolean => group === "waiting" || group === "answered";

/** スロットの空きを待つ行（回答の送信待ちを含む） */
export const queuedEntries = ({ waiting, answered }: QueueView["groups"]): QueueEntry[] => [...waiting, ...answered];

/** 設計の承認を待つ工程の ID。設計書かモックを先に作る Issue が、実装の前に止まる（#3097） */
const DESIGN_APPROVAL_STEP = "approve_design";

/**
 * `ndf run` の工程の並び。NDF の工程の型（standard・light など）が使う ID を 1 本にまとめたもので、どの型でもこの順に進む。
 * 工程ごとの経過（steps）は実行の一部にしか届かず、型ごとに数も違うので、実行どうしの進みはこの並びで比べる
 */
const STEP_ORDER: readonly string[] = [
  ...["claim", "split", "prepare", DESIGN_APPROVAL_STEP, "write_tests", "build", "docs", "switch_build", "write_design", "check", "split_built", "need_review", "review", "switch_deploy"],
  ...["pr", "push", "verify", "approve_merge", SLOT_FREEING_STEP, "deploy", "close"],
];
const MERGE_APPROVAL_AT = STEP_ORDER.indexOf("approve_merge");

/** 今の工程がどこまで進んだか。プロジェクトが足した工程は、その実行の並びで手前にある知っている工程のすぐ後とする。まだ始めていないか、決められなければ -1 */
function stepRank(run: QueueRun | null): number {
  if (run === null || run.step === null) return -1;
  const known = STEP_ORDER.indexOf(run.step);
  if (known >= 0) return known;
  const ids = run.steps?.map((step) => step.id) ?? [];
  const before = ids.slice(0, Math.max(ids.indexOf(run.step), 0)).map((id) => STEP_ORDER.indexOf(id));
  const last = Math.max(-1, ...before);
  return last < 0 ? -1 : last + 0.5;
}

/** 判断か回答の送信を待つ行のカード。待っている工程で決める。設計の承認と、マージの承認から後は CI・マージ、作りの途中は開発、まだ始めていないものは着手前 */
function askedCard(run: QueueRun | null): StageCard {
  if (run === null || run.step === null) return "before";
  return run.step === DESIGN_APPROVAL_STEP || stepRank(run) >= MERGE_APPROVAL_AT ? "ci_merge" : "develop";
}

const isStateCard = (group: QueueGroup): group is StateCard => (STATE_CARDS as readonly QueueGroup[]).includes(group);

/** 行のカード（#2035）。どの工程でも起きる状態は状態のカードに、ほかは今いる工程のカードに置く */
function cardOf({ group, release, verifies, built, run }: Pick<QueueEntry, "group" | "release" | "verifies" | "built" | "run">): QueueCard {
  if (isStateCard(group)) return group;
  if (release) return "release";
  if (verifies !== null) return "verify";
  switch (group) {
    case "running":
      return "develop";
    case "ci_merge":
    case "approval_held":
      return "ci_merge";
    case "verifying":
      return "verify";
    case "handed":
      return "operation";
    case "human_work":
      // 作りの記録が無ければ、作るかを人が選ぶものなど、まだ始めていないもの
      return built ? "verify" : "before";
    case "asking":
    case "answered":
      return askedCard(run);
    case "waiting":
    case "blocked":
    case "waiting_on":
      return "before";
  }
}

/** 工程が先に進んだものを上に、同じ工程なら先に始めたものを上にする */
function byProgress(a: QueueEntry, b: QueueEntry): number {
  const started = ({ run }: QueueEntry): number => (run?.started_at == null ? Number.MAX_SAFE_INTEGER : Date.parse(run.started_at));
  return stepRank(b.run) - stepRank(a.run) || started(a) - started(b);
}

/** カードの行を、出す順に。CI・マージと開発は工程が進んだ順、ほかは組の並び（GROUPS）の順 */
export function entriesIn(groups: QueueView["groups"], card: QueueCard): QueueEntry[] {
  const entries = GROUPS.flatMap((group) => groups[group]).filter((entry) => cardOf(entry) === card);
  return card === "ci_merge" || card === "develop" ? entries.sort(byProgress) : entries;
}

/**
 * 順番待ちの行を、始まる見込みの順に並べ、出す番号を決める（#2625）。NDF が見込みの順を返さない版では、順番待ちのリポジトリが 1 つなら、その中の並び順が
 * そのまま計画の全体の順なので番号に使う。2 つ以上なら、どちらの枝にも 1 番目が並んで次に始まるものを誤って読ませるので、番号を出さない
 */
function numbered(waiting: readonly QueueEntry[]): QueueEntry[] {
  const sorted = waiting.toSorted((a, b) => byStart({ position: a.position, start_position: a.start ?? undefined }, { position: b.position, start_position: b.start ?? undefined }));
  const isWhole = sorted.every((entry) => entry.start === null && entry.repo === sorted[0]?.repo);
  return isWhole ? sorted.map((entry) => ({ ...entry, start: entry.position })) : sorted;
}

/** 計画に入っている Issue のほかも並ぶカード。範囲の外の Issue と知らせ（other）、棚卸しと課題発見の結果（done）が入るので、届かなかった数を計画の Issue の数と書かない（#3881） */
export const MIXED_CARDS: ReadonlySet<QueueCard> = new Set(["other", "done"]);

/** 上限のために届かなかった項目の、リポジトリごとの数。card と held（着手前の、条件を待つ行の側か）で、行と同じ所に分ける。halted は queueView と同じ */
export function omittedIn(queue: SessionQueue, card: QueueCard, held: boolean, halted: boolean): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const { repo, result, verifies, count } of queue.omitted ?? []) {
    const known = ITEM_RESULTS[result]?.group ?? "other";
    const group = halted && MOVING_GROUPS.has(known) ? "paused" : known;
    const isHeld = card === "before" && !isQueuedGroup(group);
    if (cardOf({ group, release: false, verifies: verifies === true ? [] : null, built: false, run: null }) === card && isHeld === held) counts.set(repo, (counts.get(repo) ?? 0) + count);
  }
  return counts;
}

/**
 * キューを組に分ける。キューの行を先に、キューに無い実行を後に置き、順番待ちと前工程待ちは並び順に並べる。halted は、セッションのコンテナが
 * 止まっているか（session-list.ts の isHalted）、再開した後の値がまだ届いていないか（同じく isBeforeResume）。帯・パネル・「承認待ち・問い合わせ」の失敗と中断の一覧は、どれもここで決めた組と状態を使う。
 * triage は失敗の捌きの今の様子で、渡すと、受け持つ者がいる失敗を人が手を打てるものにしない（コンテナが動いている間だけ）。件数と組だけを使う所は渡さない
 */
export function queueView(queue: SessionQueue, halted = false, triage: FailureTriage | null = null): QueueView {
  const paused = queue.state !== null && PAUSED_STATES.has(queue.state);
  const runOf = (item: QueueItem): QueueRun | null => {
    const issue = item.kind === "issue" ? issueOf(item.name) : null;
    return issue === null ? null : (queue.runs.find((r) => r.issue === issue && r.repo === item.repo) ?? null);
  };
  // ほかのマシンが流している Issue は、NDF が locked の項目と、待つ理由が other_machine の queued の項目の 2 つで返す。工程を持つ locked の 1 行にまとめる（#1658）
  const locked = new Set(queue.items.filter((item) => item.kind === "issue" && item.result === "locked").map((item) => `${item.repo}/${item.name}`));
  const isLockedTwin = (item: QueueItem): boolean => item.result !== "locked" && locked.has(`${item.repo}/${item.name}`) && (item.waits ?? []).some((wait) => wait.kind === "other_machine");
  // 実行は新しい 30 件しか届かないので、古い元の Issue は、確認の Issue が挙げていることで作りが済んだと分かる
  const checked = new Set(queue.items.flatMap((item) => (item.verifies ?? []).map((n) => `${item.repo}/#${n}`)));
  const fromItems = queue.items
    .filter((item) => !isLockedTwin(item))
    .map((item) => itemEntry(item, runOf(item), paused))
    .map((entry) => ({ ...entry, built: entry.built || checked.has(entry.key) }));
  const listed = new Set(fromItems.map((e) => e.key));
  const fromRuns = queue.runs.filter((run) => !listed.has(`${run.repo}/#${run.issue}`)).map((run) => runEntry(run, queue, triage?.nowMs ?? 0));
  const groups = Object.fromEntries(GROUPS.map((g) => [g, [] as QueueEntry[]])) as Record<QueueGroup, QueueEntry[]>;
  const entries = (halted ? [...fromItems.map((e) => haltedEntry(e, true)), ...fromRuns.map((e) => haltedEntry(e, false))] : [...fromItems, ...fromRuns]).map((entry) => judgedEntry(entry, triage, !halted));
  for (const entry of entries) groups[entry.group].push(entry);
  groups.waiting = numbered(groups.waiting);
  groups.blocked.sort(byStart);
  // 同時実行に数えるのは、スロットを使っている実行の組（running）の行だけ。動いている確認の Issue も含む。CI とマージを待つ実行とリリース（ci_merge）と、ほかのマシンが流している Issue（elsewhere）は、
  // このセッションのスロットを使わないので数えない（NDF の metrics.running と同じ数え方。#1674）。NDF の数（queue.running）は、キューに無い実行を含まないので使わない。
  // 計画の中断とコンテナの停止で止まった分は、上で中断の組へ移してある
  const running = groups.running.length;
  const limit = queue.concurrency;
  return { groups, slots: { running, limit, over: limit !== null && running > limit }, paused };
}

/** マージ後の確認待ちの行のうち、isBuilt のものを作りが済んだものとして扱う。実行の記録が届かない古い Issue でも、受け入れテストがあれば作りは済んでいる（#2522） */
export function withBuilt(view: QueueView, isBuilt: (entry: QueueEntry) => boolean): QueueView {
  return { ...view, groups: { ...view.groups, human_work: view.groups.human_work.map((entry) => ({ ...entry, built: entry.built || isBuilt(entry) })) } };
}

/**
 * 会話の見出しの下の帯の件数。キューの無いセッションでは null。running はスロットを使っている実行の数で、進捗のパネルの「実行中 n / 上限」の n と同じ（#1674）。
 * limit は同時実行の上限（返さない前の NDF では null）、resuming は流し直す順番を待つ Issue の数で、running に入れない（#3842）。
 * ciMerge はスロットを返して CI とマージを待つ実行とリリースの数で、動いているかを見るときは running に足す。
 * 順番待ちは、読み取りに失敗したときか、順番待ちを返さない前の NDF で、1 件も読めなければ、無いとは言えないので null。止まっていれば待つものは無い
 */
export function queueCounts(queue: SessionQueue | null, halted = false): { failed: number; running: number; limit: number | null; ciMerge: number; resuming: number; paused: number; blocked: number; waiting: number | null } | null {
  if (!hasQueue(queue)) return null;
  const { groups, slots } = queueView(queue, halted);
  const waiting = queuedEntries(groups).length;
  const unknown = !halted && waiting === 0 && (queue.unread === true || !ndfListsQueuedRuns(queue.command));
  return { failed: groups.failed.length, running: slots.running, limit: slots.limit, ciMerge: groups.ci_merge.length, resuming: groups.resuming.length, paused: groups.paused.length, blocked: groups.blocked.length, waiting: unknown ? null : waiting };
}

/** 動いている実行（スロットを使っている実行と、CI とマージを待つ実行）。上限に数えるかによらず、裏で進んでいるかを見る所が使う */
export const movingEntries = (groups: QueueView["groups"]): QueueEntry[] => [...groups.running, ...groups.ci_merge];

/** 動いていない理由に出さない組。完了と確認待ちは済んだもので、動いていない理由にならない */
const FINISHED_GROUPS: ReadonlySet<QueueGroup> = new Set(["done", "verifying"]);

/**
 * 動いている実行が無いとき、その理由の語を重ねずに並べる（#1968）。順番待ちは NDF が返す待つ理由（スロットの空き・範囲の外など）、ほかは行の状態の語を使う。
 * 計画の行が無ければ、範囲の外の Issue だけがあるか、何も無いか。理由を言い切れなければ空。entries は承認の行と照らした後の行（askedEntry）
 */
export function idleReasons(queue: SessionQueue, entries: readonly QueueEntry[]): StateLabel[] {
  const labels = entries
    .filter(({ group }) => !FINISHED_GROUPS.has(group))
    .map(({ group, waits, state }): StateLabel => {
      const wait = group === "waiting" ? waits[0] : undefined;
      return wait === undefined || ("issues" in wait && wait.issues !== "") ? state : "key" in wait ? { key: wait.key } : wait;
    });
  const unique = [...new Map(labels.map((label) => ["key" in label ? label.key : label.text, label])).values()];
  if (unique.length > 0) return unique;
  if (queue.outside !== undefined) return [{ key: "local.queue.wait.outside_scope" }];
  // 開始前の Issue を返さない前の NDF では、計画に無いとは言えない
  return ndfListsQueuedRuns(queue.command) ? [{ key: "local.queue.idleNoPlan" }] : [];
}

/** リリースのステップ（NDF の release_progress の語）。知らない語は NDF の語をそのまま */
const RELEASE_STEPS: Readonly<Record<string, MessageKey>> = {
  open_pr: "local.queue.release.step.open_pr",
  wait_ci: "local.queue.release.step.wait_ci",
  wait_approval: "local.queue.release.step.wait_approval",
  merge: "local.queue.release.step.merge",
  publish: "local.queue.release.step.publish",
  wait_deploy: "local.queue.release.step.wait_deploy",
  sync_back: "local.queue.release.step.sync_back",
};
export const releaseStep = (step: string): StateLabel => (RELEASE_STEPS[step] === undefined ? { text: step } : { key: RELEASE_STEPS[step] });

/** 帯の件数から、動いている実行があるか */
export const hasMoving = (counts: ReturnType<typeof queueCounts>): boolean => counts !== null && counts.running + counts.ciMerge > 0;

/** 人に出す行が指す、キューの項目 1 つとそのセッションのコンテナ。失敗・中断の行が指す */
type EntryOn = Pick<QueueEntry, "name" | "title" | "issue" | "reason"> & { machine_id: string; session_id: string; repo: string | null };

/**
 * 失敗したか中断して人の対処を待つ Issue 1 つと、そのセッションのコンテナ。since は止まった時刻で、実行があればその最終更新、無ければ API が付けた
 * キューの項目の初めて届いた時刻。run は実行の最終更新・止まった工程の ID・実行の理由で、実行が無ければ null
 */
export type QueueFailure = EntryOn & Pick<QueueEntry, "interrupted"> & {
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
  /** リポジトリの GitHub の owner/name（nd ランタイムが送ったもの）。送られていなければ null。前の版が端末に残した写しには無い（#1307） */
  github?: string | null;
  /** 人に出さない失敗か（#1656）。受け持つ者がいるか、人へ回した印がまだ無い。前の版が端末に残した写しには無い */
  held?: boolean;
} & Partial<Pick<QueueEntry, "escalated" | "login" | "orphan">>;

/** EntryOn をキューの項目から作る */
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
 * 中断の行に人が手を打てるかと、受け持つ者がいる失敗を人に出すかは、「承認待ち・問い合わせ」が同じ isAnswerable で決める。nowMs は期限と比べる今の時刻
 */
export function failuresOf({ machine_id, session_id, queue, ...triage }: QueueRow, halted: boolean, nowMs: number): QueueFailure[] {
  const { groups } = queueView(queue, halted, { ...triage, nowMs });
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
    github: entry.github,
    held: entry.owner !== null && !entry.actionable && !entry.orphan,
    escalated: entry.escalated,
    orphan: entry.orphan,
    login: entry.login,
  }));
}

/**
 * 止まったセッションに、中断したキューか実行が残っているか。終わっていない分があれば中断とする。失敗・承認や回答を待つもの・人が止めた実行と、
 * Issue が閉じたか PR がマージされたものは数えない
 */
export function isInterrupted(queue: SessionQueue): boolean {
  const { groups, paused } = queueView(queue);
  const left = [...movingEntries(groups), ...groups.resuming, ...queuedEntries(groups), ...groups.blocked, ...groups.paused.filter((entry) => paused || entry.interrupted !== null)];
  return left.some((entry) => entry.run?.settled !== true);
}

/** キューか実行があるか、読み取りに失敗して無いとは言えないか。無ければ、何をすれば始まるかを案内する */
export function hasQueue(queue: SessionQueue | null): queue is SessionQueue {
  return queue !== null && (queue.unread === true || queue.state !== null || queue.items.length > 0 || queue.runs.length > 0);
}

/**
 * 進みが見えるよう、パネルを初めから開いておくか。動いている実行か、承認か回答を待つ計画の行か実行（asking）か、動いているキューの待ちがあるとき
 */
export function isQueueActive(queue: SessionQueue | null, halted = false): boolean {
  if (queue === null) return false;
  const { groups, paused } = queueView(queue, halted);
  return movingEntries(groups).length > 0 || groups.asking.length > 0 || (queue.state !== null && !paused && queuedEntries(groups).length + groups.resuming.length + groups.blocked.length > 0);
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
export const repoLabel = (entry: Pick<QueueEntry, "repo">): string | null => (entry.repo === "-" ? null : entry.repo);

/**
 * 行のリポジトリの GitHub の owner/name。nd ランタイムが送っていればそれを、無ければ（前の nd ランタイムの行）、短い名前と同じ名前の
 * 知っているリポジトリ（セッションのリポジトリと、プロジェクトに登録したリポジトリ）から引く。キューに無い実行（`-`）はセッションのリポジトリ。
 * 引けなければ null で、フロントは文字だけで出す
 */
export function githubOfEntry(entry: Pick<QueueEntry, "repo" | "github">, known: Readonly<{ session: string | null; repositories: readonly string[] }>): string | null {
  if (entry.github !== null) return entry.github;
  if (entry.repo === "-") return known.session;
  const found = [known.session, ...known.repositories].filter((repo): repo is string => repo !== null && repo.includes("/") && sameRepository(repo, entry.repo));
  // 同じ短い名前が持ち主違いで 2 つあれば、どちらか決まらない
  return new Set(found.map((repo) => repo.toLowerCase())).size === 1 ? found[0]! : null;
}

/** 実行の詳細の URL の repo（キューの行のリポジトリの名前。無いか `-` ならセッションのリポジトリ）の、GitHub の owner/name。引けなければ null */
export function repositoryOfRun(queue: SessionQueue | null, repo: string | null, known: Parameters<typeof githubOfEntry>[1]): string | null {
  const name = repo ?? "-";
  const github = [...(queue?.items ?? []), ...(queue?.runs ?? [])].find((row) => row.repo === name && row.github != null)?.github ?? null;
  return githubOfEntry({ repo: name, github }, known);
}

/** 実行の詳細に出す 1 件。name は Issue なら `#番号`。キューにも実行にも無ければ null */
export function findEntry(queue: SessionQueue | null, repo: string | null, name: string | null, halted = false, triage: FailureTriage | null = null): QueueEntry | null {
  if (queue === null || name === null) return null;
  const { groups } = queueView(queue, halted, triage);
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

/** 運用の Issue の手順を行う人（`operation.step.who`）の文言。知らない語は NDF の語をそのまま */
const OPERATION_WHO: Readonly<Record<string, MessageKey>> = { ai: "local.queue.operation.who.ai", human: "local.queue.operation.who.human" };
export const operationWho = (who: string): StateLabel => (OPERATION_WHO[who] === undefined ? { text: who } : { key: OPERATION_WHO[who] });

/** かかった時間を分と秒に分ける */
export const minutesOf = (seconds: number): { m: number; s: number } => ({ m: Math.floor(seconds / 60), s: seconds % 60 });

/** 中身の無い差し込みの跡（`{{null}}` など）と、NDF が添える、条件の行に印を付ける案内の 1 文。フロントで読む人には要らない */
const NOISE = /\{\{[^{}]*\}\}|[^。\n]*行の先頭を[^。\n]*。?/g;
/** 人の作業の条件の頭。前の条件との区切り（` / ` か箇条の印）も含む */
const HUMAN_HEAD = /(?:\s+\/\s+|\s*[-*]\s+(?:\[[ xX]\]\s+)?)?\bhuman:/;

/** 実行の詳細に出す理由。NDF の文から、人がすること（conditions）を 1 件ずつに分け、残りを text にする */
export function reasonOf({ group, reason }: Pick<QueueEntry, "group" | "reason">): { text: string | null; conditions: string[] } {
  const human = group === "human_work";
  const [lead = "", ...rest] = (reason ?? "").replace(NOISE, "").split(HUMAN_HEAD);
  // 人の確認を待つ理由は、条件を ` / ` でつないだ文。`human:` の無い条件は、その区切りだけで分ける
  const split = human ? [...lead.split(" / "), ...rest] : rest;
  const conditions = split.map((text) => text.trim().replace(/。$/, "")).filter((text) => text !== "");
  return { text: human || lead.trim() === "" ? null : lead.trim(), conditions };
}

/** 並び順の動かし方。先頭へ・1 つ上へ・1 つ下へ（タップの操作とキーボードの操作。#1580） */
export type OrderMove = "top" | "up" | "down";

/** 名前の並びの中で、name を動かした並び。動かせない（端にある・無い）ときは同じ並びを返す */
export function movedName(names: readonly string[], name: string, move: OrderMove): string[] {
  const from = names.indexOf(name);
  const to = move === "top" ? 0 : move === "up" ? from - 1 : from + 1;
  return from < 0 || to < 0 || to >= names.length ? [...names] : movedIndex(names, from, to);
}

/** from 番目の名前を to 番目へ動かした並び（ドラッグで落とした所） */
export function movedIndex<T>(names: readonly T[], from: number, to: number): T[] {
  const next = [...names];
  const [one] = next.splice(from, 1);
  if (one !== undefined) next.splice(to, 0, one);
  return next;
}

/** 順番待ちの行のうち、そのリポジトリの並べ替えられる行の名前を、出している順に */
export const orderOf = (entries: readonly QueueEntry[], repo: string): string[] => entries.filter((entry) => entry.orderable && entry.repo === repo).map((entry) => entry.name);

/**
 * 順番待ちの行に、フロントで動かした並び順（リポジトリごとの名前の並び）を当てる。そのリポジトリの並べ替えられる行を、元の行のあった場所へ names の順に置き直す。
 * NDF の結果が届くまで、動かした順をすぐ見せるのに使う。names に無い行（後から足された行）は、元の順で後ろに置く。
 * 番号は、番号のある行へ上から付け直す。始まらない理由のある行には付けない
 */
export function withOrders(entries: readonly QueueEntry[], orders: ReadonlyMap<string, readonly string[]>): QueueEntry[] {
  const placed = new Map<string, QueueEntry[]>();
  for (const [repo, names] of orders) {
    const rows = entries.filter((entry) => entry.orderable && entry.repo === repo);
    const rank = (entry: QueueEntry): number => (names.includes(entry.name) ? names.indexOf(entry.name) : names.length + rows.indexOf(entry));
    const starts = rows.flatMap((entry) => entry.start ?? []);
    placed.set(repo, [...rows].sort((a, b) => rank(a) - rank(b)).map((entry) => (entry.start === null ? entry : { ...entry, start: starts.shift()! })));
  }
  return entries.map((entry) => (entry.orderable && placed.has(entry.repo) ? placed.get(entry.repo)!.shift()! : entry));
}

/**
 * そのリポジトリの並べ替えられる行の全部の名前（all）へ、着手前のカードで動かした並び（moved）を当てる。NDF は全部の名前をそろえて受けるので、
 * ほかのカードに出している行（順番を待つ確認の Issue）は、今の場所に残して一緒に渡す
 */
export function placedNames(all: readonly string[], moved: readonly string[]): string[] {
  const next = moved.filter((name) => all.includes(name));
  const slots = new Set(next);
  return all.map((name) => (slots.has(name) ? next.shift()! : name));
}

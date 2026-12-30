import { isAnswerable } from "./answerable.ts";
import { NDF_UNFINISHED_RESULTS } from "./ndf-run.ts";
import type { FailureAsk, QueueItem, QueueRun, SessionQueue } from "./rows/local.ts";
import { type Disconnection, TRIAGE_WINDOW_MS, triageWait } from "./triage-window.ts";

// キューの失敗を、だれが受け持つかを決める（#1084・#1330・#1507・#1656。docs/nd-factory/detail/decisions.md の「キューの失敗を会話へ自動で頼む」）。
// 失敗は種類によらず人に出さない。計画・レフェリー・会話（バトラーか、いなければオーガナイザー）が受け持ち、期限を過ぎたら次の段（頼み直す・オーガナイザーへ上げる）へ頼む。
// 人に出すのは、捌く者が人へ回したものと、段を尽くしても捌かれなかったものだけ。API が頼むかを決めるのと、フロントが人に出すかを決めるのが、同じ見分け方と同じ文を使う

/** レフェリーがオーガナイザーへ上げた項目の結果（`ndf supervisor --status`。devbasex/ai-plugins#6488） */
const ESCALATED_RESULT = "escalated";
/**
 * 上げた項目のうち、直らなかった止まりの理由の頭。決められなかった `decide:` の行も同じ結果で上がるが、そちらは `ndf ask` の質問として届くので頼まない。
 * NDF は種類を項目に載せず、理由の文で分けるので、ここで頭の文を照らす
 */
const GAVE_UP_REASON = "止まりが直らない";
const STUCK_RESULT = "stuck";
/** 認証切れの結果。人のログインが要るので、失敗としてでなく再ログインとして人に出す */
const AUTH_RESULT = "auth_stopped";
/** 会話が受け持つ項目の結果。stuck はリリースの失敗など、レフェリーが捌かないもの */
const CONVERSATION_RESULTS: ReadonlySet<string> = new Set([STUCK_RESULT, "repeated"]);
/** 止まった実行が計画に載るのを待つ長さ（ミリ秒）。計画が動いている間に止まった実行は、少し後に計画の項目として届くことがある */
export const PLAN_PICKUP_MS = 2 * 60_000;

type ItemFacts = Pick<QueueItem, "kind" | "result" | "reason">;
/** レフェリーが同じ止まりを 2 回捌いても直らず、オーガナイザーへ上げた項目か */
export const isGaveUpStop = (item: ItemFacts): boolean => item.kind === "issue" && item.result === ESCALATED_RESULT && (item.reason ?? "").startsWith(GAVE_UP_REASON);
/** 人がログインし直すまで進まない項目か */
export const isLoginStop = (item: Pick<QueueItem, "result">): boolean => item.result === AUTH_RESULT;

/** 失敗を初めに受け持つ者。plan は計画に載るのを待つ間の計画、referee はレフェリー、conversation は会話（バトラーかオーガナイザー） */
export type StopOwner = "plan" | "referee" | "conversation";

/** キューの項目の失敗を受け持つ者。失敗でないものと、人のログインが要るものは null */
export function itemOwner(item: ItemFacts): StopOwner | null {
  if (item.kind === "issue" && item.result === STUCK_RESULT) return "referee";
  return isGaveUpStop(item) || CONVERSATION_RESULTS.has(item.result) ? "conversation" : null;
}

/**
 * 流している間に本文の着手の条件へ行が足されて止まった実行の、理由の頭（#1864）。NDF は止まりにも失敗にも数えず条件待ちに置き、揃えば流し直すので、待てば進む。
 * 出どころは devbasex/ai-plugins の `plugins/ndf/src/ndf/domains/run/claims.py` の `ADDED_WAITS`（ai-plugins#6617）。NDF の文が変わったらここを直す
 */
const ADDED_WAITS_REASON = "流している間に、本文の着手の条件へ満たされていない行が足された。揃うまで待つ";

const STOP_RESULTS: ReadonlySet<string> = new Set(["stopped", "lost"]);

/**
 * 計画が待たせている止まった実行か（#1864）。止まりでなく、待てば進む。計画が条件待ちか切り出した Issue として待たせているか、待機か条件待ちに置いた項目が送る上限から外れた（#3595）もの（どちらも nd ランタイムが付けた `held`）か、
 * 理由が着手の条件が足された止まりのもの。`held` は理由の文に依らず、印の無い実行は理由の文で見分ける
 */
export const isPlanWaitStop = (run: Pick<QueueRun, "result" | "reason" | "held">): boolean => STOP_RESULTS.has(run.result) && (run.held === true || (run.reason ?? "").startsWith(ADDED_WAITS_REASON));

/** 計画に載っていない実行が、止まったまま残っているものか。人が止めた実行・セッションの停止で止めた実行・計画が待たせている実行は含まない */
export const isStrayStop = (run: Pick<QueueRun, "result" | "interrupted" | "reason" | "held">): boolean => STOP_RESULTS.has(run.result) && run.interrupted !== true && !isPlanWaitStop(run);

/** 計画に載っていない止まった実行が、初めて届いた時刻。時刻を付ける前に届いた行は、実行の最終更新 */
export const straySince = (run: Pick<QueueRun, "since" | "updated_at">): string => run.since ?? run.updated_at;

/** 計画に載っていない止まった実行を受け持つ者。計画が動いているか、計画を読めなかったときは、載るのを少し待つ */
export function strayOwner(run: Pick<QueueRun, "since" | "updated_at">, queue: Pick<SessionQueue, "state" | "unread">, nowMs: number): StopOwner {
  const pending = queue.unread === true || (queue.state !== null && nowMs - Date.parse(straySince(run)) < PLAN_PICKUP_MS);
  return pending ? "plan" : "conversation";
}

/**
 * 失敗 1 つ。repo はリポジトリのディレクトリの名前（キューに無い実行で分からなければ `-`）。github はそのリポジトリの GitHub の owner/name で、
 * nd ランタイムが送らなければ null。run は実行で、無ければ null
 */
export type QueueFailureFact = { readonly repo: string; readonly github: string | null; readonly name: string; readonly title: string | null; readonly reason: string | null; readonly run: QueueRun | null };
/** 受け持つ者の決まった失敗。since は初めて届いた時刻、gaveUp はレフェリーが直せずに上げたものか */
export type QueueStop = QueueFailureFact & { readonly owner: StopOwner; readonly since: string | null; readonly gaveUp: boolean };

const runsByItem = (queue: SessionQueue) => (item: QueueItem): QueueRun | null => (item.kind === "issue" ? (queue.runs.find((run) => `#${run.issue}` === item.name && run.repo === item.repo) ?? null) : null);

/** 計画の項目に載っていない、止まった実行 */
export function strayStops(queue: SessionQueue): QueueRun[] {
  const listed = new Set(queue.items.map((item) => `${item.repo}/${item.name}`));
  return queue.runs.filter((run) => isStrayStop(run) && !listed.has(`${run.repo}/#${run.issue}`));
}

/** キューの失敗のうち、人が手を打てるもの（isAnswerable）と、それを受け持つ者。済んだもの・待てば進むもの・続きが流れ始めたものは除く */
export function queueStops(queue: SessionQueue, nowMs: number): QueueStop[] {
  const runOf = runsByItem(queue);
  const canAct = (run: QueueRun | null, waits: readonly string[]): boolean => isAnswerable({ kind: "stopped", step: run?.step ?? null, waits, settled: run?.settled === true });
  const planned = queue.items.flatMap((item): QueueStop[] => {
    const owner = itemOwner(item);
    const run = runOf(item);
    if (owner === null || run?.result === "running" || run?.result === "queued" || !canAct(run, (item.waits ?? []).map((wait) => wait.kind))) return [];
    return [{ repo: item.repo, github: item.github ?? run?.github ?? null, name: item.name, title: item.title ?? run?.title ?? null, reason: item.reason, run, owner, since: item.since ?? null, gaveUp: isGaveUpStop(item) }];
  });
  const stray = strayStops(queue)
    .filter((run) => canAct(run, []))
    .map((run): QueueStop => ({ repo: run.repo, github: run.github ?? null, name: `#${run.issue}`, title: run.title ?? null, reason: run.continue_problem ?? run.reason, run, owner: strayOwner(run, queue, nowMs), since: straySince(run), gaveUp: false }));
  return [...planned, ...stray];
}

/**
 * 会話へ対処を頼むことのある失敗。受け持つ者に依らず（計画とレフェリーの受け持ちも、期限を過ぎれば会話へ頼む。#1656）、頼むかと頼む先は failureStage で決める。
 * Issue の止まりは、nd ランタイムが Issue と PR の状態を読めて、止まった実行が済んでいない（settled が false）と分かったものだけ。
 * 実行が届いていない・読む前（再起動の直後など）・状態を送らない前の nd ランタイムは、閉じた Issue の古い止まりかもしれないので頼まない（#1307）
 */
export const queueFailures = (queue: SessionQueue, nowMs: number): QueueStop[] =>
  queueStops(queue, nowMs).filter(({ name, run }) => (run === null ? !name.startsWith("#") : NDF_UNFINISHED_RESULTS.has(run.result) && run.settled === false));

/** 失敗を受け持っている者と、その期限 */
export type StopHolder = { readonly by: "plan" | "referee" | Triager; readonly until: string };
type Triager = keyof typeof TRIAGE_WINDOW_MS;
/**
 * 失敗の段を決めるのに要る値。triager は今捌ける会話の役（無ければ null）、organizer はオーガナイザーの会話があるか（分からなければ true とする）、
 * asks は同じ失敗へ会話へ頼んだ時刻と役の並び（頼んだ順）、escalatedAt は人へ回した印の時刻、
 * disconnections は捌く会話のある PC の接続が切れていた間
 */
export type StopFacts = {
  readonly owner: StopOwner;
  readonly since: string | null;
  readonly triager: Triager | null;
  readonly organizer?: boolean;
  readonly asks: readonly FailureAsk[];
  readonly escalatedAt: string | null;
  readonly disconnections: readonly Disconnection[];
};

/**
 * 失敗の今の段（#1656。decisions.md の「期限を過ぎたとき」）。
 * held は受け持つ者がいる（期限まで人に出さず、頼みもしない）。ask は今会話へ頼む（first は初めの頼み・again は同じ会話へ頼み直す・organizer はオーガナイザーへ上げる）。
 * unhandled は段を尽くしても捌かれなかった（API が人へ回した印を書く）。disconnected は PC の接続が長く切れていて捌けなかった（同じく人へ出す。#3606）。escalated は人へ回した印がある。orphan は捌く会話が無い（セッションごとに再開を案内する）
 */
export type FailureStage =
  | { readonly kind: "held"; readonly holder: StopHolder }
  | { readonly kind: "ask"; readonly to: "first" | "again" | "organizer" }
  | { readonly kind: "unhandled" }
  | { readonly kind: "disconnected" }
  | { readonly kind: "escalated" }
  | { readonly kind: "orphan" };

const windowOf = (by: StopHolder["by"]): number => (by === "butler" ? TRIAGE_WINDOW_MS.butler : TRIAGE_WINDOW_MS.organizer);
const laterOf = (a: string | null, b: string): string => (a === null || b > a ? b : a);

/** 次に頼む段。頼みの数と、前に頼んだ会話の役で決める。尽くしたら unhandled */
function nextStage(asks: readonly FailureAsk[], organizer: boolean): FailureStage {
  if (asks.length === 0) return { kind: "ask", to: "first" };
  if (asks.length === 1) return { kind: "ask", to: "again" };
  const last = asks.at(-1)?.by ?? "organizer";
  return asks.length === 2 && last === "butler" && organizer ? { kind: "ask", to: "organizer" } : { kind: "unhandled" };
}

/**
 * 失敗の今の段。期限は、最後に頼んだ時刻と、失敗が今の形で初めて届いた時刻の遅い方から数える。計画とレフェリーの受け持ち（段 0）は、まだ頼んでいない間だけで、
 * 期限はオーガナイザーと同じ長さ。PC の接続が切れている間は進めない。期限を過ぎたら次の段へ頼み、捌く会話が無ければ orphan にする
 */
export function failureStage({ owner, since, triager, organizer = true, asks, escalatedAt, disconnections }: StopFacts, nowMs: number): FailureStage {
  if (isEscalated(since, escalatedAt)) return { kind: "escalated" };
  const last = asks.at(-1);
  const by: StopHolder["by"] | null = last !== undefined ? (last.by ?? "organizer") : owner === "conversation" ? null : owner;
  const start = last === undefined ? since : laterOf(since, last.at);
  if (by !== null && start !== null && (triager !== null || by === "plan" || by === "referee")) {
    const wait = triageWait(Date.parse(start), windowOf(by), disconnections, nowMs);
    if (wait.kind === "held") return { kind: "held", holder: { by, until: new Date(wait.untilMs).toISOString() } };
    if (wait.kind === "disconnected") return { kind: "disconnected" };
  }
  const next = nextStage(asks, organizer);
  return next.kind === "ask" && triager === null ? { kind: "orphan" } : next;
}

/** 失敗を今受け持っている者。いなければ null（人へ回した・段を尽くした・次の段へ頼む・捌く会話が無い） */
export function stopHolder(facts: StopFacts, nowMs: number): StopHolder | null {
  const stage = failureStage(facts, nowMs);
  return stage.kind === "held" ? stage.holder : null;
}

/** 人へ回した印が、今の失敗のものか。印の後に同じ理由でまた起きた失敗は、新しい失敗として捌き直す */
export const isEscalated = (since: string | null, escalatedAt: string | null): boolean => escalatedAt !== null && (since === null || escalatedAt >= since);

/** 会話への文とフロントの行に出す、何が止まったか。リポジトリが分からなければ名前から */
export const failureTitle = ({ repo, name, title }: Pick<QueueFailureFact, "repo" | "name" | "title">): string => `${repo === "-" ? "" : repo}${name}${title === null ? "" : ` ${title}`}`;

/** 理由が届いていないときに、理由の代わりに書く文 */
const NO_REASON = "失敗の理由は届いていません。実行の詳細を確認してください";
/** 失敗の理由の文。届いていなければ、その旨の文 */
export const failureReasonText = (reason: string | null): string => reason ?? NO_REASON;

/**
 * 止まった実行の記録がある所（#1307）。GitHub の owner/name が分かればそれ、無ければディレクトリの名前。どちらも分からなければ null で、
 * 文は、頼んだ会話のセッションのリポジトリだと書く。オーガナイザーが、どのリポジトリの `ndf run --status` を見ればよいかを知るため
 */
export const failurePlace = ({ repo, github }: Pick<QueueFailureFact, "repo" | "github">): string | null => github ?? (repo === "-" ? null : repo);
/** failurePlace が null のときに書く文 */
const SESSION_REPOSITORY = "このセッションのリポジトリ";

/**
 * 会話へ送る対処の依頼の文。フロントの「会話に対処を頼む」が送る日本語の文（apps/web の screens.approvals.detail.askText）と同じにする。
 * 同じ失敗（実行と理由の組）に 1 回だけ頼むのを、会話に送った文が同じかで見分ける
 */
export const askFixText = (fact: Pick<QueueFailureFact, "repo" | "github" | "name" | "title" | "reason">): string =>
  `「${failureTitle(fact)}」が止まっています。\n理由: ${failureReasonText(fact.reason)}\n記録: ${failurePlace(fact) ?? SESSION_REPOSITORY} の ndf run --status\n原因を調べて、人に問わずにオーガナイザーの権限で解決してください。取り返しのつかない操作（本番の資源の削除・本番へのマージなど）だけは、先に確認してください。`;

/**
 * API が自動で頼むときの文。対処の依頼の文の後ろに、人へ回すコマンドと期限を添える。digest は失敗の要約値、triager は頼む先の会話の役。
 * 同じ失敗への頼みかは isAskFixFor で見分ける（フロントから送った文も頼みに数える）
 */
export const autoAskFixText = (fact: Parameters<typeof askFixText>[0], digest: string, triager: Triager): string =>
  `${askFixText(fact)}\nフロントにはまだ出していません。人の判断か作業が必要なときだけ、次のコマンドで人へ回してください。${String(TRIAGE_WINDOW_MS[triager] / 60_000)} 分のうちに直らなければ、そのまま人へ出ます。\n- nd-approvals escalate-failure ${digest} --reason <人へ回す理由> --todo <人がすること>`;

/** 頼み直しの文（#1656）。前の頼みからの経過を 1 行目に足し、後ろは初めの自動の頼みの文と同じにする。minutes は前の頼みからの分 */
export const againAskFixText = (fact: Parameters<typeof askFixText>[0], digest: string, triager: Triager, minutes: number): string =>
  `${String(minutes)} 分前に頼みましたが、まだ直っていません。\n${autoAskFixText(fact, digest, triager)}`;

const ROLE_NAMES: Readonly<Record<Triager, string>> = { butler: "バトラー", organizer: "オーガナイザー" };

/** 経過の文。どの会話へいつ頼んだか（時刻は UTC の ISO 8601） */
export const askHistoryText = (asks: readonly FailureAsk[]): string => asks.map(({ at, by }) => `${at} に${by === undefined ? "会話" : ROLE_NAMES[by]}へ`).join("、");

/** オーガナイザーへ上げる文（#1656）。どの会話へいつ頼んだかを 1 行目に添え、後ろは自動の頼みの文と同じにする */
export const raiseAskFixText = (fact: Parameters<typeof askFixText>[0], digest: string, asks: readonly FailureAsk[]): string =>
  `${askHistoryText(asks)}頼みましたが、まだ直っていないので、オーガナイザーへ上げます。\n${autoAskFixText(fact, digest, "organizer")}`;

/** オーガナイザーへ上げたときに、前に頼んだバトラーの会話へ送る、手を止める知らせ（#1656）。1 つの失敗を 2 つの会話が並んで直さないため */
export const handOverText = (fact: Pick<QueueFailureFact, "repo" | "name" | "title">): string => `「${failureTitle(fact)}」の失敗はオーガナイザーへ移しました。手を止めてください。`;

/** 段を尽くしても捌かれなかった失敗で、人がすること（#1656） */
export const UNHANDLED_TODO = "失敗の理由と実行の詳細を読み、続きから実行するか、一覧から削除してください";

/** 会話への文が、この失敗への対処の依頼か。頼み直しと上げる文は、1 行目の後ろに対処の依頼の文が続く */
export function isAskFixFor(text: string, fact: Parameters<typeof askFixText>[0]): boolean {
  const ask = askFixText(fact);
  const body = text.startsWith(ask) ? text : text.slice(text.indexOf("\n") + 1);
  return body === ask || body.startsWith(`${ask}\n`);
}

/** 会話への文が、同じ Issue か項目の、理由を問わない対処の依頼か。理由が変わった続きを、前に頼んだ会話へ頼むのに使う */
export function isAskAbout(text: string, { repo, name }: Pick<QueueFailureFact, "repo" | "name">): boolean {
  const heads = [`「${repo}${name}`, `「${name}`];
  return [text, text.slice(text.indexOf("\n") + 1)].some((body) => heads.some((head) => body.startsWith(`${head} `) || body.startsWith(`${head}」`)) && body.includes("」が止まっています。\n"));
}

import { isAnswerable } from "./answerable.ts";
import { NDF_UNFINISHED_RESULTS } from "./ndf-run.ts";
import type { QueueItem, QueueRun, SessionQueue } from "./rows/local.ts";
import { TRIAGE_WINDOW_MS } from "./triage-window.ts";

// キューの失敗を、まずだれが受け持つかを決める（#1084・#1330・#1507。docs/nd-factory/detail/decisions.md の「キューの失敗を会話へ自動で頼む」）。
// 失敗は種類によらず、初めは人に出さない。計画・レフェリー・会話（バトラーか、いなければオーガナイザー）が受け持ち、人へ回したもの・期限を過ぎたもの・
// 捌く会話が無いものだけを人に出す。API が頼むかを決めるのと、画面が人に出すかを決めるのが、同じ見分け方と同じ文を使う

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

/** 計画に載っていない実行が、止まったまま残っているものか。人が止めた実行とセッションの停止で止めた実行は含まない */
export const isStrayStop = (run: Pick<QueueRun, "result" | "interrupted">): boolean => (run.result === "stopped" || run.result === "lost") && run.interrupted !== true;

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
 * 会話へ対処を頼む失敗。会話が受け持つもののうち、Issue の止まりは、nd ランタイムが Issue と PR の状態を読めて、止まった実行が済んでいない（settled が false）と
 * 分かったものだけ。実行が届いていない・読む前（再起動の直後など）・状態を送らない前の nd ランタイムは、閉じた Issue の古い止まりかもしれないので頼まない（#1307）
 */
export const queueFailures = (queue: SessionQueue, nowMs: number): QueueStop[] =>
  queueStops(queue, nowMs).filter(({ owner, name, run }) => owner === "conversation" && (run === null ? !name.startsWith("#") : NDF_UNFINISHED_RESULTS.has(run.result) && run.settled === false));

/** 失敗を受け持っている者と、その期限 */
export type StopHolder = { readonly by: "plan" | "referee" | Triager; readonly until: string };
type Triager = keyof typeof TRIAGE_WINDOW_MS;
/** 失敗の受け持ちを決めるのに要る値。triager は今捌ける会話の役（無ければ null）、asked は会話へ頼んだ時刻と役、escalatedAt は人へ回した時刻 */
export type StopFacts = { readonly owner: StopOwner; readonly since: string | null; readonly triager: Triager | null; readonly asked: { readonly at: string; readonly by?: Triager | undefined } | null; readonly escalatedAt: string | null };

/**
 * 失敗を今受け持っている者。いれば人に出さない。null は人に出すもので、捌く者が人へ回した・期限を過ぎた・捌く会話が無いのどれか。
 * 期限は、会話へ頼んだ時刻と、失敗が今の形で初めて届いた時刻の遅い方から数える。どちらも分からなければ、待たせずに出す
 */
export function stopHolder({ owner, since, triager, asked, escalatedAt }: StopFacts, nowMs: number): StopHolder | null {
  if (isEscalated(since, escalatedAt) || (owner === "conversation" && triager === null)) return null;
  const start = [since, asked?.at ?? null].reduce<string | null>((last, at) => (last === null || (at !== null && at > last) ? at : last), null);
  if (start === null) return null;
  const by = owner === "conversation" ? (asked?.by ?? triager ?? "organizer") : owner;
  const untilMs = Date.parse(start) + (by === "butler" ? TRIAGE_WINDOW_MS.butler : TRIAGE_WINDOW_MS.organizer);
  return nowMs < untilMs ? { by, until: new Date(untilMs).toISOString() } : null;
}

/** 人へ回した印が、今の失敗のものか。印の後に同じ理由でまた起きた失敗は、新しい失敗として捌き直す */
export const isEscalated = (since: string | null, escalatedAt: string | null): boolean => escalatedAt !== null && (since === null || escalatedAt >= since);

/** 会話への文と画面の行に出す、何が止まったか。リポジトリが分からなければ名前から */
export const failureTitle = ({ repo, name, title }: Pick<QueueFailureFact, "repo" | "name" | "title">): string => `${repo === "-" ? "" : repo}${name}${title === null ? "" : ` ${title}`}`;

/** 理由が届いていないときに、理由の代わりに書く文 */
const NO_REASON = "失敗の理由は届いていません。実行の詳細を確認してください";

/**
 * 止まった実行の記録がある所（#1307）。GitHub の owner/name が分かればそれ、無ければディレクトリの名前。どちらも分からなければ null で、
 * 文は、頼んだ会話のセッションのリポジトリだと書く。オーガナイザーが、どのリポジトリの `ndf run --status` を見ればよいかを知るため
 */
export const failurePlace = ({ repo, github }: Pick<QueueFailureFact, "repo" | "github">): string | null => github ?? (repo === "-" ? null : repo);
/** failurePlace が null のときに書く文 */
const SESSION_REPOSITORY = "このセッションのリポジトリ";

/**
 * 会話へ送る対処の依頼の文。画面の「会話に対処を頼む」が送る日本語の文（apps/web の screens.approvals.detail.askText）と同じにする。
 * 同じ失敗（実行と理由の組）に 1 回だけ頼むのを、会話に送った文が同じかで見分ける
 */
export const askFixText = (fact: Pick<QueueFailureFact, "repo" | "github" | "name" | "title" | "reason">): string =>
  `「${failureTitle(fact)}」が止まっています。\n理由: ${fact.reason ?? NO_REASON}\n記録: ${failurePlace(fact) ?? SESSION_REPOSITORY} の ndf run --status\n原因を調べて、人に問わずにオーガナイザーの権限で解決してください。取り返しのつかない操作（本番の資源の削除・本番へのマージなど）だけは、先に確認してください。`;

/**
 * API が自動で頼むときの文。対処の依頼の文の後ろに、人へ回すコマンドと期限を添える。digest は失敗の要約値、triager は頼む先の会話の役。
 * 同じ失敗への頼みかは isAskFixFor で見分ける（画面から送った文も頼みに数える）
 */
export const autoAskFixText = (fact: Parameters<typeof askFixText>[0], digest: string, triager: Triager): string =>
  `${askFixText(fact)}\n画面にはまだ出していません。人の判断か作業が必要なときだけ、次のコマンドで人へ回してください。${String(TRIAGE_WINDOW_MS[triager] / 60_000)} 分のうちに直らなければ、そのまま人へ出ます。\n- nd-approvals escalate-failure ${digest} --reason <人へ回す理由> --todo <人がすること>`;

/** 会話への文が、この失敗への対処の依頼か */
export const isAskFixFor = (text: string, fact: Parameters<typeof askFixText>[0]): boolean => text === askFixText(fact) || text.startsWith(`${askFixText(fact)}\n`);

/** 会話への文が、同じ Issue か項目の、理由を問わない対処の依頼か。理由が変わった続きを、前に頼んだ会話へ頼むのに使う */
export const isAskAbout = (text: string, { repo, name }: Pick<QueueFailureFact, "repo" | "name">): boolean => [`「${repo}${name}`, `「${name}`].some((head) => text.startsWith(`${head} `) || text.startsWith(`${head}」`)) && text.includes("」が止まっています。\n");

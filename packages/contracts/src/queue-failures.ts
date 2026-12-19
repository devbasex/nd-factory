import { isAnswerable } from "./answerable.ts";
import { NDF_UNFINISHED_RESULTS } from "./ndf-run.ts";
import type { QueueItem, QueueRun, SessionQueue } from "./rows/local.ts";

// 会話（オーガナイザー）へ対処を頼む止まりを決める（#1084・#1330。docs/nd-factory/detail/decisions.md の「キューの失敗を会話へ自動で頼む」）。
// 止まりの対処はレフェリー（`ndf supervisor` と判断の AI）が持ち、会話へ頼むのは、レフェリーが同じ止まりを 2 回捌いても直らずに上げたものだけにする。
// API が頼むかを決めるのと、画面が頼んだ止まりを人に出さないのが、同じ見分け方と同じ文を使う

/** レフェリーがオーガナイザーへ上げた項目の結果（`ndf supervisor --status`。devbasex/ai-plugins#6488） */
const ESCALATED_RESULT = "escalated";
/**
 * 上げた項目のうち、直らなかった止まりの理由の頭。決められなかった `decide:` の行も同じ結果で上がるが、そちらは `ndf ask` の質問として届くので頼まない。
 * NDF は種類を項目に載せず、理由の文で分けるので、ここで頭の文を照らす
 */
const GAVE_UP_REASON = "止まりが直らない";
/** レフェリーが捌いている止まりの結果。会話へ頼まず、人にも出さない（進捗のパネルで読める） */
const REFEREE_HELD_RESULT = "stuck";

/** レフェリーが同じ止まりを 2 回捌いても直らず、オーガナイザーへ上げた項目か */
export const isGaveUpStop = (item: Pick<QueueItem, "kind" | "result" | "reason">): boolean => item.kind === "issue" && item.result === ESCALATED_RESULT && (item.reason ?? "").startsWith(GAVE_UP_REASON);
/** レフェリーが捌いている止まりの項目か（まだ上げていない） */
export const isRefereeHeld = (item: Pick<QueueItem, "kind" | "result">): boolean => item.kind === "issue" && item.result === REFEREE_HELD_RESULT;

/**
 * 失敗 1 つ。repo はリポジトリのディレクトリの名前（キューに無い実行で分からなければ `-`）。github はそのリポジトリの GitHub の owner/name で、
 * nd ランタイムが送らなければ null。run は実行で、無ければ null
 */
export type QueueFailureFact = { readonly repo: string; readonly github: string | null; readonly name: string; readonly title: string | null; readonly reason: string | null; readonly run: QueueRun | null };

/**
 * 止まりが済んでいないと分かっているか。nd ランタイムが Issue と PR の状態を読めて、止まった実行（NDF_UNFINISHED_RESULTS）が済んでいない（settled が false）と
 * 分かったときだけ真。実行が届いていない・読む前（再起動の直後など）・状態を送らない前の nd ランタイムは、閉じた Issue の古い止まりかもしれないので偽（#1307）
 */
const isOpenStop = (run: QueueRun | null): run is QueueRun => run !== null && NDF_UNFINISHED_RESULTS.has(run.result) && run.settled === false;

/**
 * 会話へ対処を頼む止まり。レフェリーが直せずに上げた Issue のうち、済んでいないと分かっていて、人が手を打てるもの（isAnswerable）だけ。
 * レフェリーが捌いている止まり・キューに無い実行・認証切れ・同じ失敗の繰り返しは頼まない（進捗のパネルと「承認待ち・問い合わせ」で読める）
 */
export function queueFailures(queue: SessionQueue): QueueFailureFact[] {
  const issueOf = (name: string): number | null => (/^#\d+$/.test(name) ? Number(name.slice(1)) : null);
  const runOf = (repo: string, name: string): QueueRun | null => queue.runs.find((run) => run.issue === issueOf(name) && run.repo === repo) ?? null;
  return queue.items.flatMap((item): QueueFailureFact[] => {
    if (!isGaveUpStop(item)) return [];
    const run = runOf(item.repo, item.name);
    if (!isOpenStop(run)) return [];
    const waits = (item.waits ?? []).map((wait) => wait.kind);
    if (!isAnswerable({ kind: "stopped", step: run.step, waits, settled: false })) return [];
    return [{ repo: item.repo, github: item.github ?? run.github ?? null, name: item.name, title: item.title ?? run.title ?? null, reason: item.reason, run }];
  });
}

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

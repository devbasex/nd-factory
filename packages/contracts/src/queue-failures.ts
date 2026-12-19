import { isAnswerable } from "./answerable.ts";
import { NDF_UNFINISHED_RESULTS } from "./ndf-run.ts";
import type { QueueRun, SessionQueue } from "./rows/local.ts";

// キューの失敗を、人に聞かずにそのセッションの会話へ対処を頼む（#1084。docs/nd-factory/detail/decisions.md の「キューの失敗を会話へ自動で頼む」）。
// API が頼むかを決めるのと、画面が「承認待ち・問い合わせ」に出すかを決めるのが、同じ失敗の見分け方と同じ文を使う

/** キューの項目（`ndf supervisor --status`）の、失敗の結果。画面の進捗のパネルの「失敗」の組と同じ */
const FAILED_ITEM_RESULTS: ReadonlySet<string> = new Set(["stuck", "repeated", "auth_stopped"]);
/** 実行（`ndf run --status`）の、失敗の結果 */
const FAILED_RUN_RESULT = "stopped";
/** 止まった Issue の続きが流れ始めた実行の結果。キューの行より先に変わる */
const RESUMED_RUN_RESULTS: ReadonlySet<string> = new Set(["running", "queued"]);

/**
 * 失敗 1 つ。repo はリポジトリのディレクトリの名前（キューに無い実行で分からなければ `-`）。github はそのリポジトリの GitHub の owner/name で、
 * nd ランタイムが送らなければ null。run は実行で、無ければ null
 */
export type QueueFailureFact = { readonly repo: string; readonly github: string | null; readonly name: string; readonly title: string | null; readonly reason: string | null; readonly run: QueueRun | null };

/**
 * 止まった実行を、済んだものとして扱うか。止まった実行（NDF_UNFINISHED_RESULTS）は、nd ランタイムが Issue と PR の状態を読めて、済んでいないと
 * 分かったときだけ済んでいないとする。読む前（再起動の直後など）と、状態を送らない前の nd ランタイムの実行は、分からないので頼まない（#1307）
 */
const isSettledOrUnknown = (run: QueueRun | null): boolean => run !== null && NDF_UNFINISHED_RESULTS.has(run.result) && run.settled !== false;

/**
 * キューの失敗のうち、人が手を打てるもの（isAnswerable）。済んだもの・待てば進むもの・他のマシンの受け持ち・続きが流れ始めたものは除く。
 * 途中で中断した実行（セッションの停止・プロセスが消えた）は失敗でないので含めない
 */
export function queueFailures(queue: SessionQueue): QueueFailureFact[] {
  const issueOf = (name: string): number | null => (/^#\d+$/.test(name) ? Number(name.slice(1)) : null);
  const runOf = (repo: string, name: string): QueueRun | null => queue.runs.find((run) => run.issue === issueOf(name) && run.repo === repo) ?? null;
  const fromItems = queue.items.flatMap((item): QueueFailureFact[] => {
    const run = item.kind === "issue" ? runOf(item.repo, item.name) : null;
    if (!FAILED_ITEM_RESULTS.has(item.result) || RESUMED_RUN_RESULTS.has(run?.result ?? "")) return [];
    const waits = (item.waits ?? []).map((wait) => wait.kind);
    if (!isAnswerable({ kind: "stopped", step: run?.step ?? null, waits, settled: isSettledOrUnknown(run) })) return [];
    return [{ repo: item.repo, github: item.github ?? run?.github ?? null, name: item.name, title: item.title ?? run?.title ?? null, reason: item.reason, run }];
  });
  const listed = new Set(queue.items.map((item) => `${item.repo}/${item.name}`));
  const fromRuns = queue.runs.flatMap((run): QueueFailureFact[] => {
    if (listed.has(`${run.repo}/#${run.issue}`) || run.result !== FAILED_RUN_RESULT) return [];
    if (!isAnswerable({ kind: "stopped", step: run.step, waits: [], settled: isSettledOrUnknown(run) })) return [];
    return [{ repo: run.repo, github: run.github ?? null, name: `#${run.issue}`, title: run.title ?? null, reason: run.continue_problem ?? run.reason, run }];
  });
  return [...fromItems, ...fromRuns];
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

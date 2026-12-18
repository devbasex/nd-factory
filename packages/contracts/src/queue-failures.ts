import { isAnswerable } from "./answerable.ts";
import type { QueueRun, SessionQueue } from "./rows/local.ts";

// キューの失敗を、人に聞かずにそのセッションの会話へ対処を頼む（#1084。docs/nd-factory/detail/decisions.md の「キューの失敗を会話へ自動で頼む」）。
// API が頼むかを決めるのと、画面が「承認待ち・問い合わせ」に出すかを決めるのが、同じ失敗の見分け方と同じ文を使う

/** キューの項目（`ndf supervisor --status`）の、失敗の結果。画面の進捗のパネルの「失敗」の組と同じ */
const FAILED_ITEM_RESULTS: ReadonlySet<string> = new Set(["stuck", "repeated", "auth_stopped"]);
/** 実行（`ndf run --status`）の、失敗の結果 */
const FAILED_RUN_RESULT = "stopped";
/** 止まった Issue の続きが流れ始めた実行の結果。キューの行より先に変わる */
const RESUMED_RUN_RESULTS: ReadonlySet<string> = new Set(["running", "queued"]);

/** 失敗 1 つ。repo はリポジトリのディレクトリの名前（キューに無い実行で分からなければ `-`）。run は実行で、無ければ null */
export type QueueFailureFact = { readonly repo: string; readonly name: string; readonly title: string | null; readonly reason: string | null; readonly run: QueueRun | null };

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
    if (!isAnswerable({ kind: "stopped", step: run?.step ?? null, waits, settled: run?.settled === true })) return [];
    return [{ repo: item.repo, name: item.name, title: item.title ?? run?.title ?? null, reason: item.reason, run }];
  });
  const listed = new Set(queue.items.map((item) => `${item.repo}/${item.name}`));
  const fromRuns = queue.runs.flatMap((run): QueueFailureFact[] => {
    if (listed.has(`${run.repo}/#${run.issue}`) || run.result !== FAILED_RUN_RESULT) return [];
    if (!isAnswerable({ kind: "stopped", step: run.step, waits: [], settled: run.settled === true })) return [];
    return [{ repo: run.repo, name: `#${run.issue}`, title: run.title ?? null, reason: run.continue_problem ?? run.reason, run }];
  });
  return [...fromItems, ...fromRuns];
}

/** 会話への文と画面の行に出す、何が止まったか。リポジトリが分からなければ名前から */
export const failureTitle = ({ repo, name, title }: Pick<QueueFailureFact, "repo" | "name" | "title">): string => `${repo === "-" ? "" : repo}${name}${title === null ? "" : ` ${title}`}`;

/** 理由が届いていないときに、理由の代わりに書く文 */
const NO_REASON = "失敗の理由は届いていません。実行の詳細を確認してください";

/**
 * 会話へ送る対処の依頼の文。画面の「会話に対処を頼む」が送る日本語の文（apps/web の screens.approvals.detail.askText）と同じにする。
 * 同じ失敗（実行と理由の組）に 1 回だけ頼むのを、会話に送った文が同じかで見分ける
 */
export const askFixText = (fact: Pick<QueueFailureFact, "repo" | "name" | "title" | "reason">): string =>
  `「${failureTitle(fact)}」が止まっています。\n理由: ${fact.reason ?? NO_REASON}\n原因を調べて、人に問わずに開発役の権限で解決してください。取り返しのつかない操作（本番の資源の削除・本番へのマージなど）だけは、先に確認してください。`;

import type { SessionQueue } from "@nd-factory/contracts/rows/local";
import { type SubProblem, type SubProblemCode, subProblemCode } from "@nd-factory/contracts/rows/local/sub-patrols";
import type { RefusalNotice, RefusalNotices } from "./refusal-notices.ts";

// サブリポジトリを取得か計画へ加えられない理由を、セッションの会話へ知らせる（docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」、#3684）。
// 理由は session.sh が残し（parts/shared/sub-problems.sh）、キューと一緒に読む（session-queues.ts）。フロントには、キューの項目 sub_problems で出す

/** 会話へ出してよい理由のコード */
export const SUB_PROBLEM_REASONS = subProblemCode.options.map((code) => ({ code }));

type Wording = { readonly fact: (repository: string) => string; readonly next: string };
const CHOOSE_PATROL = "巡回の値を書く Pull Request を、利用者にマージしてもらってください。無ければ、プロジェクトの設定のリポジトリの「巡回」で値を選ぶと作れます";
const WORDINGS: Readonly<Record<SubProblemCode, Wording>> = {
  clone_failed: { fact: (repo) => `サブリポジトリ ${repo} を取得できませんでした`, next: "連携した GitHub のアカウントがそのリポジトリを読めるかを確かめ、利用者にセッションの再起動を頼んでください" },
  patrols_unread: { fact: (repo) => `メインのリポジトリの巡回の設定（queue.sub_patrols）を読めないので、サブリポジトリ ${repo} を計画へ加えていません`, next: "メインのリポジトリの .ndf/settings.json を、読める形に直してください" },
  patrol_unset: { fact: (repo) => `サブリポジトリ ${repo} は、巡回の値がまだ無いので、計画へ加えていません`, next: CHOOSE_PATROL },
  leave_failed: { fact: (repo) => `サブリポジトリ ${repo} は、巡回の値がまだ無いのに、計画から外せませんでした`, next: CHOOSE_PATROL },
  issue_authors_open: { fact: (repo) => `サブリポジトリ ${repo} は、だれの Issue でも流す設定の公開リポジトリなので、計画へ加えていません`, next: "そのリポジトリの .ndf/release.json の queue.authors を、all でない値に直してください" },
  join_failed: { fact: (repo) => `サブリポジトリ ${repo} を計画へ加えられませんでした`, next: "/work/.nd/join.log で原因を確かめて直してください。直れば、5 分ごとの見直しで加わります" },
};

/** 起きた時刻を中身に入れ、直った後にまた起きたら、もう一度知らせる */
const noticeOf = (sessionId: string, problem: SubProblem): RefusalNotice => {
  const { fact, next } = WORDINGS[problem.code];
  return { sessionId, content: JSON.stringify(problem), answer: { result: "held", reason: problem.code, next: "unblock" }, wording: { fact: fact(problem.repository), next } };
};

/** 読めたキューにある理由を、1 つずつ会話へ知らせる。もう知らせたものは、知らせる部品が省く */
export async function tellSubProblems(queues: ReadonlyMap<string, SessionQueue | null>, tell: RefusalNotices["tell"]): Promise<void> {
  for (const [sessionId, queue] of queues) for (const problem of queue?.sub_problems ?? []) await tell(noticeOf(sessionId, problem));
}

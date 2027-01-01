import { z } from "zod";
import type { CiWaitingOn, PullNow } from "./answerable.ts";

// Pull Request の CI の状態の読み方（docs/nd-factory/detail/decisions.md の「人が今答えられるものだけを出す」）。
// API とコンテナの中の `nd-approvals` が同じものを使う

// 承認のチェック（docs/nd-factory/detail/decisions.md の「承認のないマージを GitHub で止める」）の名前。利用者は、この名前をブランチの必須のチェックにする
export const MERGE_CHECK_CONTEXT = "nd-factory/approval";

/** GraphQL で、先頭のコミットから読む項目。チェックは状態ごとの件数で読むので、100 件を超えてもページをまたがない */
export const PULL_CI_FIELDS = `status { context(name: "${MERGE_CHECK_CONTEXT}") { state } } statusCheckRollup { state contexts { totalCount checkRunCountsByState { state count } statusContextCountsByState { state count } } }`;

// 状態ごとの件数。1 件も無い種類を、GitHub は null で返しうる
const counts = z.array(z.object({ state: z.string(), count: z.int() })).nullish();
const commitChecks = z.object({
  status: z.object({ context: z.object({ state: z.string() }).nullish() }).nullish(),
  statusCheckRollup: z.object({ state: z.string(), contexts: z.object({ totalCount: z.int(), checkRunCountsByState: counts, statusContextCountsByState: counts }) }).nullable(),
});

const CI_STATES: Readonly<Record<string, PullNow["ci"]>> = { SUCCESS: "success", FAILURE: "failure", ERROR: "failure", PENDING: "pending", EXPECTED: "pending" };
/** 済んだと数えるチェックの状態。GitHub と同じく、スキップも成功に数える */
const DONE: ReadonlySet<string> = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

type Rollup = NonNullable<z.infer<typeof commitChecks>["statusCheckRollup"]>;
/** 承認のチェック（own。付いていなければ undefined）のほかのチェックの件数と、そのうち済んだと数えられた件数。承認のチェックが済んでいるときは使わない */
function othersOf({ contexts }: Rollup, own: string | undefined): { readonly total: number; readonly done: number } {
  const states = [...(contexts.checkRunCountsByState ?? []), ...(contexts.statusContextCountsByState ?? [])];
  return { total: contexts.totalCount - (own === undefined ? 0 : 1), done: states.reduce((sum, { state, count }) => sum + (DONE.has(state) ? count : 0), 0) };
}

/**
 * 先頭のコミットの応答（PULL_CI_FIELDS）から決める CI の状態。形が違えば null。
 * 承認のチェックは、人の承認を待つ間は待ちのままなので数えない。数えると、承認を求めるまで済まず、済むまで承認を求められない（#3671）
 */
export function pullCiOf(commit: unknown): PullNow["ci"] | null {
  const parsed = commitChecks.safeParse(commit).data;
  if (parsed === undefined) return null;
  const { status, statusCheckRollup: rollup } = parsed;
  if (rollup === null) return "none";
  const own = status?.context?.state;
  const others = othersOf(rollup, own);
  if (others.total === 0) return "none";
  const ci = CI_STATES[rollup.state] ?? "none";
  if (ci !== "pending" || own === undefined || DONE.has(own)) return ci;
  // 承認のチェックが待ちなので、まとめた状態は使えない。ほかの全部が済んだと数えられたときだけ成功にする
  return others.done === others.total ? "success" : "pending";
}

/**
 * 同じ応答から読む、CI が待っている相手。GitHub がまとめた状態が待ちでないか、形が違えば null。
 * pullCiOf の結果を使わず件数から決めるので、pullCiOf が誤って待ちと言っても、承認のチェックだけを待つ形（#3671）を見分けられる。
 * ほかのチェックに、済んだと数えられないもの（落ちた・読めなかった）があれば others とする
 */
export function ciWaitingOn(commit: unknown): CiWaitingOn | null {
  const { status, statusCheckRollup: rollup } = commitChecks.safeParse(commit).data ?? {};
  if (rollup === undefined || rollup === null || CI_STATES[rollup.state] !== "pending") return null;
  const own = status?.context?.state;
  if (own === undefined || DONE.has(own)) return "others";
  const others = othersOf(rollup, own);
  return others.done === others.total ? "own" : "others";
}

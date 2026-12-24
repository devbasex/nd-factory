import type { ListRow } from "../../app/operations.ts";
import { isAboutIssue, sameRepository } from "./session-place.ts";
import { githubOfEntry, type QueueEntry } from "./queue-view.ts";

// 進捗の行と実行の詳細の「判断待ち」を、承認の行（approvals.list）と照らして分ける（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」。#2095）。
// 計画の行と `ndf run` の記録は、承認が済んでも続きを流すまで前の理由のままなので、人が答えるものがあるかは承認の行だけで決める

type ApprovalRow = ListRow<"approvals.list">;
type Known = Parameters<typeof githubOfEntry>[1];

/**
 * 行の Issue かリリースの承認と質問の今。open は本人が今答えられる行がある、triaging は人へ出る前に先に捌いている者がいる、
 * answered は答えを受けて続きを待つ、unknown は行が無いか、今は答えられず、わけが分からない
 */
export type AskNow = { kind: "open"; row: ApprovalRow } | { kind: "triaging"; by: NonNullable<ApprovalRow["triaged_by"]> } | { kind: "answered" } | { kind: "unknown" };

/** 本人が今答えられる行か。前の版が端末に残した写しは answerable を持たないので、偽と分かるものだけを外す */
export const isOpenAsk = (row: ApprovalRow): boolean => row.answerable !== false;

/** リリースの承認の区分。Issue を持たないので、待っている実行のリポジトリで結ぶ */
const RELEASE_GATES: ReadonlySet<ApprovalRow["gate"]> = new Set(["release", "release_pull"]);

/**
 * 行の承認と質問の今。待つものが無い行は null。asks はこの会話で待っている依頼（今は答えられないものも含む）。
 * 行のリポジトリの owner/name が決まらなければ結ばない（短い名前だけで比べると、持ち主の違う同じ名前のリポジトリに当たる）。確認の Issue の行では、行に出ない（isShown が偽の）元の Issue の検証依頼も見る
 */
export function askNow(entry: QueueEntry, asks: readonly ApprovalRow[], known: Known, isShown: (repo: string, issue: number) => boolean): AskNow | null {
  const { issue, group } = entry;
  const repo = githubOfEntry(entry, known);
  const own = asks.filter((row) => (issue !== null ? isAboutIssue(row, repo, issue) : entry.release && RELEASE_GATES.has(row.gate) && repo !== null && sameRepository(row.place?.repository, repo)));
  const origins = (entry.verifies ?? []).filter((n) => !isShown(entry.repo, n));
  const open = own.find(isOpenAsk) ?? asks.find((row) => row.gate === "verify" && isOpenAsk(row) && origins.some((n) => isAboutIssue(row, repo, n)));
  if (open !== undefined) return { kind: "open", row: open };
  if (group === "answered") return { kind: "answered" };
  if (group !== "asking") return null;
  const by = own.find((row) => row.triaged_by != null)?.triaged_by;
  return by == null ? { kind: "unknown" } : { kind: "triaging", by };
}

/** `ndf run` の記録の、承認を待つ理由（「本番へのマージの承認を待っている」）。後ろにコロンで場所が付くことがある */
const WAITS_APPROVAL = /の承認を待っている(?::.*)?$/s;
/** 答える所が GitHub の上にある理由。承認の行に出ないので、消すと何を待つかが分からなくなる */
const ON_GITHUB = /^GitHub で人が/;

/** 承認の行と照らした後の行。答えられる行が無ければ、状態の語を替え、人へ問う形の理由を外す。失敗などほかの理由は変えない */
export function askedEntry(entry: QueueEntry, ask: AskNow | null): QueueEntry {
  if (ask === null) return entry;
  const unasked = ask.kind === "triaging" || ask.kind === "unknown";
  // 計画の asking の理由は、人へ問う文（「本番へのマージを承認するか」）そのもの
  const isStale = entry.reason !== null && (WAITS_APPROVAL.test(entry.reason) || (unasked && entry.planned && !ON_GITHUB.test(entry.reason)));
  const reason = isStale ? null : entry.reason;
  if (!unasked) return { ...entry, reason };
  return { ...entry, reason, state: { key: ask.kind === "triaging" ? `local.queue.holder.${ask.by}` : "local.queue.result.continuing" } };
}

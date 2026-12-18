import { sameHead } from "@nd-factory/contracts/answerable";
import { answerCodec, answerKey, approvalCodec, type ApprovalGate, type ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import type { CommitStatus, GithubApp } from "../projects/github-app.ts";
import { load, parsed, projectPk } from "../projects/rows.ts";
import { registeredOf, repositoryOf } from "./answerable.ts";
import { readMaterial } from "./material.ts";

// 承認のないマージを GitHub で止める（docs/nd-factory/detail/decisions.md の「承認のないマージを GitHub で止める」、#258）。
// Pull Request の今の先頭に、承認のチェックを付ける。承認が要るかは、その PR の本番へのマージの依頼（人を待った記録）の有無で決め、
// 承認が済んだかは、人が承認と答えた依頼の資料の先頭で決める

/** 本番へ出す承認の区分。この依頼が 1 つでもある PR は、人の承認が要る */
const MERGE_GATES: ReadonlySet<ApprovalGate> = new Set(["merge", "release_pull"]);

/** チェックを決める材料にする依頼 1 つ。approved_head は、人が承認したときの資料の先頭。承認していなければ null */
export type MergeRequest = { readonly gate: ApprovalGate; readonly approved_head: string | null };

export type MergeCheck = CommitStatus & { readonly reason: "not_required" | "approved" | "waiting" };

/**
 * PR の今の先頭に付けるチェック。本番へ出す承認の依頼が無ければ成功、あれば、人が今の先頭で承認したときだけ成功にする。
 * 承認の後にコミットが足された先頭は、承認した先頭と違うので成功にしない。資料が先頭を持たない承認も、どの中身を承認したかが分からないので成功にしない
 */
export function mergeCheckOf(requests: readonly MergeRequest[], head: string): MergeCheck {
  const needed = requests.filter((r) => MERGE_GATES.has(r.gate));
  if (needed.length === 0) return { state: "success", reason: "not_required", description: "人の承認は要らない" };
  if (needed.some((r) => r.approved_head !== null && sameHead(r.approved_head, head))) return { state: "success", reason: "approved", description: "人がこの先頭を承認した" };
  return { state: "pending", reason: "waiting", description: "人の承認を待っている" };
}

/** 依頼の行だけを読む。同じ区切りの答えの行（APPROVAL#<依頼>#ANSWER#…）は飛ばす */
async function approvalsOf(db: Db, projectId: string): Promise<ApprovalRow[]> {
  const out: ApprovalRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("decisions", { partition: { column: "pk", value: projectPk(projectId) }, sort: { column: "sk", op: "begins_with", value: "APPROVAL#" } }, { consistent: true, startKey });
    out.push(...page.items.filter((raw) => !String(raw["sk"]).slice("APPROVAL#".length).includes("#")).map((raw) => parsed(approvalCodec, raw).row));
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

/** 依頼を、チェックの材料にする。人が承認と答えた依頼だけが、資料の先頭を承認した先頭として持つ */
async function mergeRequestOf(db: Db, row: ApprovalRow): Promise<MergeRequest> {
  const { project_id, approval_id, answer_id } = row;
  if (row.state !== "answered" || answer_id === undefined) return { gate: row.gate, approved_head: null };
  const answer = await load(db, answerCodec, answerKey({ project_id, parent_id: approval_id, answer_id }), "decisions");
  if (answer?.row.word !== "approved" || answer.row.answered_by.kind !== "human") return { gate: row.gate, approved_head: null };
  return { gate: row.gate, approved_head: (await readMaterial(db, approval_id)).merge?.head ?? null };
}

/**
 * プロジェクトのリポジトリの PR の今の先頭に、承認のチェックを付ける。付けたチェックを返す。
 * GitHub App が無い・リポジトリを登録していない・PR を読めない・App にチェックを付ける権限が無いときは付けずに null を返す
 */
export async function syncMergeCheck(github: GithubApp | null, db: Db, projectId: string, repository: string, pr: number): Promise<MergeCheck | null> {
  const registered = github === null ? null : await registeredOf(db, projectId, repository);
  if (github === null || registered === null) return null;
  const { installation_id: installation, github_repo: name } = registered.row;
  const now = await github.pullRequest(installation, name, pr);
  if (now === null || now === "unreadable") return null;
  const requests = (await approvalsOf(db, projectId)).filter((row) => row.pr === pr && repositoryOf(row)?.toLowerCase() === name.toLowerCase() && MERGE_GATES.has(row.gate));
  const check = mergeCheckOf(await Promise.all(requests.map((row) => mergeRequestOf(db, row))), now.head_sha);
  const { reason: _reason, ...status } = check;
  return (await github.commitStatus(installation, name, now.head_sha, status)) === "set" ? check : null;
}

/** 依頼が本番へ出す承認の PR を持てば、チェックを付け直す。付けられなくても依頼の流れは止めない（利用者がチェックを必須にしていれば、マージが止まる側に倒れる） */
export async function syncMergeCheckOf(github: GithubApp | null, db: Db, row: Pick<ApprovalRow, "project_id" | "approval_id" | "gate" | "pr" | "origin" | "issue">, log: Logger): Promise<void> {
  const repository = repositoryOf(row);
  if (row.pr === undefined || repository === undefined || !MERGE_GATES.has(row.gate)) return;
  try {
    await syncMergeCheck(github, db, row.project_id, repository, row.pr);
  } catch (error) {
    log.warn("承認のチェックを付けられない", { approval_id: row.approval_id, error: error instanceof Error ? error.name : "unknown" });
  }
}

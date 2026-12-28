import { sameHead } from "@nd-factory/contracts/answerable";
import type { ApprovalGate, ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { Db } from "@nd-factory/core/db";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import type { CommitStatus, CommitStatusRefusal, GithubApp } from "../projects/github-app.ts";
import { registeredOf, repositoryOf } from "./answerable.ts";
import { readMaterial } from "./material.ts";
import { approvalsOf, humanApprovalOf } from "./waiting.ts";

// 承認のないマージを GitHub で止める（docs/nd-factory/detail/decisions.md の「承認のないマージを GitHub で止める」、#258）。
// Pull Request の今の先頭に、承認のチェックを付ける。承認が要るかは、その PR の本番へのマージの依頼（人を待った記録）の有無で決め、
// 承認が済んだかは、人が承認と答えた依頼の資料の先頭で決める

/** 本番へ出す承認の区分。この依頼が 1 つでもある PR は、人の承認が要る */
const MERGE_GATES: ReadonlySet<ApprovalGate> = new Set(["merge", "release_pull"]);

/** チェックを決める材料にする依頼 1 つ。approved_head は、人が承認したときの資料の先頭。承認していなければ null */
type MergeRequest = { readonly gate: ApprovalGate; readonly approved_head: string | null };

export type MergeCheck = CommitStatus & { readonly reason: "not_required" | "approved" | "waiting" };

/**
 * GitHub App があるのにチェックを付けられなかった理由。警告の error に入れ、診断の関数の failures が種類として返す
 * （診断の関数は Error で終わる名前だけを通すので、名前をこの形にする）
 */
type MergeCheckFailure =
  // リポジトリがプロジェクトに登録されていない
  | "MergeCheckUnregisteredError"
  // PR が無いか、App から読めない
  | "MergeCheckPullUnreadableError"
  // GitHub が断った。どの呼び出し（Token は導入の token の発行、Status はチェックの書き込み）を、どの状態コードで断ったか
  | RefusedName
  // token の発行を断られ、登録の行の導入がそのリポジトリを含まないと確かめられた
  | `MergeCheckToken${number}OutsideInstallationError`
  // token の発行を断られ、導入に Commit statuses の書き込みが承認されていないと確かめられた
  | `MergeCheckToken${number}PermissionError`
  // GitHub か秘密の器の応答が、期限までに返らない
  | "MergeCheckTimeoutError";

type RefusedName = `MergeCheck${"Token" | "Status"}${number}Error`;

/** GitHub に断られたチェック。原因を調べるのに使う、登録の行の導入とリポジトリの名前を添える（名前は警告に出さない） */
type RefusedCheck = { readonly refusal: CommitStatusRefusal; readonly installation: number; readonly repository: string };

/**
 * チェックを付け終えるのを待つ上限。GitHub の呼び出しの期限（方針 http-notify）は、マシンの API の関数の時間切れ（API_FUNCTION_TIMING の 10 秒）より長い。
 * そのまま待つと関数ごと時間切れになり、依頼も答えも渡らないので、残りの処理の時間を空けて切り上げる
 */
export const MERGE_CHECK_WAIT_MS = 4_000;

/**
 * PR の今の先頭に付けるチェック。本番へ出す承認の依頼が無ければ成功、あれば、人が今の先頭で承認したときだけ成功にする。
 * 承認の後にコミットが足された先頭は、承認した先頭と違うので成功にしない。資料が先頭を持たない承認も、どの中身を承認したかが分からないので成功にしない
 */
function mergeCheckOf(requests: readonly MergeRequest[], head: string): MergeCheck {
  const needed = requests.filter((r) => MERGE_GATES.has(r.gate));
  if (needed.length === 0) return { state: "success", reason: "not_required", description: "人の承認は要らない" };
  if (needed.some((r) => r.approved_head !== null && sameHead(r.approved_head, head))) return { state: "success", reason: "approved", description: "人がこの先頭を承認した" };
  return { state: "pending", reason: "waiting", description: "人の承認を待っている" };
}

/** 依頼を、チェックの材料にする。人が承認と答えた依頼だけが、資料の先頭を承認した先頭として持つ */
async function mergeRequestOf(db: Db, row: ApprovalRow): Promise<MergeRequest> {
  if ((await humanApprovalOf(db, row)) === null) return { gate: row.gate, approved_head: null };
  return { gate: row.gate, approved_head: (await readMaterial(db, row.approval_id)).merge?.head ?? null };
}

/**
 * プロジェクトのリポジトリの PR の今の先頭に、承認のチェックを付ける。付けたチェックを返す。
 * 付けられなければ理由の名前を、GitHub に断られたら断られた呼び出しを返す。GitHub App の無い設置では、付けないのが決まりなので null を返す
 */
export async function syncMergeCheck(github: GithubApp | null, db: Db, projectId: string, repository: string, pr: number): Promise<MergeCheck | MergeCheckFailure | RefusedCheck | null> {
  if (github === null) return null;
  const registered = await registeredOf(db, projectId, repository);
  if (registered === null) return "MergeCheckUnregisteredError";
  const { installation_id: installation, github_repo: name } = registered.row;
  const now = await github.pullRequest(installation, name, pr);
  if (now === null || now === "unreadable") return "MergeCheckPullUnreadableError";
  const requests = (await approvalsOf(db, projectId)).filter((row) => row.pr === pr && repositoryOf(row)?.toLowerCase() === name.toLowerCase() && MERGE_GATES.has(row.gate));
  const check = mergeCheckOf(await Promise.all(requests.map((row) => mergeRequestOf(db, row))), now.head_sha);
  const { reason: _reason, ...status } = check;
  const posted = await github.commitStatus(installation, name, now.head_sha, status);
  return posted === "set" ? check : { refusal: posted, installation, repository: name };
}

/**
 * 断られた理由の名前。token の発行は、導入の範囲の外でも権限の不足でも同じ状態コード（422）で断られるので、リポジトリを含む導入を GitHub に聞いて見分ける。
 * 正しい導入が見つかっても、それでは付けない。チームが結んで許した導入だけを使うためである。調べられなければ、呼び出しと状態コードだけの名前にする
 */
async function refusedNameOf(github: GithubApp, { refusal: { call, status }, installation, repository }: RefusedCheck, expired: Promise<undefined>): Promise<MergeCheckFailure> {
  if (call === "status") return `MergeCheckStatus${status}Error`;
  const plain: RefusedName = `MergeCheckToken${status}Error`;
  const actual = await Promise.race([github.installationOfRepository(repository).catch(() => undefined), expired]);
  if (actual === undefined) return plain;
  if (actual?.installation_id !== installation) return `MergeCheckToken${status}OutsideInstallationError`;
  return actual.can_write_statuses ? plain : `MergeCheckToken${status}PermissionError`;
}

/** 依頼が本番へ出す承認の PR を持てば、チェックを付け直す。付けられなければ理由を警告に残し、依頼の流れは止めない（利用者がチェックを必須にしていれば、マージが止まる側に倒れる） */
export async function syncMergeCheckOf(github: GithubApp | null, db: Db, row: Pick<ApprovalRow, "project_id" | "approval_id" | "gate" | "pr" | "origin" | "issue">, log: Logger): Promise<void> {
  const repository = repositoryOf(row);
  if (row.pr === undefined || repository === undefined || !MERGE_GATES.has(row.gate)) return;
  const warn = (error: string): void => log.warn("承認のチェックを付けられない", { approval_id: row.approval_id, error });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), MERGE_CHECK_WAIT_MS);
  });
  try {
    const synced = await Promise.race([syncMergeCheck(github, db, row.project_id, repository, row.pr), expired]);
    if (synced === undefined) warn("MergeCheckTimeoutError");
    else if (typeof synced === "string") warn(synced);
    else if (github !== null && synced !== null && "refusal" in synced) warn(await refusedNameOf(github, synced, expired));
  } catch (error) {
    warn(errorNameOf(error));
  } finally {
    clearTimeout(timer);
  }
}

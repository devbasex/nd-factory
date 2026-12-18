import { isAnswerable } from "@nd-factory/contracts/answerable";
import { type ApprovalMaterial, type ApprovalRow, PULL_TITLE_MAX } from "@nd-factory/contracts/rows/decisions";
import type { Db } from "@nd-factory/core/db";
import type { GithubApp } from "../projects/github-app.ts";
import { repositoriesOf } from "../projects/rows.ts";
import { readMaterial } from "./material.ts";
import { stateOf } from "./waiting.ts";

// 依頼を人が今答えられるか（docs/nd-factory/detail/decisions.md の「人が今答えられるものだけを出す」）。
// 一覧（approvals.list）・待つ数・詳細・通知が、どれもここを通って同じ判定（contracts の isAnswerable）を使う

type Github = GithubApp | null;
type PullRequestNow = Exclude<Awaited<ReturnType<GithubApp["pullRequest"]>>, null | "unreadable">;

/** 依頼の Pull Request があるリポジトリ。廃止したスプリントの依頼は置き場を持たないので、Issue のリポジトリを使う */
export const repositoryOf = (row: Pick<ApprovalRow, "origin" | "issue">): string | undefined => row.origin?.repository ?? row.issue?.split("#")[0];

/** プロジェクトに登録したリポジトリのうち、名前（owner/name）が同じもの。大文字と小文字は見分けない */
const registeredOf = async (db: Db, projectId: string, name: string) => (await repositoriesOf(db, projectId)).find((r) => r.row.github_repo.toLowerCase() === name.toLowerCase()) ?? null;

/** Issue の Pull Request の今の値。要約値に入れないので、読むたびに GitHub へ聞く。読めなければ github は null */
export async function pullRequestOf(github: Github, db: Db, projectId: string, name: string, number: number) {
  const url = `https://github.com/${name}/pull/${number}`;
  const repository = await registeredOf(db, projectId, name);
  if (repository === null || github === null) return { url, github: null };
  try {
    const found = await github.pullRequest(repository.row.installation_id, repository.row.github_repo, number);
    return { url, github: found === "unreadable" ? null : found };
  } catch {
    return { url, github: null };
  }
}

/** 依頼の Pull Request と、資料の含む Pull Request のうち同じリポジトリのものの、今のタイトル（番号の順は依頼の PR が先）。読めなければ空 */
export async function pullTitlesOf(github: Github, db: Db, projectId: string, name: string, pr: number | undefined, material: Pick<ApprovalMaterial, "merge"> | null) {
  const prefix = `https://github.com/${name.toLowerCase()}/pull/`;
  const included = (material?.merge?.pulls ?? []).flatMap((line) => (line.toLowerCase().startsWith(prefix) && /^[1-9]\d*$/.test(line.slice(prefix.length)) ? [Number(line.slice(prefix.length))] : []));
  const numbers = [...new Set([...(pr === undefined ? [] : [pr]), ...included])];
  const repository = numbers.length === 0 || github === null ? null : await registeredOf(db, projectId, name);
  if (repository === null || github === null) return [];
  try {
    const found = await github.pullTitles(repository.row.installation_id, repository.row.github_repo, numbers);
    return found === "unreadable" ? [] : numbers.flatMap((number) => (found.has(number) ? [{ number, title: (found.get(number) ?? "").slice(0, PULL_TITLE_MAX) }] : []));
  } catch {
    // タイトルが読めなくても、資料は番号のリンクで読める
    return [];
  }
}

/** 資料と PR の今の値から決める。PR を持たない依頼は資料を読まずに決まる */
export const requestAnswerable = (pr: number | undefined | null, material: Pick<ApprovalMaterial, "merge"> | null, now: PullRequestNow | null): boolean =>
  isAnswerable({ kind: "request", pull: pr === undefined || pr === null ? null : { asked_head: material?.merge?.head ?? null, now } });

/** 待っている依頼を、人が今答えられるか。待っていなければ偽。PR を持つ依頼だけ、資料と GitHub を読む */
export async function answerableNow(github: Github, db: Db, row: ApprovalRow): Promise<boolean> {
  if (stateOf(row) !== "waiting") return false;
  if (row.pr === undefined) return requestAnswerable(undefined, null, null);
  const repository = repositoryOf(row);
  const [material, pull] = await Promise.all([readMaterial(db, row.approval_id), repository === undefined ? null : pullRequestOf(github, db, row.project_id, repository, row.pr)]);
  return requestAnswerable(row.pr, material, pull?.github ?? null);
}

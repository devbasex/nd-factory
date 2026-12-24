import { repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { NO_ASSIGNEE } from "@nd-factory/contracts/values";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { GithubIssue } from "./github-app.ts";
import { loadAll, projectPk } from "./rows.ts";
import { failed } from "../teams/rules.ts";
import type { ProjectModuleDeps } from "./index.ts";

// issue_candidates.list。プロジェクトに登録したリポジトリの、開いている GitHub の Issue

type Item = { readonly project_id: string; readonly query?: string; readonly repository?: string; readonly milestone?: string; readonly issue?: string; readonly assignee?: string; readonly limit?: number; readonly cursor?: string };

const refuse = (reason: string): HandlerOutput => ({ result: failed(409, reason), writes: [] });

const rowOf = (projectId: string, repository: string, issue: GithubIssue) => ({
  project_id: projectId,
  repository,
  issue: `${repository}#${issue.number}`,
  number: issue.number,
  title: issue.title.slice(0, 256) || `#${issue.number}`,
  url: issue.url,
  author: issue.author,
  milestone: issue.milestone,
  // 棚卸しの順位を渡す口はまだ無い
  rank: null,
  updated_at: issue.updated_at,
});

function matches(issue: GithubIssue, item: Item): boolean {
  if (item.milestone !== undefined && issue.milestone !== item.milestone) return false;
  if (item.query === undefined) return true;
  const query = item.query.toLowerCase();
  return issue.title.toLowerCase().includes(query) || `#${issue.number}`.includes(query);
}

// カーソルは「リポジトリの ID:そのリポジトリの GitHub のカーソル」。1 回の要求で 1 つのリポジトリの 1 ページだけを GitHub から読むので、
// GitHub のページの大きさ（100 件）をそのまま返し、limit では切らない
export const issueCandidatesListHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Item;
    const { github } = deps;
    const repositories = (await loadAll<RepositoryRow>(ctx.db, repositoryCodec, projectPk(item.project_id), "REPO#")).map((r) => r.row);
    const named = (name: string) => repositories.filter((r) => r.github_repo.toLowerCase() === name.toLowerCase());

    if (item.issue !== undefined) {
      const [name, number] = item.issue.split("#") as [string, string];
      const [repository] = named(name);
      if (repository === undefined) return refuse("repo_not_in_project");
      const issue = github === null ? "unreadable" : await github.openIssue(repository.installation_id, repository.github_repo, Number(number));
      if (issue === "unreadable") return refuse("issues_unreadable");
      if (issue === null) return refuse("issue_not_open");
      return { result: { ok: true, items: [rowOf(item.project_id, repository.github_repo, issue)], next_cursor: null }, writes: [] };
    }

    const targets = (item.repository === undefined ? repositories : named(item.repository)).sort((a, b) => Number(b.primary) - Number(a.primary) || a.repo_id.localeCompare(b.repo_id));
    if (targets.length === 0) return refuse("repo_not_in_project");
    const cut = item.cursor?.indexOf(":") ?? -1;
    const start = item.cursor === undefined ? 0 : targets.findIndex((r) => r.repo_id === item.cursor?.slice(0, cut));
    // 途中で外したリポジトリのカーソル。続きは無い
    if (start < 0) return { result: { ok: true, items: [], next_cursor: null }, writes: [] };
    let after = item.cursor?.slice(cut + 1) || null;
    const assignee = item.assignee === NO_ASSIGNEE ? null : item.assignee;
    // 読めないリポジトリは飛ばす。1 つが読めないだけで、ほかの Issue を選べなくしない
    for (let k = start; k < targets.length; k += 1) {
      const repository = targets[k] as RepositoryRow;
      const page = github === null ? "unreadable" : await github.openIssues(repository.installation_id, repository.github_repo, after, assignee);
      after = null;
      if (page === "unreadable") continue;
      const following = targets[k + 1];
      const next = page.next !== null ? `${repository.repo_id}:${page.next}` : following === undefined ? null : `${following.repo_id}:`;
      return { result: { ok: true, items: page.issues.filter((i) => matches(i, item)).map((i) => rowOf(item.project_id, repository.github_repo, i)), next_cursor: next }, writes: [] };
    }
    return item.cursor === undefined ? refuse("issues_unreadable") : { result: { ok: true, items: [], next_cursor: null }, writes: [] };
  };

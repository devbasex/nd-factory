import { DEFAULT_DOC_PATHS } from "@nd-factory/contracts/document-outline";
import { projectCodec, repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { cond, deleteIfVersion, replaceRead } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { failed, pageOf } from "../teams/rules.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { allowedRepositories } from "./installations.ts";
import { repositoryToCreate } from "./projects.ts";
import { load, loadAll, type Loaded, ownedProject, projectPk, projectUnchanged } from "./rows.ts";

// repositories.list・repositories.add・repositories.update・repositories.remove

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

const repositoriesOf = (db: Db, projectId: string): Promise<Loaded<RepositoryRow>[]> => loadAll(db, repositoryCodec, projectPk(projectId), "REPO#");

export const repositoriesListHandler =
  (_deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly limit?: number; readonly cursor?: string };
    const page = pageOf(await repositoriesOf(ctx.db, item.project_id), (r) => r.row.repo_id, item);
    const items = page.items.map(({ row }) => ({
      repo_id: row.repo_id,
      project_id: row.project_id,
      github_repo: row.github_repo,
      primary: row.primary,
      added_at: row.added_at,
      doc_branch: row.doc_branch ?? null,
      doc_paths: row.doc_paths ?? DEFAULT_DOC_PATHS,
    }));
    return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
  };

const CLAIMS = Symbol("projects.repository-claims");

// 要求の中で先に key を取った要素か。組み直しの呼び直しは同じ実行の ID で来るため、取ったままになる
function claims(ctx: HandlerContext, key: string): boolean {
  const taken = (ctx.requestScope.get(CLAIMS) ?? new Map()) as Map<string, string>;
  ctx.requestScope.set(CLAIMS, taken);
  if (!taken.has(key)) taken.set(key, ctx.attemptId);
  return taken.get(key) === ctx.attemptId;
}

export const repositoriesAddHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly github_repo: string; readonly primary?: boolean };
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const { project } = owned;
    // 主は作るときに決まり、必ず 1 つある（I1）
    if (item.primary === true) return refuse(409, "primary_repository_exists");
    const name = item.github_repo.toLowerCase();
    const found = (await allowedRepositories(deps, ctx, owned.teamId, owned.person)).get(name);
    if (found === undefined) return refuse(409, "repository_not_allowed");
    const added = await repositoriesOf(ctx.db, item.project_id);
    if (added.some((r) => r.row.github_repo.toLowerCase() === name) || !claims(ctx, `${item.project_id}/${name}`)) return refuse(409, "repository_already_added");
    const { repoId, write } = repositoryToCreate(item.project_id, found, false, deps);
    // プロジェクトの行の版を上げ、並んだ登録を片方ずつ通す（同じリポジトリを 2 つ登録しない）。
    // 1 つの要求で同じ行を 2 回書けないため、上げるのは同じプロジェクトの最初の要素だけで、ほかは照らすだけにする
    const projectWrite = claims(ctx, item.project_id)
      ? replaceRead({ table: "projects", codec: projectCodec, read: project, next: project.row, onConflict: "rebuild" })
      : projectUnchanged(project);
    return { result: { ok: true, item: { repo_id: repoId, project_id: item.project_id } }, writes: [write, projectWrite, owned.seatCheck] };
  };

export const repositoriesUpdateHandler: Handler = async (raw, ctx) => {
  const item = raw as { readonly project_id: string; readonly repo_id: string; readonly doc_branch: string | null; readonly doc_paths: string[] };
  const owned = await ownedProject(ctx, item.project_id);
  if (!owned.ok) return owned.refused;
  const repository = await load(ctx.db, repositoryCodec, { pk: projectPk(item.project_id), sk: `REPO#${item.repo_id}` });
  if (repository === null) return refuse(404, "not_found");
  const { doc_branch: _branch, ...kept } = repository.row;
  const next = { ...kept, ...(item.doc_branch === null ? {} : { doc_branch: item.doc_branch }), doc_paths: item.doc_paths };
  return {
    result: { ok: true, item: { repo_id: item.repo_id, project_id: item.project_id } },
    writes: [replaceRead({ table: "projects", codec: repositoryCodec, read: repository, next, onConflict: "rebuild" }), projectUnchanged(owned.project), owned.seatCheck],
  };
};

export const repositoriesRemoveHandler =
  (_deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly repo_id: string };
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const key = { pk: projectPk(item.project_id), sk: `REPO#${item.repo_id}` };
    const repository = await load(ctx.db, repositoryCodec, key);
    if (repository === null) return refuse(404, "not_found");
    if (repository.row.primary) return refuse(409, "primary_repository");
    return {
      result: { ok: true, item: { repo_id: item.repo_id } },
      writes: [
        // 主でないことは、確定のときにも照らす（I1）
        deleteIfVersion({ table: "projects", key, expect: repository.stored, extra: cond.eq("primary", false), onConflict: "rebuild" }),
        projectUnchanged(owned.project),
        owned.seatCheck,
      ],
    };
  };

import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { replaceRead, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { failed } from "../teams/rules.ts";
import type { GithubApp } from "./github-app.ts";
import { isSolo } from "../teams/teams.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { allowedRepositories, defersRepositories } from "./installations.ts";
import { projectToCreate } from "./projects.ts";
import { isDocumentPlaceIn, isRegisteredIn, load, ownedProject, ownedTeam, repositoriesOf, workProjectOf } from "./rows.ts";
import { archiveBlock, archiveWrites } from "./transfers.ts";

// work_repositories.create・update・delete。仕事のリポジトリを、1 人だけのチームのプロジェクトとして登録する・別のリポジトリに変える・登録を外す（docs/nd-factory/detail/work-repository.md）

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// 仕事のリポジトリの文書の置き場。フォルダの分け方を決めないので、全部を読む
const WORK_DOC_PATHS = ["."];

type Registration = { readonly teamId: Id<"team">; readonly person: Id<"usr">; readonly githubRepo: string; readonly replacing?: { readonly projectId: string; readonly githubId: number | undefined } };
type Registered = { readonly projectId: Id<"prj">; readonly repoId: Id<"repo">; readonly writes: readonly TransactItem[] };

// 登録と変更が使う、断る条件の判定と書き込み。変更（replacing）では、今の登録があることだけを断らない。
// 今のリポジトリは、GitHub で名前を変えていても、登録されているものとして断る
async function register(deps: ProjectModuleDeps, ctx: HandlerContext, { teamId, person, githubRepo, replacing }: Registration): Promise<Registered | string> {
  if (!(await isSolo(ctx.db, teamId))) return "team_not_solo";
  const user = await load(ctx.db, userCodec, { pk: `USER#${person}`, sk: "USER" }, "users");
  if (user === null) throw new Error("利用者の行が無い");
  const current = await workProjectOf(ctx.db, person);
  if (current !== null && current.row.project_id !== replacing?.projectId) return "work_repository_exists";

  const name = githubRepo.toLowerCase();
  const found = (await allowedRepositories(deps, ctx, teamId, person)).get(name);
  if (found === undefined && !defersRepositories(deps, ctx)) return "repository_not_allowed";
  if (found?.private === false) return "repository_not_private";
  const visible = await deps.visibleProjects(ctx.principal);
  if ((found !== undefined && found.repositoryId === replacing?.githubId) || (await isRegisteredIn(ctx.db, visible, name))) return "repository_in_project";
  if (await isDocumentPlaceIn(ctx.db, visible, [name])) return "repository_is_document_place";

  // 確かめていないリポジトリの行は組まない
  if (found === undefined) return { projectId: newId("prj", deps.clock), repoId: newId("repo", deps.clock), writes: [] };
  const created = await projectToCreate(deps, ctx, { teamId, person, name: found.name.split("/")[1]!, repositories: [found], docPaths: WORK_DOC_PATHS });
  if (created === null) return "primary_repository_taken";
  // 1 人に 1 つ。並んだ登録は、利用者の行の版で片方ずつ通し、組み直しで断る
  const pointer = replaceRead({ table: "users", codec: userCodec, read: user, next: { ...user.row, work_project_id: created.projectId }, onConflict: "rebuild" });
  return { projectId: created.projectId, repoId: created.primaryRepoId, writes: [...created.writes, pointer] };
}

export const workRepositoriesCreateHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly team_id: Id<"team">; readonly github_repo: string };
    const owned = await ownedTeam(ctx, item.team_id);
    if (!owned.ok) return owned.refused;
    const registered = await register(deps, ctx, { teamId: item.team_id, person: owned.person, githubRepo: item.github_repo });
    if (typeof registered === "string") return refuse(409, registered);
    return { result: { ok: true, item: { project_id: registered.projectId, team_id: item.team_id } }, writes: [...registered.writes, owned.seatCheck] };
  };

type Current = { readonly project_id: string; readonly repo_id: string };

// 今の登録。ndf-home でないプロジェクトか、今の登録と違うリポジトリなら 404、外せない状態ならその理由で断る
async function removable(ctx: HandlerContext, item: Current) {
  const owned = await ownedProject(ctx, item.project_id);
  if (!owned.ok) return owned;
  const primary = (await repositoriesOf(ctx.db, item.project_id)).find((r) => r.row.primary);
  if ((await workProjectOf(ctx.db, owned.person))?.row.project_id !== item.project_id || primary?.row.repo_id !== item.repo_id) return { ok: false, refused: refuse(404, "not_found") } as const;
  const blocked = await archiveBlock(ctx.db, owned.project.row);
  return blocked === null ? { ...owned, primary: primary.row } : ({ ok: false, refused: refuse(409, blocked) } as const);
}

// 登録を外す。プロジェクトを永久にアーカイブすると、利用者の行の指す先は無いものとして読まれ（workProjectOf）、また登録できる
export const workRepositoriesDeleteHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Current;
    const now = await removable(ctx, item);
    if (!now.ok) return now.refused;
    // 確かめた後にセッションが始まれば、組み直して断る
    return { result: { ok: true, item: { project_id: item.project_id } }, writes: archiveWrites(deps.clock, now, "rebuild") };
  };

// 別のリポジトリに変える。前のプロジェクトを永久にアーカイブし、新しいリポジトリのプロジェクトを作って指す。1 つのトランザクションで書き、
// 途中で登録の無い状態を作らない（docs/nd-factory/detail/ndf-home-removal.md の「別のリポジトリへの変更」）
export const workRepositoriesUpdateHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Current & { readonly github_repo: string };
    const now = await removable(ctx, item);
    if (!now.ok) return now.refused;
    const registered = await register(deps, ctx, { teamId: now.teamId, person: now.person, githubRepo: item.github_repo, replacing: { projectId: item.project_id, githubId: now.primary.github_id } });
    if (typeof registered === "string") return refuse(409, registered);
    // 持ち主の席の照らしは archiveWrites が持つ
    return { result: { ok: true, item: { project_id: registered.projectId, new_repo_id: registered.repoId } }, writes: [...registered.writes, ...archiveWrites(deps.clock, now, "rebuild")] };
  };

/**
 * ndf-home のリポジトリの今の名前（docs/nd-factory/mission-work.md の「専用のリポジトリ」の名前の変更）。名前は GitHub が正本なので、
 * 登録で控えた数の ID から、読むたびに導入の今の一覧で引く。ID の無い前の行・導入に見えない・GitHub に届かないときは、控えた名前のまま返し、
 * 続く読み出しが GitHub の断りで止まる
 */
export async function currentRepository(github: Pick<GithubApp, "installation"> | null | undefined, row: RepositoryRow): Promise<RepositoryRow> {
  if (github == null || row.github_id === undefined) return row;
  try {
    const name = (await github.installation(row.installation_id))?.repositories.find((repository) => repository.repository_id === row.github_id)?.name;
    return name === undefined ? row : { ...row, github_repo: name };
  } catch {
    return row;
  }
}

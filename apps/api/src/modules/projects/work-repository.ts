import type { RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { replaceRead } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { failed } from "../teams/rules.ts";
import type { GithubApp } from "./github-app.ts";
import { isSolo } from "../teams/teams.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { allowedRepositories } from "./installations.ts";
import { projectToCreate } from "./projects.ts";
import { isDocumentPlaceIn, isRegisteredIn, load, ownedProject, ownedTeam, repositoriesOf, workProjectOf } from "./rows.ts";
import { archiveBlock, archiveWrites } from "./transfers.ts";

// work_repositories.create・work_repositories.delete。仕事のリポジトリを、1 人だけのチームのプロジェクトとして登録する・登録を外す（docs/nd-factory/detail/work-repository.md）

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// 仕事のリポジトリの文書の置き場。フォルダの分け方を決めないので、全部を読む
const WORK_DOC_PATHS = ["."];

export const workRepositoriesCreateHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly team_id: Id<"team">; readonly github_repo: string };
    const owned = await ownedTeam(ctx, item.team_id);
    if (!owned.ok) return owned.refused;
    if (!(await isSolo(ctx.db, item.team_id))) return refuse(409, "team_not_solo");
    const user = await load(ctx.db, userCodec, { pk: `USER#${owned.person}`, sk: "USER" }, "users");
    if (user === null) throw new Error("利用者の行が無い");
    if ((await workProjectOf(ctx.db, owned.person)) !== null) return refuse(409, "work_repository_exists");

    const name = item.github_repo.toLowerCase();
    const found = (await allowedRepositories(deps, ctx, item.team_id, owned.person)).get(name);
    if (found === undefined) return refuse(409, "repository_not_allowed");
    if (!found.private) return refuse(409, "repository_not_private");
    const visible = await deps.visibleProjects(ctx.principal);
    if (await isRegisteredIn(ctx.db, visible, name)) return refuse(409, "repository_in_project");
    if (await isDocumentPlaceIn(ctx.db, visible, [name])) return refuse(409, "repository_is_document_place");

    const created = await projectToCreate(deps, ctx, { teamId: item.team_id, person: owned.person, name: found.name.split("/")[1]!, repositories: [found], docPaths: WORK_DOC_PATHS });
    if (created === null) return refuse(409, "primary_repository_taken");
    // 1 人に 1 つ。並んだ登録は、利用者の行の版で片方ずつ通し、組み直しで断る
    const pointer = replaceRead({ table: "users", codec: userCodec, read: user, next: { ...user.row, work_project_id: created.projectId }, onConflict: "rebuild" });
    return { result: { ok: true, item: { project_id: created.projectId, team_id: item.team_id } }, writes: [...created.writes, pointer, owned.seatCheck] };
  };

// 登録を外す。プロジェクトを永久にアーカイブすると、利用者の行の指す先は無いものとして読まれ（workProjectOf）、また登録できる
export const workRepositoriesDeleteHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly repo_id: string };
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const primary = (await repositoriesOf(ctx.db, item.project_id)).find((r) => r.row.primary);
    if ((await workProjectOf(ctx.db, owned.person))?.row.project_id !== item.project_id || primary?.row.repo_id !== item.repo_id) return refuse(404, "not_found");
    const blocked = await archiveBlock(ctx.db, owned.project.row);
    if (blocked !== null) return refuse(409, blocked);
    // 確かめた後にセッションが始まれば、組み直して断る
    return { result: { ok: true, item: { project_id: item.project_id } }, writes: archiveWrites(deps.clock, owned, "rebuild") };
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

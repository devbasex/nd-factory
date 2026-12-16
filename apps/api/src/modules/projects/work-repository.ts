import { userCodec } from "@nd-factory/contracts/rows/users";
import { replaceRead } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { failed } from "../teams/rules.ts";
import { isSolo } from "../teams/teams.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { allowedRepositories } from "./installations.ts";
import { projectToCreate } from "./projects.ts";
import { load, ownedTeam, repositoriesOf, workProjectOf } from "./rows.ts";

// work_repositories.create。仕事のリポジトリを、1 人だけのチームのプロジェクトとして登録する（docs/nd-factory/detail/work-repository.md）

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// 仕事のリポジトリの文書の置き場。フォルダの分け方を決めないので、全部を読む
const WORK_DOC_PATHS = ["."];

async function isInVisibleProject(deps: ProjectModuleDeps, ctx: HandlerContext, name: string): Promise<boolean> {
  const projects = await deps.visibleProjects(ctx.principal);
  const repositories = (await Promise.all(projects.map((id) => repositoriesOf(ctx.db, id)))).flat();
  return repositories.some((r) => r.row.github_repo.toLowerCase() === name);
}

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
    if (await isInVisibleProject(deps, ctx, name)) return refuse(409, "repository_in_project");

    const created = await projectToCreate(deps, ctx, { teamId: item.team_id, person: owned.person, name: found.name.split("/")[1]!, repositories: [found], docPaths: WORK_DOC_PATHS });
    if (created === null) return refuse(409, "primary_repository_taken");
    // 1 人に 1 つ。並んだ登録は、利用者の行の版で片方ずつ通し、組み直しで断る
    const pointer = replaceRead({ table: "users", codec: userCodec, read: user, next: { ...user.row, work_project_id: created.projectId }, onConflict: "rebuild" });
    return { result: { ok: true, item: { project_id: created.projectId, team_id: item.team_id } }, writes: [...created.writes, pointer, owned.seatCheck] };
  };

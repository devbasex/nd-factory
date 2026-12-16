import { primaryRepositoryCodec, primaryRepositoryKey } from "@nd-factory/contracts/rows/projects";
import { putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { claims, createProjectsOfTeams, load, loadProject, repositoriesOf } from "./rows.ts";

// 1 つのリポジトリをメイン（主）にできるプロジェクトは、チームの中で 1 つだけ
// （docs/nd-factory/detail/users-and-teams.md の「メインの重なり」）

type Primary = { readonly teamId: Id<"team">; readonly githubRepo: string; readonly projectId: string };

// 控えの行より前に作ったプロジェクトには控えが無いので、今のプロジェクトのリポジトリも見る
async function isPrimaryElsewhere(db: Db, { teamId, githubRepo, projectId }: Primary): Promise<boolean> {
  const others = (await createProjectsOfTeams(db)([teamId])).filter((p) => p.projectId !== projectId);
  const repositories = (await Promise.all(others.map((p) => repositoriesOf(db, p.projectId)))).flat();
  return repositories.some(({ row }) => row.primary && row.github_repo.toLowerCase() === githubRepo.toLowerCase());
}

// メインを控える書き込み。チームの別のプロジェクトがもうメインにしていれば null。
// 並んだ相手が先に控えると書き込みの条件が外れ、組み直しで null になる
export async function primaryClaim(ctx: HandlerContext, primary: Primary): Promise<TransactItem | null> {
  const { teamId, githubRepo, projectId } = primary;
  const key = primaryRepositoryKey({ team_id: teamId, github_repo: githubRepo });
  // 1 つの要求で、同じ控えを 2 回書かない
  if (!claims(ctx, `${key.pk}/${key.sk}`)) return null;
  const read = await load(ctx.db, primaryRepositoryCodec, key);
  // 索引は遅れて追いつくので、控えの指すプロジェクトは本体を読む。アーカイブか移管でチームを離れていれば、控えは古い
  const holder = read === null || read.row.project_id === projectId ? null : await loadProject(ctx.db, read.row.project_id);
  if (holder?.row.current_team_id === teamId || (await isPrimaryElsewhere(ctx.db, primary))) return null;
  if (read !== null) return replaceRead({ table: "projects", codec: primaryRepositoryCodec, read, next: { ...read.row, project_id: projectId }, onConflict: "rebuild" });
  return putIfAbsent({ table: "projects", item: rowToCreate(primaryRepositoryCodec, { team_id: teamId, github_repo: githubRepo, project_id: projectId, version: 1 }), onConflict: "rebuild" });
}

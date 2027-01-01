import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type DevelopmentSettingChange, developmentSettingChange, type ProposedSettingChange, type sessionCreateChange, type SessionSettingChange, sessionSettingChange, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { z } from "zod";
import { createProjectsOfTeams, repositoriesOf } from "../projects/rows.ts";

// セッションの種類ごとに書ける設定の案（#3673。docs/nd-factory/mission-setting-plans.md の「開発のセッションから出す案」）。
// 開発のセッションの AI が書けるのは、プロジェクトの作成と、自分のプロジェクトに関わるリポジトリの追加とセッションの開始だけである

/** セッションの種類で書けると決めた変更 */
export type WritableChange = SessionSettingChange | z.infer<typeof sessionCreateChange>;
type PlacedChange = { readonly change: WritableChange } | { readonly reason: "starts_directly" | "item_invalid" | "not_in_development" | "not_own_project" };

/** ミッションのセッションの変更。セッションの開始は、案にせず直に呼べる */
export function missionChange(change: ProposedSettingChange): PlacedChange {
  if (change.kind === "session_create") return { reason: "starts_directly" };
  const parsed = sessionSettingChange.safeParse(change);
  return parsed.success ? { change: parsed.data } : { reason: "item_invalid" };
}

type ProjectCandidate = { readonly projectId: string; readonly repositories: readonly { readonly name: string; readonly primary: boolean }[] };

async function candidateOf(db: Db, projectId: string): Promise<ProjectCandidate> {
  return { projectId, repositories: (await repositoriesOf(db, projectId)).map(({ row }) => ({ name: row.github_repo.toLowerCase(), primary: row.primary })) };
}

/** このセッションの案を本人が確定して作ったプロジェクト。メインのリポジトリは 1 つのプロジェクトだけが使うので、チームとメインのリポジトリで引ける */
async function createdProjects(db: Db, plans: readonly SettingPlanRow[]): Promise<ProjectCandidate[]> {
  const created = plans.flatMap((plan) => plan.changes.flatMap(({ change, state }) => (state === "applied" && change.kind === "project_create" && change.team_id !== undefined ? [change] : [])));
  const teamIds = [...new Set(created.map(({ team_id }) => team_id as Id<"team">))];
  const projects = await Promise.all((await createProjectsOfTeams(db)(teamIds)).map(({ projectId }) => candidateOf(db, projectId)));
  const primaries = new Set(created.map(({ primary_repository }) => primary_repository.toLowerCase()));
  return projects.filter(({ repositories }) => repositories.some(({ name, primary }) => primary && primaries.has(name)));
}

/** セッションを始めるプロジェクト。リポジトリがメインのものを先に選ぶ。機能を移した先のリポジトリは、移す元のサブのリポジトリでもあり得るため */
function projectToStart(candidates: readonly ProjectCandidate[], { project_id, repository }: Extract<DevelopmentSettingChange, { kind: "session_create" }>): string | undefined {
  if (project_id !== undefined) return candidates.find(({ projectId }) => projectId === project_id)?.projectId;
  const holding = candidates.flatMap(({ projectId, repositories }) => repositories.filter(({ name }) => name === repository.toLowerCase()).map(({ primary }) => ({ projectId, primary })));
  return (holding.find(({ primary }) => primary) ?? holding[0])?.projectId;
}

/** 開発のセッションの変更。対象は、セッションのプロジェクトか、このセッションの案で作ったプロジェクトに限る。plans は、このセッションの期限の内の案 */
export async function developmentChange(db: Db, container: Pick<SessionContainerRow, "project_id" | "machine_id">, plans: readonly SettingPlanRow[], change: ProposedSettingChange): Promise<PlacedChange> {
  const parsed = developmentSettingChange.safeParse(change);
  if (!parsed.success) return { reason: "not_in_development" };
  const { data } = parsed;
  if (data.kind === "project_create") return { change: data };
  if (data.kind === "repository_add") {
    const { project_id = container.project_id } = data;
    return project_id === container.project_id ? { change: { ...data, project_id } } : { reason: "not_own_project" };
  }
  const candidates = [await candidateOf(db, container.project_id), ...(await createdProjects(db, plans))];
  const project_id = projectToStart(candidates, data);
  return project_id === undefined ? { reason: "not_own_project" } : { change: { ...data, project_id, machine_id: container.machine_id } };
}

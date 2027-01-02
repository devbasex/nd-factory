import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { type DevelopmentSettingChange, developmentSettingChange, type OwnProjectSettingChange, ownProjectSettingChange, type projectRename, type ProposedSettingChange, type RequestedSettingChange, type sessionCreateChange, type SessionSettingChange, sessionSettingChange, type SettingPlanRow } from "@nd-factory/contracts/rows/local/setting-proposals";
import type { SecretRow } from "@nd-factory/contracts/rows/secrets";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { type Id, newId } from "@nd-factory/core/ids";
import type { z } from "zod";
import { createProjectsOfTeams, loadProject, repositoriesOf } from "../projects/rows.ts";
import { readSessionSecrets } from "../secrets/delivery.ts";
import { createSeatsOf, readTeamSeats } from "../teams/seats-of.ts";
import { displayNameOf } from "../teams/seats.ts";

// セッションの種類ごとに書ける設定の案（#3673。docs/nd-factory/mission-setting-plans.md の「開発のセッションから出す案」）。
// 開発のセッションの AI が書けるのは、プロジェクトの作成と、セッションの開始と、自分のプロジェクトの設定の変更（#3975）である。トグル session_settings が Off の間は、
// 自分のプロジェクトの設定の変更のうち、リポジトリの追加だけを書ける

/** セッションの種類で書けると決めた変更 */
export type WritableChange = SessionSettingChange | Extract<ProposedSettingChange, { kind: "secret_entry" }> | OwnProjectSettingChange | z.infer<typeof sessionCreateChange> | z.infer<typeof projectRename>;
/** secretId は、変えるか消すシークレット。toName は、渡し先のプロジェクトを指した、利用者が言った名前 */
type PlacedChange =
  | { readonly change: WritableChange; readonly secretId?: string; readonly toName?: string }
  | { readonly reason: "starts_directly" | "item_invalid" | "not_in_mission" | "not_in_development" | "not_own_project" | "outside_project" | "not_found" | "received_secret" | "member_not_identified" };

const OWN_PROJECT_KINDS: ReadonlySet<string> = new Set([...ownProjectSettingChange.options.map((option) => option.shape.kind.value), "project_rename"]);

/** ミッションのセッションの変更。セッションの開始は、案にせず直に呼べる */
export function missionChange(change: RequestedSettingChange): PlacedChange {
  if (change.kind === "session_create") return { reason: "starts_directly" };
  if (OWN_PROJECT_KINDS.has(change.kind) || (change.kind === "secret_entry" && change.held !== undefined)) return { reason: "not_in_mission" };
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
export async function developmentChange(db: Db, container: Pick<SessionContainerRow, "project_id" | "machine_id">, plans: readonly SettingPlanRow[], change: RequestedSettingChange): Promise<PlacedChange> {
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

// ---- 自分のプロジェクトの設定を変える案（#3975） ----

/** 案を書いたセッションの「自分のプロジェクト」と、今の割り当てのチームと、本人 */
export type OwnProject = { readonly userId: Id<"usr">; readonly projectId: string; readonly teamId: Id<"team">; readonly accountGroup: SessionContainerRow["account_group"] };

/** セッションの行のプロジェクト。本人がもう見られなければ null */
export async function ownProjectOf(db: Db, userId: Id<"usr">, { project_id, account_group }: Pick<SessionContainerRow, "project_id" | "account_group">): Promise<OwnProject | null> {
  const [project, seats] = await Promise.all([loadProject(db, project_id), createSeatsOf(db)(userId)]);
  const seat = seats.find(({ teamId }) => teamId === project?.row.current_team_id);
  return seat === undefined ? null : { userId, projectId: project_id, teamId: seat.teamId, accountGroup: account_group };
}

/** シークレットを渡すプロジェクトが、自分のプロジェクトだけか */
const isOnly = (projectIds: readonly string[], projectId: string): boolean => projectIds.length > 0 && projectIds.every((id) => id === projectId);

type ChangeKind = RequestedSettingChange["kind"];
/** 対象がプロジェクトの ID で決まる変更。シークレットの渡し先はほかのプロジェクトなので、照らすのは元だけ */
const PROJECT_TARGETED = ["secret_share", "project_rename", "project_transfer", "project_archive", "shared_document_place", "repository_remove", "repository_documents", "cloud_federation"] as const satisfies readonly ChangeKind[];
/** 対象がチームの ID で決まる変更 */
const TEAM_TARGETED = ["invitation_create", "seat_update", "seat_delete"] as const satisfies readonly ChangeKind[];

const isOneOf = <K extends ChangeKind>(kinds: readonly K[], change: RequestedSettingChange): change is Extract<RequestedSettingChange, { kind: K }> => kinds.some((kind) => kind === change.kind);

/** 変えるか消すシークレットの置き場が、自分のものか */
function isOwnTarget(target: Extract<RequestedSettingChange, { kind: "secret_update" | "secret_delete" }>["target"], { projectId, teamId }: OwnProject): boolean {
  if (target.holder === "user") return true;
  return target.holder === "project" ? target.project_id === projectId : target.team_id === teamId;
}

/** 登録するシークレットの置き場が自分のもので、渡す先が自分のプロジェクトだけか */
function isOwnPlace(place: Extract<RequestedSettingChange, { kind: "secret_entry" }>["place"], { projectId, teamId }: OwnProject): boolean {
  if (place.holder === "project") return place.project_id === projectId;
  return isOnly(place.project_ids, projectId) && (place.holder === "user" || place.team_id === teamId);
}

/** 変更の対象が自分のプロジェクトのものか。プロジェクトの外の設定（アカウント・PC・ndf-home など）は null */
function isOwn(change: RequestedSettingChange, own: OwnProject): boolean | null {
  if (change.kind === "repository_add") return (change.project_id ?? own.projectId) === own.projectId;
  if (isOneOf(PROJECT_TARGETED, change)) return change.project_id === own.projectId;
  if (isOneOf(TEAM_TARGETED, change)) return change.team_id === own.teamId;
  if (change.kind === "secret_update" || change.kind === "secret_delete") return isOwnTarget(change.target, own);
  return change.kind === "secret_entry" ? isOwnPlace(change.place, own) : null;
}

/** 変えるか消すシークレット。nd-settings show が出すものだけを対象にし、ほかは無いものと同じに断る */
async function ownSecret(db: Db, { userId, projectId, teamId, accountGroup }: OwnProject, { target, name }: Extract<OwnProjectSettingChange, { target: unknown }>): Promise<SecretRow | "not_found" | "received_secret"> {
  const named = (await readSessionSecrets(db, { userId, projectId, teamId, accountGroup })).filter(({ holder, row }) => holder === target.holder && row.name === name).map(({ row }) => row);
  const own = named.find((row) => target.holder !== "project" || row.holder_id === projectId);
  return own ?? (named.length > 0 ? "received_secret" : "not_found");
}

/** 自分のチームの中の、その表示名の 1 人。居ないか 2 人以上なら undefined */
async function memberNamed(db: Db, teamId: Id<"team">, name: string): Promise<string | undefined> {
  const members = await Promise.all((await readTeamSeats(db, teamId)).map(async ({ row }) => ({ userId: row.user_id, name: await displayNameOf(db, row.user_id as Id<"usr">) })));
  const named = members.filter((member) => member.name === name);
  return named.length === 1 ? named[0]?.userId : undefined;
}

/** 本人に見えるほかのプロジェクトの中の、その名前の 1 つ。無いか 2 つ以上なら undefined */
async function otherProjectNamed(db: Db, { userId, projectId }: OwnProject, name: string): Promise<string | undefined> {
  const teamIds = (await createSeatsOf(db)(userId)).map(({ teamId }) => teamId);
  const projects = await Promise.all((await createProjectsOfTeams(db)(teamIds)).map(async (found) => ({ projectId: found.projectId, name: (await loadProject(db, found.projectId))?.row.name })));
  const named = projects.filter((project) => project.projectId !== projectId && project.name === name);
  return named.length === 1 ? named[0]?.projectId : undefined;
}

/**
 * トグル session_settings が On の、開発のセッションの変更。対象を自分のプロジェクトに限り、ほかのプロジェクトのものは、無い ID と同じ not_found で断る。
 * 名前で指された渡し先を 1 つに決められなくても断らず、どのプロジェクトも指さない ID にする。見えるかの答えは、本人のカードだけに出すため（issues/3877/design.md の「子の Issue の分け方」）
 */
export async function ownProjectChange(db: Db, clock: Clock, container: Pick<SessionContainerRow, "project_id" | "machine_id">, own: OwnProject, plans: readonly SettingPlanRow[], change: RequestedSettingChange): Promise<PlacedChange> {
  if (change.kind === "project_create" || change.kind === "session_create") return await developmentChange(db, container, plans, change);
  const found = isOwn(change, own);
  if (found !== true) return { reason: found === null ? "outside_project" : "not_found" };
  switch (change.kind) {
    case "repository_add":
      return { change: { ...change, project_id: own.projectId } };
    case "secret_share": {
      const { to_project: name, to_project_id: given, ...share } = change;
      const to_project_id = given ?? (name === undefined ? undefined : await otherProjectNamed(db, own, name)) ?? newId("prj", clock);
      return { change: { ...share, to_project_id }, ...(name === undefined ? {} : { toName: name }) };
    }
    case "secret_update":
    case "secret_delete": {
      const secret = await ownSecret(db, own, change);
      return typeof secret === "string" ? { reason: secret } : { change, secretId: secret.secret_id };
    }
    case "seat_update":
    case "seat_delete": {
      const { display_name: name, user_id: given, ...seat } = change;
      const user_id = given ?? (name === undefined ? undefined : await memberNamed(db, own.teamId, name));
      return user_id === undefined ? { reason: "member_not_identified" } : { change: { ...seat, user_id } as OwnProjectSettingChange };
    }
    default:
      return { change: change as WritableChange };
  }
}

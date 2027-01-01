import type { OperationName } from "@nd-factory/contracts/operations";
import type { OwnProjectSettingChange, SettingPlanChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { secretCodec, secretKey } from "@nd-factory/contracts/rows/secrets";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { DEFAULT_DOC_PATHS } from "@nd-factory/contracts/document-outline";
import { load, loadProject, repositoriesOf } from "../projects/rows.ts";
import { readTeamSeats } from "../teams/seats-of.ts";
import { displayNameOf } from "../teams/seats.ts";
import { readTeam } from "../teams/teams.ts";

// 自分のプロジェクトの設定を変える案（#3975。docs/nd-factory/mission-setting-plans.md の「自分のプロジェクトの設定を変える案」）から、フロントがふだん呼ぶ操作への読み替え。
// どれも、対象が無ければ null を返す

export type Values = SettingPlanChange["before"];
/** 1 つの変更を確定するために呼ぶ操作と、そのときの今の値と、対象の呼び名 */
export type Call = { readonly operation: OperationName; readonly item: Readonly<Record<string, unknown>>; readonly before: Values; readonly names: SettingPlanChange["names"] };
/** 読み替えに要るもの。secretId は、変えるか消すシークレットの ID で、案を受けるときに決めて「変える前の値」に残したもの */
export type CallSource = { readonly db: Db; readonly clock: Clock; readonly userId: Id<"usr">; readonly secretId?: string | undefined };

export const NO_NAMES: SettingPlanChange["names"] = { team: null, project: null, machine: null };

type OwnChangeOf<Kind extends OwnProjectSettingChange["kind"]> = Extract<OwnProjectSettingChange, { kind: Kind }>;

/** シークレットの用途・渡し方の変更と、削除。同じ名前を登録し直した別のシークレットには当てない */
export async function secretCall({ db, userId, secretId }: CallSource, change: OwnChangeOf<"secret_update" | "secret_delete">): Promise<Call | null> {
  const { target } = change;
  const holderId = target.holder === "user" ? userId : target.holder === "project" ? target.project_id : target.team_id;
  const secret = secretId === undefined ? null : await load(db, secretCodec, secretKey({ holder_id: holderId, secret_id: secretId }), "secrets");
  if (secret === null || secret.row.name !== change.name) return null;
  const project = target.holder === "project" ? await loadProject(db, target.project_id) : null;
  const team = target.holder === "team" ? await readTeam(db, target.team_id as Id<"team">) : null;
  const names = { ...NO_NAMES, project: project?.row.name ?? null, team: team?.row.name ?? null };
  const { secret_id, version, kind, delivery, description = null } = secret.row;
  const item = { ...target, secret_id, version };
  if (change.kind === "secret_delete") return { operation: "secrets.delete", item, before: { secret_id }, names };
  const next = { ...(change.secret_kind === undefined ? {} : { kind: change.secret_kind }), ...(change.delivery === undefined ? {} : { delivery: change.delivery }), ...(change.description === undefined ? {} : { description: change.description }) };
  const before = { secret_id, ...(change.secret_kind === undefined ? {} : { secret_kind: kind }), ...(change.delivery === undefined ? {} : { delivery }), ...(change.description === undefined ? {} : { description }) };
  return { operation: "secrets.update", item: { ...item, ...next }, before, names };
}

/** 登録したリポジトリの削除と、文書の場所の変更 */
export async function repositoryCall({ db }: CallSource, change: OwnChangeOf<"repository_remove" | "repository_documents">): Promise<Call | null> {
  const { project_id, github_repo } = change;
  const [project, repositories] = await Promise.all([loadProject(db, project_id), repositoriesOf(db, project_id)]);
  const repository = repositories.find(({ row }) => row.github_repo.toLowerCase() === github_repo.toLowerCase())?.row;
  if (project === null || repository === undefined) return null;
  const item = { project_id, repo_id: repository.repo_id };
  const names = { ...NO_NAMES, project: project.row.name };
  if (change.kind === "repository_remove") return { operation: "repositories.remove", item, before: {}, names };
  const { doc_branch, doc_paths } = change;
  return { operation: "repositories.update", item: { ...item, doc_branch, doc_paths }, before: { doc_branch: repository.doc_branch ?? null, doc_paths: [...(repository.doc_paths ?? DEFAULT_DOC_PATHS)] }, names };
}

/** チームの人の役割の変更と、チームから外すこと */
export async function seatCall({ db }: CallSource, { kind, ...change }: OwnChangeOf<"seat_update" | "seat_delete">): Promise<Call | null> {
  const teamId = change.team_id as Id<"team">;
  const [team, seats] = await Promise.all([readTeam(db, teamId), readTeamSeats(db, teamId)]);
  const seat = seats.find(({ row }) => row.user_id === change.user_id)?.row;
  if (team === null || seat === undefined) return null;
  const before = { display_name: await displayNameOf(db, seat.user_id as Id<"usr">), role: seat.role };
  return { operation: kind === "seat_update" ? "seats.update" : "seats.delete", item: { ...change, version: seat.version }, before, names: { ...NO_NAMES, team: team.row.name } };
}

/** クラウドの連携の、1 つのクラウドの変更。消すときに操作へ渡す delivery は、操作が使わない */
export async function cloudFederationCall({ db }: CallSource, { project_id, aws, gcp }: OwnChangeOf<"cloud_federation">): Promise<Call | null> {
  const project = await loadProject(db, project_id);
  if (project === null) return null;
  const { version, name, cloud_federation: current } = project.row;
  const at = { operation: "cloud_federations.update", names: { ...NO_NAMES, project: name } } as const;
  if (aws !== undefined) return { ...at, item: { project_id, version, cloud: "aws", ...(aws ?? { role_arn: null, delivery: "ask" }) }, before: { aws: current?.aws ?? null } };
  const before = current?.gcp === undefined ? null : { ...current.gcp, service_account: current.gcp.service_account ?? null };
  return { ...at, item: { project_id, version, cloud: "gcp", ...(gcp ?? { provider: null, service_account: null, delivery: "ask" }) }, before: { gcp: before } };
}

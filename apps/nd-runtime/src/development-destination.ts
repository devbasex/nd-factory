import type { ConfirmedDestination, DevelopmentConfirmationCard } from "@nd-factory/contracts/development/confirmation";
import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import { isSameRepository } from "@nd-factory/contracts/ndf-home";
import type { DevelopmentNeeds } from "@nd-factory/core/development/needs";
import { repositoryBoundDigest } from "@nd-factory/core/development/onboarding-content";
import { type Api, callOne, pagesOf, unknown } from "./development-api.ts";
import type { Handed } from "./development-content.ts";
import type { FoundRepository } from "./development-repository.ts";

// 渡す先（プロジェクト・チーム・PC）の今の状態を、nd-factory の API で読む（docs/nd-factory/detail/development-start.md）。
// 断られたものを「無い」とは読まない

/** PC の ID */
export type MachineId = NonNullable<DevelopmentRecord["session"]>["machine_id"];
type Project = DevelopmentConfirmationCard["destination"]["project"] & { readonly shared_document_repository: string | null };
type ProjectRepositories = Project & { readonly main: string | null };

/** 見える全部のプロジェクトと、そのメインのリポジトリ */
async function projectsOf(api: Api): Promise<ProjectRepositories[]> {
  const projects = await pagesOf<Project>("プロジェクトの一覧を読めない", async (page) => await api.call("projects.list", [page]));
  return await Promise.all(projects.map(async (project) => ({ ...project, main: (await repositoriesOf(api, project.project_id)).main })));
}

async function repositoriesOf(api: Api, projectId: ConfirmedDestination["project_id"]): Promise<{ readonly main: string | null; readonly names: readonly string[] }> {
  const rows = await pagesOf("プロジェクトのリポジトリを読めない", async (page) => await api.call("repositories.list", [{ project_id: projectId, ...page }]));
  return { main: rows.find(({ primary }) => primary)?.github_repo ?? null, names: rows.map(({ github_repo }) => github_repo) };
}

/** 開発には使えないリポジトリ（名前は小文字）と、その理由 */
export async function takenRepositories(api: Api): Promise<ReadonlyMap<string, string>> {
  const projects = await projectsOf(api);
  return new Map([
    ...projects.flatMap(({ main, name }): [string, string][] => (main === null ? [] : [[main.toLowerCase(), `、プロジェクト「${name}」のメインのリポジトリである`]])),
    ...projects.flatMap(({ shared_document_repository: place, name }): [string, string][] => (place === null ? [] : [[place.toLowerCase(), `、プロジェクト「${name}」の共有文書の置き場である`]])),
  ]);
}

/** リポジトリをメインに持つプロジェクト */
export const projectsWithMain = async (api: Api, repository: string): Promise<ProjectRepositories[]> => (await projectsOf(api)).filter(({ main }) => isSameRepository(repository, main));

export type Destination = Pick<DevelopmentConfirmationCard["destination"], "project" | "team"> & { readonly repositories: readonly string[] };

/** 記録したプロジェクトの今の割り当て。見えないか、リポジトリがメインでなくなっていれば null */
export async function destinationOf(api: Api, projectId: ConfirmedDestination["project_id"], repository: string): Promise<Destination | null> {
  const what = "プロジェクトを読めない";
  const found = await callOne(what, async () => await api.call("projects.get", [{ project_id: projectId }]));
  if (!found.ok) {
    if (found.reason === "not_found") return null;
    throw unknown(what, found.reason);
  }
  const { project_id, name, team_id } = found.item;
  const [{ main, names }, teams] = await Promise.all([repositoriesOf(api, projectId), pagesOf("チームの一覧を読めない", async (page) => await api.call("teams.list", [page]))]);
  const team = teams.find((row) => row.team_id === team_id);
  if (team === undefined || !isSameRepository(repository, main)) return null;
  return { project: { project_id, name }, team: { team_id, name: team.name }, repositories: names };
}

const isSameDestination = (a: ConfirmedDestination | null, b: ConfirmedDestination): boolean =>
  a !== null && a.repository_id === b.repository_id && a.visibility === b.visibility && a.project_id === b.project_id && a.team_id === b.team_id;

/** この中身に付いていて、渡す先が付けたときから変わっていない印（新しい順） */
const marksOf = async (api: Api, digest: string) => (await pagesOf("渡してよい印を読めない", async () => await api.call("development_confirmations.list", [{ digest }]))).filter(({ valid }) => valid);
const isEmpty = ({ destination }: { readonly destination: ConfirmedDestination | null }): boolean => destination === null;

/** この中身と渡す先に今も使える印の ID（新しい順） */
async function confirmationsOf(api: Api, digest: string, destination: ConfirmedDestination): Promise<string[]> {
  return (await marksOf(api, digest)).filter((row) => isSameDestination(row.destination, destination)).map(({ confirmation_id }) => confirmation_id);
}

type OnboardingContent = Pick<Handed, "files" | "digest">;

/**
 * オンボーディングの「作り始める」の印のうち、この渡す先に今も使えるものの ID。渡す先の決まった印のほかに、空の印を 2 つの場合だけ受ける。
 * リポジトリを見て付けたものは、要約値がそのリポジトリと公開の範囲を縛る。「あとで作る」で付けたものは、その後にこの移行が作った private のリポジトリにだけ使える。
 * プロジェクトは、どちらも、そのリポジトリをメインにして本人がカードで確定したものである
 */
async function onboardingConfirmationsOf(api: Api, { files, digest }: OnboardingContent, destination: ConfirmedDestination, repository: FoundRepository, isMade: boolean): Promise<string[]> {
  const marks = await marksOf(api, digest);
  // GitHub の作成の時刻は秒までなので、秒でそろえて比べる
  const isMadeAfter = (at: string): boolean => isMade && repository.visibility === "private" && Date.parse(repository.created_at) >= Math.floor(Date.parse(at) / 1000) * 1000;
  return [
    ...marks.filter((row) => (isEmpty(row) ? isMadeAfter(row.created_at) : isSameDestination(row.destination, destination))),
    ...(await marksOf(api, repositoryBoundDigest(files, repository))).filter(isEmpty),
  ].map(({ confirmation_id }) => confirmation_id);
}

/** この移行の、今の中身と渡す先に今も使える印の ID（新しい順） */
export async function usableConfirmationsOf(api: Api, record: DevelopmentRecord, handed: Handed, { project, team }: Destination, repository: FoundRepository): Promise<string[]> {
  const to: ConfirmedDestination = { repository_id: repository.id, visibility: repository.visibility, project_id: project.project_id, team_id: team.team_id };
  return record.from === "onboarding" ? await onboardingConfirmationsOf(api, handed, to, repository, record.repository?.made === true) : await confirmationsOf(api, handed.digest, to);
}

/** この中身で「作り始める」が押されたか。リポジトリがまだ無ければ、渡す先が空の印だけを数える。渡す先に使えるかは、外へ書く前に onboardingConfirmationsOf が見る */
export async function isPressed(api: Api, { files, digest }: OnboardingContent, repository: FoundRepository | null): Promise<boolean> {
  const marks = await marksOf(api, digest);
  return repository === null ? marks.some(isEmpty) : marks.length > 0 || (await marksOf(api, repositoryBoundDigest(files, repository))).some(isEmpty);
}

export const machinesOf = async (api: Api) => await pagesOf("PC の一覧を読めない", async () => await api.call("machines.list", [{}]));

/** PC をプロジェクトのチームに使えるようにする。動いているものは止めない */
export async function enableTeam(api: Api, machineId: MachineId, teamId: ConfirmedDestination["team_id"]): Promise<void> {
  const what = "PC をプロジェクトのチームに使えるようにできない";
  const changed = await callOne(what, async () => await api.call("machine_teams.update", [{ machine_id: machineId, team_id: teamId, use: "on" }]));
  if (!changed.ok) throw unknown(what, changed.reason);
}

export const sessionsOf = async (api: Api) => await pagesOf("セッションの一覧を読めない", async () => await api.call("session_containers.list", [{}]));

/** ndf-home のプロジェクトの ID と、テーマのフォルダと名前 */
export async function homeOf(api: Api, home: string) {
  const [project] = await projectsWithMain(api, home);
  if (project === undefined) throw unknown("ndf-home のプロジェクトを読めない", "見えるプロジェクトに無い");
  const sets = await pagesOf("テーマの一覧を読めない", async () => await api.call("themes.list", [{ project_id: project.project_id }]));
  return { projectId: project.project_id, themes: sets.flatMap(({ themes }) => themes) };
}

/** 開発に要るもののうち、プロジェクトに足りないもの。値は読まない */
export async function missingOf(api: Api, needs: DevelopmentNeeds, { project: { project_id }, team: { team_id }, repositories }: Destination): Promise<DevelopmentNeeds> {
  const what = "シークレットの一覧を読めない";
  const holders = [{ holder: "project", project_id }, { holder: "team", team_id }, { holder: "user" }] as const;
  const lists = needs.secrets.length === 0 ? [] : await Promise.all(holders.map(async (holder) => await pagesOf(what, async (page) => await api.call("secrets.list", [{ ...holder, ...page }]))));
  // project_ids が null なのは、置き場がプロジェクトのもの
  const given = new Set(lists.flat().filter((secret) => secret.has_value && (secret.project_ids?.includes(project_id) ?? true)).map(({ name }) => name));
  return { secrets: needs.secrets.filter(({ name }) => !given.has(name)), repositories: needs.repositories.filter(({ name }) => !repositories.some((repository) => isSameRepository(name, repository))) };
}

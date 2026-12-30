import type { ResultOf } from "@nd-factory/contracts/operation";
import type { OPERATIONS } from "@nd-factory/contracts/operations";
import { refusedBackupItems, type SettingsBackupFile, type SettingsBackupItem } from "@nd-factory/contracts/settings-backup";
import { sameNdfValue } from "@nd-factory/core/ndf-setting";
import { secretPlace, type SettingsItems } from "./settings-backup.ts";

// 控えの項目と、このサーバーの今の設定を比べる（docs/nd-factory/detail/settings-backup.md の「控えとの差分」）。
// 渡すのは、控えの検査を通った項目だけ。今の値も同じ検査を通し、通らない値は「返さない」とだけ示す

type GetOp = Extract<(typeof OPERATIONS)[number], { name: "settings_backups.get" }>;
/** 控えと今の設定の比較。応答の、控えの状態（backup）を除いたもの */
export type SettingsBackupResult = Omit<Extract<ResultOf<GetOp>, { ok: true }>["item"], "backup">;
export type Difference = SettingsBackupResult["differences"][number];
type Refused = SettingsBackupResult["refused"][number];
type SecretToRegister = SettingsBackupResult["secrets"][number];

/** 検査を通った控えの項目と、ファイルの中の位置 */
export type Indexed<T> = { readonly index: number; readonly item: T };
export type BackupItems = { readonly [F in SettingsBackupFile]: readonly Indexed<SettingsBackupItem<F>>[] };
// accountGroups は、本人がこのサーバーで追加したアカウントグループの ID
type Current = { readonly items: SettingsItems; readonly registered: ReadonlySet<string>; readonly accountGroups: ReadonlySet<string> };
type Team = SettingsBackupItem<"teams">;
type Project = SettingsBackupItem<"projects">;
type Repository = Project["repositories"][number];
type Secret = SettingsBackupItem<"secrets">;

// ファイルの中で項目 1 つを見分ける値。同じ値の 2 つ目からは、どちらを取り込むかが決まらないので受けない
const IDENTITY: { readonly [F in SettingsBackupFile]: (item: SettingsBackupItem<F>) => string } = {
  ndf_user: ({ key }) => key,
  account: (item) => (item.key === "notification" ? JSON.stringify([item.kind, item.show_details, item.digest, item.digest_hours]) : item.key),
  teams: ({ team_id }) => team_id,
  projects: ({ project_id }) => project_id,
  secrets: secretPlace,
};

function unique<F extends SettingsBackupFile>(file: F, given: BackupItems[F], refused: Refused[]): Indexed<SettingsBackupItem<F>>[] {
  const seen = new Set<string>();
  return (given as readonly Indexed<SettingsBackupItem<F>>[]).filter(({ index, item }) => {
    const identity = IDENTITY[file](item);
    if (!seen.has(identity)) return seen.add(identity);
    refused.push({ file, index, reason: "duplicated", key: null });
    return false;
  });
}

// GitHub で名前を変えたリポジトリも同じとみなす。数の ID がどちらかに無ければ、名前で比べる
export const sameGithubRepository = (a: Repository, b: Repository): boolean =>
  a.github_id !== undefined && b.github_id !== undefined ? a.github_id === b.github_id : a.github_repo.toLowerCase() === b.github_repo.toLowerCase();
const sameRepository = (a: Repository, b: Repository): boolean => a.primary === b.primary && sameGithubRepository(a, b);
const sameRepositories = (a: readonly Repository[], b: readonly Repository[]): boolean => a.length === b.length && a.every((one) => b.some((other) => sameRepository(one, other)));

// サーバーが違えば ID も違うので、ID の次に、チームは名前と 1 人だけのチームの印で、プロジェクトはメインのリポジトリで引き当てる
const teamOf = (team: Team, all: readonly Team[]): Team | undefined => all.find((one) => one.team_id === team.team_id) ?? all.find((one) => one.name === team.name && one.solo === team.solo);

function projectOf(project: Project, teamId: string | undefined, all: readonly Project[]): Project | undefined {
  const main = project.repositories.find(({ primary }) => primary);
  const same = main === undefined ? [] : all.filter((one) => one.repositories.some((repository) => sameRepository(repository, main)));
  return all.find((one) => one.project_id === project.project_id) ?? same.find((one) => one.team_id === teamId) ?? same[0];
}

const withoutIds = ({ name, repositories, shared_documents }: Project) => ({ name, repositories, ...(shared_documents === undefined ? {} : { shared_documents }) });

/** 控えと今の設定を比べる間に使うもの。取り込めない項目は、見つけた順に refused へ足す */
type Comparison = { readonly given: BackupItems; readonly current: SettingsItems; readonly refused: Refused[]; readonly shown: <T>(now: T | undefined) => { readonly current: T | null; readonly current_withheld: boolean } };
/** 控えの ID から引く、控えの名前と、当たるこのサーバーのもの */
type Matches<T> = ReadonlyMap<string, { readonly name: string; readonly now: T | undefined }>;

/** 今の値のうち、応答に出せないものを伏せる */
function shownOf(current: SettingsItems): Comparison["shown"] {
  const withheld = new Set<unknown>((["ndf_user", "teams", "projects"] as const).flatMap((file) => refusedBackupItems(file, current[file]).map(({ index }) => current[file][index])));
  return (now) => (now === undefined || withheld.has(now) ? { current: null, current_withheld: now !== undefined } : { current: now, current_withheld: false });
}

function ndfDifferences({ given, current, refused, shown }: Comparison, ndfRefusal: (key: string, value: string) => Refused["reason"] | null): Difference[] {
  return unique("ndf_user", given.ndf_user, refused).flatMap(({ index, item }): Difference[] => {
    const now = current.ndf_user.find(({ key }) => key === item.key);
    if (sameNdfValue(now?.value ?? null, item.value)) return [];
    const reason = ndfRefusal(item.key, item.value);
    if (reason !== null) {
      refused.push({ file: "ndf_user", index, reason, key: item.key });
      return [];
    }
    const { current: visible, current_withheld } = shown(now);
    return [{ file: "ndf_user", index, key: item.key, current: visible?.value ?? null, current_withheld, backup: item.value }];
  });
}

function accountDifferences({ given, current, refused }: Comparison): Difference[] {
  return unique("account", given.account, refused).flatMap(({ index, item }): Difference[] => {
    const same = current.account.filter((one) => one.key === item.key && (one.key !== "notification" || item.key !== "notification" || one.kind === item.kind));
    const isSame = same.some((one) => (one.key === "notification" ? IDENTITY.account(one) === IDENTITY.account(item) : item.key !== "notification" && one.value === item.value));
    return isSame ? [] : [{ file: "account", index, current: same, backup: item }];
  });
}

function compareTeams({ given, current, refused, shown }: Comparison): { readonly differences: Difference[]; readonly teams: Matches<Team> } {
  const compared = unique("teams", given.teams, refused).map(({ index, item }) => ({ index, item, now: teamOf(item, current.teams) }));
  return {
    differences: compared.flatMap(({ index, item, now }): Difference[] => (now?.name !== item.name || now.solo !== item.solo ? [{ file: "teams", index, ...shown(now), backup: item }] : [])),
    teams: new Map(compared.map(({ item, now }) => [item.team_id, { name: item.name, now }])),
  };
}

const sameProject = (now: Project | undefined, item: Project): boolean =>
  now?.name === item.name && sameRepositories(now.repositories, item.repositories) && now.shared_documents?.toLowerCase() === item.shared_documents?.toLowerCase();

function compareProjects({ given, current, refused, shown }: Comparison, teams: Matches<Team>): { readonly differences: Difference[]; readonly projects: Matches<Project> } {
  const compared = unique("projects", given.projects, refused).map(({ index, item }) => {
    // チームの項目を受けなかったときも、同じサーバーの控えなら ID がそのまま当たる
    const teamId = (teams.get(item.team_id)?.now ?? current.teams.find(({ team_id }) => team_id === item.team_id))?.team_id;
    return { index, item, teamId, now: projectOf(item, teamId, current.projects) };
  });
  const differences = compared.flatMap(({ index, item, teamId, now }): Difference[] => {
    const isAssigned = now !== undefined && now.team_id === teamId;
    if (isAssigned && sameProject(now, item)) return [];
    const { current: visible, current_withheld } = shown(now);
    return [
      {
        file: "projects",
        index,
        current: visible === null ? null : { project_id: visible.project_id, ...withoutIds(visible) },
        current_withheld,
        backup: withoutIds(item),
        team_to_confirm: isAssigned ? null : { backup_team: teams.get(item.team_id)?.name ?? null, team_id: teamId ?? null },
      },
    ];
  });
  return { differences, projects: new Map(compared.map(({ item, now }) => [item.project_id, { name: item.name, now }])) };
}

/** 本人のシークレットのアカウントグループ。ID がこのサーバーのものに当たらなければ、登録するときに本人が選ぶ */
function groupOf(item: Secret, accountGroups: Current["accountGroups"]): SecretToRegister["account_group"] {
  if (item.holder !== "user" || item.account_group === undefined) return undefined;
  return item.account_group === "any" || accountGroups.has(item.account_group) ? item.account_group : "choose";
}

/** 控えのシークレットを、このサーバーの置き場と渡すプロジェクトの ID で書き直したもの。当たる置き場かアカウントグループが無ければ null */
function secretHere(item: Secret, account_group: SecretToRegister["account_group"], teams: Matches<Team>, projects: Matches<Project>): Secret | null {
  const common = { name: item.name, kind: item.kind, delivery: item.delivery };
  if (item.holder === "project") {
    const project_id = projects.get(item.project_id)?.now?.project_id;
    return project_id === undefined ? null : { holder: "project", project_id, ...common };
  }
  const project_ids = item.project_ids.map((id) => projects.get(id)?.now?.project_id ?? id).sort();
  if (item.holder === "user") {
    if (account_group === "choose") return null;
    return { holder: "user", ...common, project_ids, ...(account_group === undefined ? {} : { account_group }) };
  }
  const team_id = teams.get(item.team_id)?.now?.team_id;
  return team_id === undefined ? null : { holder: "team", team_id, ...common, project_ids };
}

const projectIds = (secret: Secret): string => JSON.stringify(secret.holder === "project" ? [] : secret.project_ids);
const sameSecret = (now: Secret, wanted: Secret): boolean => now.kind === wanted.kind && now.delivery === wanted.delivery && projectIds(now) === projectIds(wanted);

function nameOfHolder(item: Secret, teams: Matches<Team>, projects: Matches<Project>): string | null {
  if (item.holder === "user") return null;
  return (item.holder === "team" ? teams.get(item.team_id) : projects.get(item.project_id))?.name ?? null;
}

function secretsToRegister({ given, current, refused }: Comparison, { registered, accountGroups }: Current, teams: Matches<Team>, projects: Matches<Project>): SecretToRegister[] {
  return unique("secrets", given.secrets, refused).flatMap(({ index, item }) => {
    const account_group = groupOf(item, accountGroups);
    const wanted = secretHere(item, account_group, teams, projects);
    const now = wanted === null ? undefined : current.secrets.find((one) => secretPlace(one) === secretPlace(wanted));
    const isRegistered = now !== undefined && registered.has(secretPlace(now));
    if (isRegistered && wanted !== null && sameSecret(now, wanted)) return [];
    const { name, kind, delivery, holder } = item;
    const names = item.holder === "project" ? [] : item.project_ids.map((id) => projects.get(id)?.name ?? null);
    return [{ index, name, kind, delivery, holder, holder_name: nameOfHolder(item, teams, projects), ...(account_group === undefined ? {} : { account_group }), projects: names, registered: isRegistered }];
  });
}

/** 差分・登録し直すシークレット・取り込めない項目。控えに無くこのサーバーにだけある設定は、取り込みで変わらないので返さない */
export function diffSettings(
  given: BackupItems,
  current: Current,
  ndfRefusal: (key: string, value: string) => Refused["reason"] | null,
): Pick<SettingsBackupResult, "differences" | "secrets" | "refused"> {
  const refused: Refused[] = [];
  const comparison: Comparison = { given, current: current.items, refused, shown: shownOf(current.items) };
  // refused の並びは、この順で決まる
  const ndf = ndfDifferences(comparison, ndfRefusal);
  const account = accountDifferences(comparison);
  const { differences: teamDifferences, teams } = compareTeams(comparison);
  const { differences: projectDifferences, projects } = compareProjects(comparison, teams);
  const secrets = secretsToRegister(comparison, current, teams, projects);
  return { differences: [...ndf, ...account, ...teamDifferences, ...projectDifferences], secrets, refused };
}

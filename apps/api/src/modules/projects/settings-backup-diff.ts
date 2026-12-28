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

/** 差分・登録し直すシークレット・取り込めない項目。控えに無くこのサーバーにだけある設定は、取り込みで変わらないので返さない */
export function diffSettings(
  given: BackupItems,
  { items: current, registered, accountGroups }: Current,
  ndfRefusal: (key: string, value: string) => Refused["reason"] | null,
): Pick<SettingsBackupResult, "differences" | "secrets" | "refused"> {
  const refused: Refused[] = [];
  const differences: Difference[] = [];
  // 今の値のうち、応答に出せないもの
  const withheld = new Set<unknown>((["ndf_user", "teams", "projects"] as const).flatMap((file) => refusedBackupItems(file, current[file]).map(({ index }) => current[file][index])));
  const shown = <T>(now: T | undefined): { readonly current: T | null; readonly current_withheld: boolean } => (now === undefined || withheld.has(now) ? { current: null, current_withheld: now !== undefined } : { current: now, current_withheld: false });

  for (const { index, item } of unique("ndf_user", given.ndf_user, refused)) {
    const now = current.ndf_user.find(({ key }) => key === item.key);
    if (sameNdfValue(now?.value ?? null, item.value)) continue;
    const reason = ndfRefusal(item.key, item.value);
    if (reason !== null) refused.push({ file: "ndf_user", index, reason, key: item.key });
    else {
      const { current: visible, current_withheld } = shown(now);
      differences.push({ file: "ndf_user", index, key: item.key, current: visible?.value ?? null, current_withheld, backup: item.value });
    }
  }

  for (const { index, item } of unique("account", given.account, refused)) {
    const same = current.account.filter((one) => one.key === item.key && (one.key !== "notification" || item.key !== "notification" || one.kind === item.kind));
    if (!same.some((one) => (one.key === "notification" ? IDENTITY.account(one) === IDENTITY.account(item) : item.key !== "notification" && one.value === item.value))) differences.push({ file: "account", index, current: same, backup: item });
  }

  // 控えの ID から、当たるこのサーバーのものを引く
  const teams = new Map<string, Team | undefined>();
  const teamNames = new Map<string, string>();
  for (const { index, item } of unique("teams", given.teams, refused)) {
    const now = teamOf(item, current.teams);
    teams.set(item.team_id, now);
    teamNames.set(item.team_id, item.name);
    if (now?.name !== item.name || now.solo !== item.solo) differences.push({ file: "teams", index, ...shown(now), backup: item });
  }

  const projects = new Map<string, Project | undefined>();
  const projectNames = new Map<string, string>();
  for (const { index, item } of unique("projects", given.projects, refused)) {
    // チームの項目を受けなかったときも、同じサーバーの控えなら ID がそのまま当たる
    const teamId = (teams.get(item.team_id) ?? current.teams.find(({ team_id }) => team_id === item.team_id))?.team_id;
    const now = projectOf(item, teamId, current.projects);
    projects.set(item.project_id, now);
    projectNames.set(item.project_id, item.name);
    const isAssigned = now !== undefined && now.team_id === teamId;
    const isSame = now?.name === item.name && sameRepositories(now.repositories, item.repositories) && now.shared_documents?.toLowerCase() === item.shared_documents?.toLowerCase();
    if (isAssigned && isSame) continue;
    const { current: visible, current_withheld } = shown(now);
    differences.push({
      file: "projects",
      index,
      current: visible === null ? null : { project_id: visible.project_id, ...withoutIds(visible) },
      current_withheld,
      backup: withoutIds(item),
      team_to_confirm: isAssigned ? null : { backup_team: teamNames.get(item.team_id) ?? null, team_id: teamId ?? null },
    });
  }

  // 本人のシークレットのアカウントグループ。ID がこのサーバーのものに当たらなければ、登録するときに本人が選ぶ
  const groupOf = (item: Secret): SecretToRegister["account_group"] => {
    if (item.holder !== "user" || item.account_group === undefined) return undefined;
    return item.account_group === "any" || accountGroups.has(item.account_group) ? item.account_group : "choose";
  };
  // 控えのシークレットを、このサーバーの置き場と渡すプロジェクトの ID で書き直したもの。当たる置き場かアカウントグループが無ければ null
  const here = (item: Secret): Secret | null => {
    const common = { name: item.name, kind: item.kind, delivery: item.delivery };
    if (item.holder === "project") {
      const project_id = projects.get(item.project_id)?.project_id;
      return project_id === undefined ? null : { holder: "project", project_id, ...common };
    }
    const project_ids = item.project_ids.map((id) => projects.get(id)?.project_id ?? id).sort();
    if (item.holder === "user") {
      const account_group = groupOf(item);
      if (account_group === "choose") return null;
      return { holder: "user", ...common, project_ids, ...(account_group === undefined ? {} : { account_group }) };
    }
    const team_id = teams.get(item.team_id)?.team_id;
    return team_id === undefined ? null : { holder: "team", team_id, ...common, project_ids };
  };
  const projectIds = (secret: Secret): string => JSON.stringify(secret.holder === "project" ? [] : secret.project_ids);
  const nameOfHolder = (item: Secret): string | null => {
    if (item.holder === "user") return null;
    return (item.holder === "team" ? teamNames.get(item.team_id) : projectNames.get(item.project_id)) ?? null;
  };
  const secrets = unique("secrets", given.secrets, refused).flatMap(({ index, item }) => {
    const wanted = here(item);
    const now = wanted === null ? undefined : current.secrets.find((one) => secretPlace(one) === secretPlace(wanted));
    const isRegistered = now !== undefined && registered.has(secretPlace(now));
    if (isRegistered && wanted !== null && now.kind === wanted.kind && now.delivery === wanted.delivery && projectIds(now) === projectIds(wanted)) return [];
    const { name, kind, delivery, holder } = item;
    const account_group = groupOf(item);
    return [{ index, name, kind, delivery, holder, holder_name: nameOfHolder(item), ...(account_group === undefined ? {} : { account_group }), projects: item.holder === "project" ? [] : item.project_ids.map((id) => projectNames.get(id) ?? null), registered: isRegistered }];
  });
  return { differences, secrets, refused };
}

import type { SecretRow } from "@nd-factory/contracts/rows/secrets";
import { userCodec, type UserRow } from "@nd-factory/contracts/rows/users";
import { SETTINGS_BACKUP_PATHS, type SettingsBackupFile, type SettingsBackupItem, type SettingsBackupRefusal, type SettingsBackupStamp, writeSettingsBackup } from "@nd-factory/contracts/settings-backup";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readUserSettings } from "../local/ndf-setting-changes.ts";
import { destinationsOf, receivingOf } from "../notices/deliver.ts";
import { secretRowsOf } from "../secrets/delivery.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { readTeam } from "../teams/teams.ts";
import { createProjectsOfTeams, load, loadProject, repositoriesOf } from "./rows.ts";

// 設定の控えの中身を DB から組む（docs/nd-factory/detail/settings-backup.md の「ndf-home の控えと引継ぎ」）。
// 行をそのまま写さず、控えに入れると決めた列だけを選ぶ。シークレットは名前の行だけを読み、値の行を読まない。
// 呼ぶのは、控えの中身をマシンへ渡す部品（../local/settings-backups.ts）と、控えとの差分を返す操作（settings-backup-get.ts）。GitHub へ書くのは nd ランタイム

/** 控えのファイル 1 つ */
export type BackupFileText = { readonly path: (typeof SETTINGS_BACKUP_PATHS)[SettingsBackupFile]; readonly text: string };
/** 検査に通らず、控えに書かなかった項目。値と名前は返さない */
export type SkippedSetting = { readonly file: SettingsBackupFile; readonly reason: SettingsBackupRefusal };

export type SettingsItems = { readonly [F in SettingsBackupFile]: readonly SettingsBackupItem<F>[] };

// 中身が同じなら同じ並びにし、差分に順の違いを出さない
const byKey = <T>(items: readonly T[], keyOf: (item: T) => string): T[] => items.map((item) => ({ item, key: keyOf(item) })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map(({ item }) => item);

const chosen = (user: UserRow | undefined) =>
  [
    { key: "language", value: user?.language },
    { key: "conversation_language", value: user?.conversation_language },
    { key: "time_zone", value: user?.time_zone },
    { key: "color_theme", value: user?.color_theme },
  ].filter((item) => item.value !== undefined) as SettingsBackupItem<"account">[];

// 通知先の種類と受け取り方。同じ組は 1 つにまとめ、通知先（ブラウザー）の数を残さない
async function notifications(db: Db, userId: string): Promise<SettingsBackupItem<"account">[]> {
  const found = (await destinationsOf(db, userId)).map(({ row }) => ({
    key: "notification" as const,
    kind: row.kind,
    ...receivingOf(row),
  }));
  return byKey([...new Map(found.map((item) => [JSON.stringify(item), item])).values()], (item) => JSON.stringify(item));
}

// 本人が持ち主であるチーム
async function ownedTeams(db: Db, userId: Id<"usr">): Promise<SettingsBackupItem<"teams">[]> {
  const owned = (await createSeatsOf(db)(userId)).filter((seat) => seat.role === "owner");
  const teams = await Promise.all(owned.map((seat) => readTeam(db, seat.teamId)));
  return byKey(
    teams.flatMap((team) => (team === null ? [] : [{ team_id: team.row.team_id, name: team.row.name, ...(team.row.solo === true ? { solo: true as const } : {}) }])),
    (team) => team.team_id,
  );
}

async function projectsOf(db: Db, teams: readonly SettingsBackupItem<"teams">[]): Promise<SettingsBackupItem<"projects">[]> {
  const found = await createProjectsOfTeams(db)(teams.map((team) => team.team_id as Id<"team">));
  const projects = await Promise.all(
    found.map(async ({ projectId, teamId }) => {
      const [project, repositories] = await Promise.all([loadProject(db, projectId), repositoriesOf(db, projectId)]);
      // 読む間に別のチームへ移ったプロジェクトは、そのチームのものなので書かない
      if (project?.row.current_team_id !== teamId) return [];
      const { name, shared_documents } = project.row;
      return [
        {
          project_id: projectId,
          team_id: teamId,
          name,
          repositories: byKey(
            repositories.map(({ row }) => ({ ...(row.github_id === undefined ? {} : { github_id: row.github_id }), github_repo: row.github_repo, primary: row.primary })),
            (repository) => repository.github_repo.toLowerCase(),
          ),
          ...(shared_documents === undefined ? {} : { shared_documents: shared_documents.github_repo }),
        },
      ];
    }),
  );
  return byKey(projects.flat(), (project) => project.project_id);
}

/** シークレット 1 つを見分ける値。置き場（本人なら user、ほかはチームかプロジェクトの ID）と名前に、初めのもののほかのアカウントグループを足す */
export function secretPlace(secret: SettingsBackupItem<"secrets">): string {
  if (secret.holder !== "user") return `${secret.holder === "team" ? secret.team_id : secret.project_id}/${secret.name}`;
  return `user/${secret.name}${secret.account_group === undefined ? "" : `/${secret.account_group}`}`;
}

// 本人・持ち主のチーム・そのプロジェクトを置き場にするシークレットと、値を登録してあるもの。渡すプロジェクトは、控えに書くものだけにする
async function secretsOf(db: Db, userId: string, teams: readonly SettingsBackupItem<"teams">[], projects: readonly SettingsBackupItem<"projects">[]): Promise<{ readonly items: SettingsBackupItem<"secrets">[]; readonly registered: ReadonlySet<string> }> {
  const written = new Set(projects.map((project) => project.project_id));
  const common = ({ name, kind, delivery }: SecretRow) => ({ name, kind, delivery });
  const given = (row: SecretRow) => ({ project_ids: (row.project_ids ?? []).filter((id) => written.has(id)).sort() });
  const grouped = ({ account_group }: SecretRow) => (account_group === undefined ? {} : { account_group });
  const held = (row: SecretRow, item: SettingsBackupItem<"secrets">) => ({ item, hasValue: row.has_value });
  const groups = await Promise.all([
    secretRowsOf(db, userId).then((rows) => rows.map((row) => held(row, { holder: "user", ...common(row), ...given(row), ...grouped(row) }))),
    ...teams.map(async ({ team_id }) => (await secretRowsOf(db, team_id)).map((row) => held(row, { holder: "team", team_id, ...common(row), ...given(row) }))),
    // 前のチームが登録した行は、今の持ち主に見せない
    ...projects.map(async ({ project_id, team_id }) => (await secretRowsOf(db, project_id)).filter((row) => row.team_id === team_id).map((row) => held(row, { holder: "project", project_id, ...common(row) }))),
  ]);
  return {
    items: groups.flatMap((group) => byKey(group.map(({ item }) => item), secretPlace)),
    registered: new Set(groups.flat().filter(({ hasValue }) => hasValue).map(({ item }) => secretPlace(item))),
  };
}

export const SETTINGS_BACKUP_FILES = Object.keys(SETTINGS_BACKUP_PATHS) as SettingsBackupFile[];

/** 控えに入れると決めた、このサーバーの今の設定。検査の前なので、秘密の形の文字を含み得る。registered は値を登録してあるシークレットの置き場と名前 */
export async function readCurrentSettings(db: Db, userId: Id<"usr">): Promise<{ readonly items: SettingsItems; readonly registered: ReadonlySet<string> }> {
  const [ndf, user, notices, teams] = await Promise.all([readUserSettings(db, userId), load(db, userCodec, { pk: `USER#${userId}`, sk: "USER" }, "users"), notifications(db, userId), ownedTeams(db, userId)]);
  const projects = await projectsOf(db, teams);
  const secrets = await secretsOf(db, userId, teams, projects);
  const items: SettingsItems = {
    ndf_user: byKey(ndf?.values ?? [], (setting) => setting.key),
    account: [...chosen(user?.row), ...notices],
    teams,
    projects,
    secrets: secrets.items,
  };
  return { items, registered: secrets.registered };
}

/** 本人の設定の控えの全部のファイルを組む。検査に通らない項目は書かず、skipped に理由を返す */
export async function buildSettingsBackup(db: Db, userId: Id<"usr">, by: SettingsBackupStamp): Promise<{ readonly files: readonly BackupFileText[]; readonly skipped: readonly SkippedSetting[] }> {
  const { items } = await readCurrentSettings(db, userId);
  const written = SETTINGS_BACKUP_FILES.map((file) => ({ file, ...writeSettingsBackup(file, by, items[file]) }));
  return {
    files: written.map(({ file, text }) => ({ path: SETTINGS_BACKUP_PATHS[file], text })),
    skipped: written.flatMap(({ file, refused }) => refused.map(({ reason }) => ({ file, reason }))),
  };
}

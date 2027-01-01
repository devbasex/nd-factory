import { readSettingsBackup, SETTINGS_BACKUP_PATHS, type SettingsBackupFile, type SettingsBackupItem } from "@nd-factory/contracts/settings-backup";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { userValueCheck } from "../local/ndf-setting-changes.ts";
import { settingsBackupStatus } from "../local/settings-backups.ts";
import { addedGroupsOf } from "../secrets/account-groups.ts";
import { BLOB_FIELDS, blobTextOf, readingAt, recordOf, refuse, textOf } from "./documents.ts";
import type { GithubApp, GithubContents } from "./github-app.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { personOf, repositoriesOf, workProjectOf } from "./rows.ts";
import { readCurrentSettings, SETTINGS_BACKUP_FILES } from "./settings-backup.ts";
import { type BackupItems, diffSettings, type Indexed, type SettingsBackupResult } from "./settings-backup-diff.ts";
import { currentRepository } from "./work-repository.ts";

// settings_backups.get。本人の ndf-home の設定の控えを読み、このサーバーの今の設定との差分を返す（docs/nd-factory/detail/settings-backup.md の
// 「控えとの差分」）。差分から案を作る操作（../local/setting-plans-import.ts）と、止めた控えを選ぶ操作（settings-backup-choose.ts）も、同じ読み方を通す。DB には何も書かない。控えの中身と外した項目の値は、ログにも例外の文にも出さない

type FileState = SettingsBackupResult["files"][number];
type ReadFile<F extends SettingsBackupFile> = { readonly state: FileState; readonly items: readonly Indexed<SettingsBackupItem<F>>[]; readonly refused: SettingsBackupResult["refused"] };

// 控えを書く先の既定のブランチの、控えのファイルを 1 回で読む
const SELECTION = `home: defaultBranchRef { target { ... on Commit { oid ${SETTINGS_BACKUP_FILES.map((file) => `${file}: file(path: "${SETTINGS_BACKUP_PATHS[file]}") { object { ... on Blob { ${BLOB_FIELDS} } } }`).join(" ")} } } }`;

async function readFile<F extends SettingsBackupFile>(github: GithubContents, commit: Readonly<Record<string, unknown>>, file: F): Promise<ReadFile<F>> {
  const refusedFile = (reason: Extract<FileState, { state: "refused" }>["reason"]): ReadFile<F> => ({ state: { file, state: "refused", reason }, items: [], refused: [] });
  const blob = recordOf(commit[file])["object"];
  if (blob === null || blob === undefined) return { state: { file, state: "missing" }, items: [], refused: [] };
  const body = await blobTextOf(github, recordOf(blob));
  if ("refused" in body) return refusedFile(body.refused.reason === "document_too_large" ? "too_large" : "not_json");
  const read = readSettingsBackup(file, body.text);
  if (!read.ok) return refusedFile(read.reason);
  const { items, refused, server_id, written_at } = read;
  const out = new Set(refused.map(({ index }) => index));
  const indexes = Array.from({ length: items.length + refused.length }, (_, index) => index).filter((index) => !out.has(index));
  return {
    state: { file, state: "read", server_id, written_at },
    items: items.map((item, k) => ({ index: indexes[k]!, item })),
    refused: refused.map(({ index, reason }) => ({ file, index, reason, key: null })),
  };
}

/** 本人の ndf-home の控えを既定のブランチの先頭から読み、検査と今の設定との比較を済ませて read に渡す。読めないものは理由で断る */
export async function readingBackup(deps: { readonly github?: Pick<GithubApp, "contents" | "installation"> | null }, ctx: HandlerContext, { userId, projectId }: { readonly userId: Id<"usr">; readonly projectId: string }, read: (backup: SettingsBackupResult) => Promise<HandlerOutput>): Promise<HandlerOutput> {
  const primary = (await repositoriesOf(ctx.db, projectId)).find(({ row }) => row.primary);
  if (primary === undefined) throw new Error("主のリポジトリが無いプロジェクト");
  return readingAt(deps, await currentRepository(deps.github, primary.row), "contents", async (github) => {
    // private と確かめてから、中身を読む（I38）
    if ((await github.query("visibility"))["visibility"] !== "PRIVATE") return refuse("repository_not_private");
    const commit = recordOf(recordOf((await github.query(SELECTION))["home"])["target"]);
    const [ndf_user, account, teams, projects, secrets, current, groups, ndfRefusal] = await Promise.all([
      readFile(github, commit, "ndf_user"),
      readFile(github, commit, "account"),
      readFile(github, commit, "teams"),
      readFile(github, commit, "projects"),
      readFile(github, commit, "secrets"),
      readCurrentSettings(ctx.db, userId),
      addedGroupsOf(ctx.db, userId),
      userValueCheck(ctx.db, userId, ctx.clock.epochMs()),
    ]);
    const items: BackupItems = { ndf_user: ndf_user.items, account: account.items, teams: teams.items, projects: projects.items, secrets: secrets.items };
    const files = [ndf_user, account, teams, projects, secrets];
    const found = diffSettings(items, { ...current, accountGroups: new Set(groups.map(({ group_id }) => group_id)) }, ndfRefusal);
    const item: SettingsBackupResult = {
      project_id: projectId,
      commit: commit["oid"] === undefined ? null : textOf(commit["oid"]),
      files: files.map(({ state }) => state),
      ...found,
      refused: [...files.flatMap(({ refused }) => refused), ...found.refused],
    };
    return read(item);
  });
}

export const settingsBackupsGetHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const { project_id } = raw as { readonly project_id: string };
    const userId = personOf(ctx);
    if ((await workProjectOf(ctx.db, userId))?.row.project_id !== project_id) return refuse("not_found", 404);
    return readingBackup(deps, ctx, { userId, projectId: project_id }, async (item) => {
      const backup = await settingsBackupStatus(ctx.db, { userId, projectId: project_id }, ctx.clock.epochMs());
      return { result: { ok: true, item: { ...item, backup } }, writes: [] };
    });
  };

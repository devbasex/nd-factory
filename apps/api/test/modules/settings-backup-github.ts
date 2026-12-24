import { SETTINGS_BACKUP_PATHS, type SettingsBackupFile } from "@nd-factory/contracts/settings-backup";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";

// ndf-home の既定のブランチに置いた設定の控えを返す、偽の GitHub

/** 控えを書いた、別のサーバーの ID と時刻 */
export const BY = { server_id: "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b", written_at: "2026-12-23T00:00:00.000Z" };
export const COMMIT = "a".repeat(40);

/** ファイルごとの項目の並びか、ファイルの文 */
export type BackupFiles = Partial<Record<SettingsBackupFile, readonly unknown[] | string>>;

/** files が null を返すと、コミットの無いリポジトリになる。commit は既定のブランチの先頭、allowed は導入で許したリポジトリの名前 */
export function fakeBackupGithub(files: () => BackupFiles | null | Promise<BackupFiles | null>, { visibility = "PRIVATE", asked = [] as string[], allowed = [] as readonly string[], commit = (): string | Promise<string> => COMMIT } = {}): GithubApp {
  const text = (given: readonly unknown[] | string) => (typeof given === "string" ? given : JSON.stringify({ ...BY, items: given }));
  const blob = (given: readonly unknown[] | string | undefined) => (given === undefined ? null : { object: { oid: "b".repeat(40), byteSize: 1, isBinary: false, isTruncated: false, text: text(given) } });
  return {
    installation: async () => (allowed.length === 0 ? null : { account: "acme", suspended: false, repositories: allowed.map((name, k) => ({ repository_id: k + 1, name, private: true })) }),
    contents: async () => ({
      query: async (selection: string) => {
        asked.push(selection);
        if (selection === "visibility") return { visibility };
        const now = await files();
        return { home: now === null ? null : { target: { oid: await commit(), ...Object.fromEntries((Object.keys(SETTINGS_BACKUP_PATHS) as SettingsBackupFile[]).map((file) => [file, blob(now[file])])) } } };
      },
    }),
  } as unknown as GithubApp;
}

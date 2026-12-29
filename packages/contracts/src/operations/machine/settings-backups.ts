import { z } from "zod";
import { sha256Hex } from "../../rows/common.ts";
import { SETTINGS_BACKUP_PATHS } from "../../settings-backup.ts";
import { commitSha, githubRepo } from "../../values.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#2119");

export const SETTINGS_BACKUPS_OPERATIONS = [
  // 設定の控えの中身を受け取り、書いた結果を返す。中身と要約値は記録に残さない
  self("machine", "machine.settings_backups.get", "write", PERIODIC),
  self("machine", "machine.settings_backups.update", "write"),
] as const;

// ---- 設定の控え（#2119。settings-backup.md の「控えの状態」） ----

export const settingsBackupGetRequest = z.strictObject({});
// 書く中身。digest は中身の要約値で、結果に添えて返す。repository は ndf-home の今の名前。commit は、このサーバーが前に控えを書いたコミットで、
// 1 度も書いていなければ null。nd ランタイムは、そこから控えのファイルが変わっていればマージしない
export const settingsBackupHanded = z.strictObject({
  digest: sha256Hex,
  repository: githubRepo,
  commit: commitSha.nullable(),
  files: z.array(z.strictObject({ path: z.enum(Object.values(SETTINGS_BACKUP_PATHS)), text: z.string().min(1) })).min(1),
});
export type SettingsBackupHanded = z.infer<typeof settingsBackupHanded>;
// backup が null なら、書くものが無いか、ほかのマシンが書いているか、書いてはいけない
export const settingsBackupGetResponse = z.strictObject({ backup: settingsBackupHanded.nullable(), request_interval_seconds: requestIntervalSeconds });
export type SettingsBackupGetResponse = z.infer<typeof settingsBackupGetResponse>;

const pullNumber = z.int().min(1);
// written は既定のブランチへ入った（commit は、控えを書いたコミット。マージのコミットではない。リポジトリの控えが既に同じ中身なら、pull_number は null）、stopped はほかで変わっていたので Pull Request を開いたまま止めた。
// 書けなかったときは送らない。待つ時間が過ぎると、サーバーがもう一度指示を出す
export const settingsBackupUpdateRequest = z.strictObject({
  digest: sha256Hex,
  outcome: z.discriminatedUnion("state", [z.strictObject({ state: z.literal("written"), commit: commitSha, pull_number: pullNumber.nullable() }), z.strictObject({ state: z.literal("stopped"), pull_number: pullNumber })]),
});
export type SettingsBackupUpdateRequest = z.infer<typeof settingsBackupUpdateRequest>;
// closed は、最後に渡したマシンと中身の結果でないので残さなかった
export const settingsBackupUpdateResponse = z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds });
export type SettingsBackupUpdateResponse = z.infer<typeof settingsBackupUpdateResponse>;

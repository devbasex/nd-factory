import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem } from "../operation.ts";
import { heldAccountGroup } from "../rows/account-groups.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { settingsBackupState } from "../rows/local/settings-backups.ts";
import { SETTINGS_BACKUP_FILE_REFUSALS, SETTINGS_BACKUP_ITEMS, SETTINGS_BACKUP_PATHS, SETTINGS_BACKUP_REFUSALS, type SettingsBackupFile } from "../settings-backup.ts";
import { commitSha } from "../values.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { one, PROJECT_A, uuid } from "./samples.ts";

// F43: 本人の ndf-home の設定の控えと、このサーバーの今の設定との差分（docs/nd-factory/detail/settings-backup.md の「控えとの差分」）。読むだけで、何も書かない
const { read } = ownedBy("#2120");
// 止めた控えを、取り込んだ後に書き直すか、こちらで上書きするかを本人が選ぶ（同じ文書の「止めた控えの選び方」）
const { human } = ownedBy("#2140");

export const settingsBackupFile = z.enum(Object.keys(SETTINGS_BACKUP_PATHS) as [SettingsBackupFile, ...SettingsBackupFile[]]);
// index は、ファイルの items の中の位置（0 から）。応答の commit と合わせて、控えの項目 1 つを指す
export const settingsBackupIndex = z.int().min(0);
const [file, index] = [settingsBackupFile, settingsBackupIndex];
// このサーバーの今の値に、秘密の形などの控えに入れない文字が含まれるので、値を返さない
const current_withheld = z.boolean();
const { account, teams: team, projects, secrets } = SETTINGS_BACKUP_ITEMS;
const project = projects.omit({ project_id: true, team_id: true });
const secret = z.strictObject({ name: secrets.options[0].shape.name, kind: secrets.options[0].shape.kind, delivery: secrets.options[0].shape.delivery });

// 取り込める差分の 1 件。値の無い今の設定は null
const difference = z.discriminatedUnion("file", [
  z.strictObject({ file: z.literal("ndf_user"), index, key: z.string(), current: z.string().nullable(), current_withheld, backup: z.string() }),
  // 通知は、同じ種類の受け取り方が複数あり得る
  z.strictObject({ file: z.literal("account"), index, current: z.array(account), backup: account }),
  z.strictObject({ file: z.literal("teams"), index, current: team.nullable(), current_withheld, backup: team }),
  z.strictObject({
    file: z.literal("projects"),
    index,
    current: project.extend({ project_id: idOf("prj") }).nullable(),
    current_withheld,
    backup: project,
    // チームへの割り当て。取り込まず、人が確定する（P2）。backup_team は控えのチームの名前、team_id はそれに当たるこのサーバーのチームで、分からなければ null。今の割り当てと同じなら、欄ごと null
    team_to_confirm: z.strictObject({ backup_team: z.string().nullable(), team_id: idOf("team").nullable() }).nullable(),
  }),
]);

// 登録し直すシークレット。値は控えに無い。registered が真なら値は登録済みで、種類か渡し方だけが違う
export const secretToRegister = z.strictObject({
  index,
  ...secret.shape,
  holder: z.enum(["user", "team", "project"]),
  // 置き場のチームかプロジェクトの、控えの中の名前。本人の置き場か、控えから分からなければ null
  holder_name: z.string().nullable(),
  // 本人のシークレットのアカウントグループの ID か any。choose は、控えの ID に当たるものがこのサーバーに無く、登録するときに本人が選ぶ印。
  // 初めのアカウントグループのものと、本人のものでないシークレットには無い
  account_group: z.union([heldAccountGroup, z.literal("choose")]).optional(),
  // 渡すプロジェクトの、控えの中の名前。分からないものは null
  projects: z.array(z.string().nullable()),
  registered: z.boolean(),
});

const settingsBackup = z.strictObject({
  project_id: idOf("prj"),
  // このサーバーが書く控えの状態。書いた後に設定が変わっていれば pending。written_at は最後に書いた時刻で、まだ書いていないか分からなければ null
  backup: z.strictObject({ state: settingsBackupState, written_at: at.nullable() }),
  // 読んだコミット。まだ 1 つもコミットの無いリポジトリでは null
  commit: commitSha.nullable(),
  // 控えのファイルごとの、書いたサーバーのランダムな ID と時刻。全体を受けないファイルは理由だけを返す
  files: z.array(
    z.discriminatedUnion("state", [
      z.strictObject({ file, state: z.literal("read"), server_id: uuidValue, written_at: at }),
      z.strictObject({ file, state: z.literal("missing") }),
      z.strictObject({ file, state: z.literal("refused"), reason: z.enum([...SETTINGS_BACKUP_FILE_REFUSALS, "too_large"]) }),
    ]),
  ),
  differences: z.array(difference),
  secrets: z.array(secretToRegister),
  // 取り込めない項目。値は返さない。key は、検査を通った ndf設定のキーだけに付ける
  refused: z.array(z.strictObject({ file, index, reason: z.enum([...SETTINGS_BACKUP_REFUSALS, "duplicated", "ndf_setting_not_read", "ndf_setting_not_allowed", "ndf_setting_invalid", "runtime_outdated"]), key: z.string().nullable() })),
});

const STAMP = { server_id: "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b", written_at: "2026-01-02T00:00:00.000Z" };
const TEAM = `team_${uuid(0xb001)}`;
const FILES = Object.keys(SETTINGS_BACKUP_PATHS) as SettingsBackupFile[];
const REPOSITORIES = [{ github_id: 2001, github_repo: "acme/web", primary: true }];
const NORMAL: z.infer<typeof settingsBackup> = {
  project_id: PROJECT_A,
  backup: { state: "stopped", written_at: "2026-01-01T00:00:00.000Z" },
  commit: "0123456789abcdef0123456789abcdef01234567",
  files: FILES.map((name) => ({ file: name, state: "read", ...STAMP })),
  differences: [
    { file: "ndf_user", index: 0, key: "run.repairs", current: null, current_withheld: false, backup: "3" },
    { file: "account", index: 0, current: [{ key: "language", value: "en" }], backup: { key: "language", value: "ja" } },
    { file: "teams", index: 0, current: null, current_withheld: false, backup: { team_id: TEAM, name: "acme-sales" } },
    { file: "projects", index: 0, current: null, current_withheld: false, backup: { name: "acme-web", repositories: REPOSITORIES }, team_to_confirm: { backup_team: "acme-sales", team_id: null } },
  ],
  secrets: [{ index: 0, name: "NPM_TOKEN", kind: "env", delivery: "ask", holder: "user", holder_name: null, projects: ["acme-web"], registered: false }],
  refused: [],
};

// 控えは、委任の範囲の外のチーム・プロジェクト・シークレットの名前も含むので、委任には 403 でなく 404 を返す
export const SETTINGS_BACKUPS_HIDDEN_FROM_DELEGATION = ["settings_backups.get"] as const;

// 控えを読む操作の理由
const READ_REASONS = [
  // GitHub で private と確かめられない（I38）
  { code: "repository_not_private", status: 409, when: "always", ground: "visibility" },
  { code: "documents_unreadable", status: 409, when: "always", ground: "wait" },
  { code: "github_rate_limited", status: 503, when: "always", ground: "wait" },
] as const;

// 止めた控えを選ぶ 2 つの操作の形。commit は、本人が見た控えのコミット（settings_backups.get の応答の値）。止めた控えでないか、控えのコミットが違えば state_mismatch
const CHOICE = {
  item: z.strictObject({ project_id: idOf("prj"), commit: commitSha }),
  result: okItem(z.strictObject({ project_id: idOf("prj") })),
  sameTarget: ["project_id"] as const,
  examples: { normal: [one({ project_id: PROJECT_A })], edge: [] },
};

export const SETTINGS_BACKUP_OPERATIONS = [
  read("settings_backups.get", ["F43"], {
    item: z.strictObject({ project_id: idOf("prj") }),
    result: okItem(settingsBackup),
    targetId: "project_id",
    reasons: READ_REASONS,
    examples: {
      normal: [one(NORMAL)],
      edge: [
        one({ ...NORMAL, backup: { state: "pending", written_at: null }, commit: null, files: FILES.map((name) => ({ file: name, state: "missing" as const })), differences: [], secrets: [] }),
        one({
          ...NORMAL,
          backup: { state: "written", written_at: STAMP.written_at },
          files: FILES.map((name) => (name === "teams" ? { file: name, state: "refused" as const, reason: "not_json" as const } : { file: name, state: "read" as const, ...STAMP })),
          differences: [{ file: "ndf_user", index: 0, key: "notify.slack_channel", current: null, current_withheld: true, backup: '"dev"' }],
          secrets: [{ index: 0, name: "NPM_TOKEN", kind: "env", delivery: "ask", holder: "user", holder_name: null, account_group: "choose", projects: ["acme-web"], registered: false }],
          refused: [{ file: "ndf_user", index: 1, reason: "secret_like", key: null }, { file: "ndf_user", index: 2, reason: "ndf_setting_not_allowed", key: "example.unknown" }],
        }),
      ],
    },
  }),
  // 取り込むを選び、取り込みの案の確定を終えた。控えに、まだ取り込んでいないものが残っていれば断る
  human("settings_backups.complete_import", ["F43"], "settings_backups.get", { auditKeys: ["project_id"] }, { ...CHOICE, reasons: [...READ_REASONS, { code: "settings_backup_not_imported", status: 409, when: "always", ground: "irreversible" }] }),
  // こちらで上書きするを選んだ。控えにだけあるものは消える
  human("settings_backups.overwrite", ["F43"], "settings_backups.get", { auditKeys: ["project_id"] }, { ...CHOICE, reasons: READ_REASONS }),
] as const;

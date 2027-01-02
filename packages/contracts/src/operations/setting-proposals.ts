// 設定の案（docs/nd-factory/detail/setting-plans.md の「設定の案」）の操作の形。ファイルの名前に plan を使わない。packages/contracts で名前に plan を含むファイルは、料金プランの値とみなされる（.dependency-cruiser.cjs の PLAN_VALUE_FILES）
import { z } from "zod";
import { capacity } from "../capacity.ts";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { heldProgress } from "../rows/local/secret-transfers.ts";
import { appliedSettingChange, importSettingChange, SETTING_IMPORT_ITEMS_MAX, SETTING_PLAN_CHANGES_MAX, settingPlanChange, type SettingPlanChange } from "../rows/local/setting-proposals.ts";
import { commitSha } from "../values.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy, SYNC_OUTBOUND } from "./marks.ts";
import { list, MACHINE, one, PROJECT_A, uuid } from "./samples.ts";
import { secretToRegister, settingsBackupFile, settingsBackupIndex } from "./settings-backups.ts";

// F43: 会話の AI が書いた設定の案と設定の控えの取り込みの案と、その確定（#1598。docs/nd-factory/detail/setting-plans.md の「設定の案」）。読むのも確定するのも、本人のログインだけ。
// 確定は、変更の種類ごとに、フロントがふだん呼ぶ同じ操作を同じ認可で呼ぶ。設定ごとの書き込みの道を別に作らない（I14・I46・I47）
const { read, human } = ownedBy("#1598");

const PLAN = (n: number): string => `spl_${uuid(0xf600 + n)}`;
const SESSION = `ses_${uuid(0xe801)}`;
const TEAM = `team_${uuid(0xa001)}`;
const NO_NAMES = { team: null, project: null, machine: null };

const listedChange = settingPlanChange.omit({ transfer_id: true }).extend({ registration: heldProgress.optional() });

// machine_id と session_id は、セッションに結ばない取り込みの案には無い
const plan = z.strictObject({
  plan_id: idOf("spl"),
  machine_id: idOf("mch").optional(),
  session_id: idOf("ses").optional(),
  direct: z.boolean(),
  changes: z.array(listedChange).max(SETTING_PLAN_CHANGES_MAX),
  created_at: at,
  expires_at: at,
});
type Plan = z.infer<typeof plan>;

const CHANGES: SettingPlanChange[] = [
  { change: { kind: "project_create", name: "acme-site", primary_repository: "acme/site" }, before: {}, names: NO_NAMES, state: "open" },
  { change: { kind: "project_archive", project_id: PROJECT_A }, before: { name: "acme-web" }, names: { ...NO_NAMES, project: "acme-web" }, state: "applied" },
  { change: { kind: "machine_delete", machine_id: MACHINE, removal_kind: "no_longer_used" }, before: { name: "acme-pc" }, names: { ...NO_NAMES, machine: "acme-pc" }, state: "open" },
];
const planOf = (n: number, over: Partial<Plan>): Plan => ({
  plan_id: PLAN(n),
  machine_id: MACHINE,
  session_id: SESSION,
  direct: false,
  changes: CHANGES,
  created_at: "2026-01-03T00:00:00.000Z",
  expires_at: "2026-01-04T00:00:00.000Z",
  ...over,
});
const IMPORTED: SettingPlanChange[] = [
  { change: { kind: "ndf_user_setting", key: "run.repairs", value: "3" }, before: { value: null }, names: NO_NAMES, state: "open" },
  { change: { kind: "project_create", name: "acme-web", primary_repository: "acme/web" }, before: {}, names: NO_NAMES, state: "open" },
];
// 前に、確定なしで変えた行
const DIRECT: SettingPlanChange = { change: { kind: "account", color_theme: "dark-modern" }, before: { color_theme: "standard" }, names: NO_NAMES, state: "applied" };

// 確定する変更 1 件。フロントが出した中身（人が直した値を含む）を明示し、サーバーは案の同じ番号の変更と、種類と対象が同じことを照らす
const applyItem = z.strictObject({ plan_id: idOf("spl"), index: z.int().min(0).max(SETTING_PLAN_CHANGES_MAX - 1), change: appliedSettingChange, idempotency_key: uuidValue });

// 控えとの差分（settings_backups.get）の項目 1 つを指す値。値そのものは受けない
const backupRef = z.strictObject({ file: settingsBackupFile, index: settingsBackupIndex });
const importKind = z.enum(importSettingChange.options.map((option) => option.shape.kind.value));
const importResult = z.strictObject({
  // 書いた案。案にできる変更が 1 つも無ければ null で、前の案も置き換えない
  plan_id: idOf("spl").nullable(),
  // 案に入れなかったもの。change は、項目のうち入れなかった変更の種類で、項目の全体なら null。reason は理由の符号だけで、値を含まない。
  // 控えとの差分・案の作成（detail/settings-backup.md の「差分から案を作る」）・確定で呼ぶ操作の理由のどれかで、操作が理由を足しても応答を捨てないよう、文字列で受ける。
  // capacity は、待っても通らない上限で入れなかったときの、今の値・上限・減らし方。前の版の API は返さない
  refused: z.array(z.strictObject({ ...backupRef.shape, change: importKind.nullable(), reason: z.string(), capacity: capacity.optional() })),
  // 選んだうちの、登録し直すシークレット。案に入れない
  secrets: z.array(secretToRegister),
});
// 案を読む操作。委任には、403 でなく 404 を返す
export const SETTING_PLANS_HIDDEN_FROM_DELEGATION = ["setting_plans.list"] as const;

export const SETTING_PLAN_OPERATIONS = [
  // 期限の内の設定の案（新しい順）。セッションを指せばそのセッションの案だけ、指さなければセッションに結ばない取り込みの案だけ
  read("setting_plans.list", ["F43"], {
    item: z.union([z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses") }), z.strictObject({})]),
    result: okList(plan),
    rowId: "plan_id",
    examples: { normal: [list([planOf(1, {})])], edge: [list([planOf(2, { direct: true, changes: [DIRECT] })]), list([{ plan_id: PLAN(3), direct: false, changes: IMPORTED, created_at: "2026-01-03T00:00:00.000Z", expires_at: "2026-01-04T00:00:00.000Z" }]), list([])] },
  }),
  // 案の変更を 1 件確定する。選んだ変更の数だけ要素を並べる。退会の確定は、書き込みの前にサインインの利用者を消すので、外へ働きかける印を持つ
  human("setting_plans.apply", ["F43"], "setting_plans.list", { ...IDEMPOTENT, auditKeys: ["plan_id", "team_id", "project_id", "machine_id", "session_id", "transfer_id", "destination_id", "invitation_id", "repo_id", "new_repo_id", "secret_id"], ...SYNC_OUTBOUND, ...missionClosed("/") }, {
    item: applyItem,
    sameTarget: ["plan_id", "index"],
    // 変更の種類ごとに呼ぶ操作（projects.create・secret_transfers.create・ndf_setting_changes.create・repositories.add・shared_document_places.update など）の理由。もう確定した・案の後に値が変わった・種類か対象が案と違うときは state_mismatch
    reasons: [
      { code: "primary_repository_missing", status: 409, when: "always", ground: "corruption" },
      { code: "primary_repository_taken", status: 409, when: "always", ground: "corruption" },
      { code: "repository_not_allowed", status: 409, when: "always", ground: "identity" },
      { code: "repository_already_added", status: 409, when: "always", ground: "corruption" },
      { code: "repository_is_work", status: 409, when: "always", ground: "visibility" },
      { code: "repository_is_document_place", status: 409, when: "always", ground: "visibility" },
      { code: "runtime_outdated", status: 409, when: "always", ground: "wait" },
      { code: "repo_not_in_project", status: 409, when: "always", ground: "wait" },
      { code: "team_not_enabled", status: 409, when: "always", ground: "identity" },
      { code: "project_transfer_in_progress", status: 409, when: "always", ground: "wait" },
      { code: "ndf_setting_not_allowed", status: 409, when: "always", ground: "corruption" },
      { code: "ndf_setting_invalid", status: 409, when: "always", ground: "corruption" },
      { code: "ndf_setting_changed", status: 409, when: "always", ground: "corruption" },
      { code: "ndf_setting_not_read", status: 409, when: "always", ground: "wait" },
      { code: "repository_not_private", status: 409, when: "always", ground: "visibility" },
      // サブのリポジトリを外すとき（repositories.remove）と、クラウドの連携を変えるとき（cloud_federations.update）
      { code: "primary_repository", status: 409, when: "always", ground: "corruption" },
      { code: "cloud_federation_unconfigured", status: 409, when: "always", ground: "off" },
      { code: "repository_in_project", status: 409, when: "always", ground: "visibility" },
      { code: "team_solo", status: 409, when: "always", ground: "corruption" },
      { code: "team_not_solo", status: 409, when: "always", ground: "visibility" },
      { code: "work_repository_exists", status: 409, when: "always", ground: "corruption" },
      { code: "sessions_not_stopped", status: 409, when: "always", ground: "wait" },
      { code: "organizers_not_ended", status: 409, when: "always", ground: "wait" },
      { code: "team_has_projects", status: 409, when: "always", ground: "irreversible" },
      { code: "last_owner", status: 409, when: "always", ground: "irreversible" },
      { code: "last_saas_owner", status: 409, when: "always", ground: "irreversible" },
      { code: "too_many_teams", status: 409, when: "always", ground: "capacity" },
      { code: "login_delete_in_progress", status: 409, when: "always", ground: "wait" },
      { code: "name_taken", status: 409, when: "always", ground: "corruption" },
      // シークレットを別のプロジェクトへ渡すとき（secret_shares.create）
      { code: "received_secret", status: 409, when: "always", ground: "corruption" },
      { code: "value_required", status: 400, when: "always", ground: "corruption" },
      { code: "too_many_projects", status: 409, when: "always", ground: "capacity" },
      // シークレットを移すか、PC から転送の登録先のアカウントグループを指すときに、トグル account_groups が Off。別のプロジェクトへ渡すときに、トグル secret_shares が Off
      FEATURE_DISABLED,
      // 預けた値を登録するとき。セッションのコンテナが止まると、預けた値は消える
      { code: "held_value_missing", status: 409, when: "always", ground: "corruption" },
      { code: "not_copyable", status: 400, when: "always", ground: "corruption" },
      { code: "description_required", status: 400, when: "always", ground: "corruption" },
      { code: "description_looks_secret", status: 400, when: "always", ground: "visibility" },
      { code: "account_group_required", status: 400, when: "always", ground: "corruption" },
    ],
    // team_id などは、作ったか変えた対象の ID（無ければ無い）。transfer_id は、PC から転送か、預けた値の登録か、プロジェクトの移し。repo_id と new_repo_id は、ndf-home の前と後のリポジトリ
    result: okItem(z.strictObject({ plan_id: idOf("spl"), index: z.int().min(0), team_id: idOf("team").optional(), project_id: idOf("prj").optional(), machine_id: idOf("mch").optional(), session_id: idOf("ses").optional(), transfer_id: z.union([idOf("stf"), idOf("trf")]).optional(), destination_id: idOf("dst").optional(), invitation_id: idOf("inv").optional(), repo_id: idOf("repo").optional(), new_repo_id: idOf("repo").optional(), secret_id: idOf("sec").optional() })),
    examples: { normal: [one({ plan_id: PLAN(1), index: 0, team_id: TEAM })], edge: [] },
  }),
  // 控えとの差分から選んだ項目を、どのセッションにも結ばない取り込みの案にする（#2165）。案の中身は、サーバーが控えを読み直して作る。
  // 読んだコミットが既定のブランチの先頭でなくなっていれば state_mismatch
  ownedBy("#2165").human("setting_plans.import", ["F43"], "setting_plans.list", { ...IDEMPOTENT, auditKeys: ["plan_id"], ...missionClosed("/me?item=work") }, {
    item: z.strictObject({ commit: commitSha, items: z.array(backupRef).min(1).max(SETTING_IMPORT_ITEMS_MAX), idempotency_key: uuidValue }),
    // 新しい案は前の案を置き換えるので、1 つの要求では 1 件だけ
    sameTarget: ["commit"],
    reasons: [
      { code: "repository_not_private", status: 409, when: "always", ground: "visibility" },
      { code: "documents_unreadable", status: 409, when: "always", ground: "wait" },
      { code: "github_rate_limited", status: 503, when: "always", ground: "wait" },
    ],
    result: okItem(importResult),
    examples: {
      normal: [one({ plan_id: PLAN(3), refused: [], secrets: [] })],
      edge: [
        one({
          plan_id: null,
          refused: [{ file: "ndf_user", index: 0, change: null, reason: "secret_like" }, { file: "projects", index: 0, change: "repository_add", reason: "repository_not_allowed" }],
          secrets: [{ index: 0, name: "NPM_TOKEN", kind: "env", delivery: "ask", holder: "user", holder_name: null, projects: ["acme-web"], registered: false }],
        }),
      ],
    },
  }),
] as const;

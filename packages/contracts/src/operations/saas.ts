import { z } from "zod";
import { FEATURE_DISABLED, FEATURE_FLAGS_MAX, flagName } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { auditCount, developerMarkKind } from "../rows/audit.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { NDF_SETTING_TEXT_MAX, ndfSettingValue, sessionNumber } from "../rows/local.ts";
import { featureUsageReport } from "../rows/saas.ts";
import { emailLabel } from "../rows/users.ts";
import { at, version } from "./fields.ts";
import { CLOSED_IN_TAB, IDEMPOTENT, missionClosed, ownedBy } from "./marks.ts";
import { pageItem } from "./paging.ts";
import { projectName } from "./projects.ts";
import { list, one, uuid } from "./samples.ts";

// F47: SaaS 管理（#1751。docs/nd-factory/detail/saas-admin.md）。SaaS オーナーと、その委任の読み出しだけが呼べる。
// SaaS オーナーでない人には 404 not_found を返し、操作の先に何かがあることを伝えない。書く操作は人だけ（human_only）
const { read, human } = ownedBy("#1751");
const { read: readForPage } = ownedBy("#1752");
const { read: readMode, human: humanMode } = ownedBy("#2209");
const { read: readUsage } = ownedBy("#2580");

// 最後の SaaS オーナーを外す・退会する要求の拒み（docs/nd-factory/feature-toggles.md の「SaaS オーナー」）
export const LAST_SAAS_OWNER = { code: "last_saas_owner", status: 409, when: "always", ground: "irreversible" } as const;

const SELF = `usr_${uuid(0xb001)}`;
const OTHER = `usr_${uuid(0xb002)}`;
const PROJECT = `prj_${uuid(0xb201)}`;
const displayName = z.string().max(32);

// SaaS オーナーの 1 行。呼び名は利用者の行から引く
const ownerRow = z.strictObject({ user_id: idOf("usr"), display_name: displayName, added_at: at });

const OWNERS = [
  { user_id: SELF, display_name: "acme", added_at: "2026-01-02T00:00:00.000Z" },
  { user_id: OTHER, display_name: "acme-dev", added_at: "2026-01-03T00:00:00.000Z" },
];

// 段の値。行が無いことは null
const levelValue = z.strictObject({ on: z.boolean(), version });
const userValue = z.strictObject({ user_id: idOf("usr"), display_name: displayName, on: z.boolean(), version });

// NDF のフラグ（種類 ndf）だけが持つもの（#1701）。説明は、呼んだ人のマシンの NDF の定義のまま。どのマシンの定義にも無ければ editable が偽で、値を外すことだけができる。
// readings は、呼んだ人のマシンごとの `ndf settings list` の答えのまま（値・決めたスコープ・使わなかった値）で、ここでは計算しない
const ndfFlagInfo = z.strictObject({
  description: z.string().max(NDF_SETTING_TEXT_MAX),
  description_en: z.string().max(NDF_SETTING_TEXT_MAX).nullable(),
  editable: z.boolean(),
  readings: z.array(z.strictObject({ machine_id: idOf("mch"), machine_name: z.string().max(100), setting: ndfSettingValue })).max(FEATURE_FLAGS_MAX),
});

// フラグの 1 行。定義（種類・片付けの期限）・全体の値・利用者の段の一覧
const flagRow = z.strictObject({
  name: flagName,
  kind: z.enum(["release", "ops", "ndf"]),
  remove_by: z.iso.date().nullable(),
  global: levelValue.nullable(),
  users: z.array(userValue).max(1_000),
  ndf: ndfFlagInfo.optional(),
});

const FLAGS = [
  { name: "notice.web_push", kind: "ops", remove_by: null, global: { on: false, version: 2 }, users: [{ user_id: SELF, display_name: "acme", on: true, version: 1 }] },
  { name: "notice.slack", kind: "ops", remove_by: null, global: null, users: [] },
  {
    name: "features.sample",
    kind: "ndf",
    remove_by: null,
    global: { on: false, version: 1 },
    users: [],
    ndf: {
      description: "見本の機能を使うか",
      description_en: "Whether the sample feature is used",
      editable: true,
      readings: [
        {
          machine_id: `mch_${uuid(0xb101)}`,
          machine_name: "acme-note",
          setting: { key: "features.sample", scope: "user", value: "false", path: null, merged: [], unused: [{ scope: "pc", value: "true", path: null, reason: "larger" }] },
        },
      ],
    },
  },
] as const;

// 変える段。全体か、利用者の段（user_id を持つ）
const level = z.enum(["global", "user"]);
// On・Off・段の値を外す
const flagValue = z.enum(["on", "off", "unset"]);

// SaaS 管理の変更の 1 件（rows/audit.ts の auditSaasChange に、対象の利用者の呼び名を足したもの）
const change = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("owner"), user_id: idOf("usr"), display_name: displayName, action: z.enum(["add", "remove"]) }),
  z.strictObject({
    kind: z.literal("flag"),
    name: flagName,
    level,
    user_id: idOf("usr").optional(),
    display_name: displayName.optional(),
    before: z.boolean().nullable(),
    after: z.boolean().nullable(),
  }),
  // プロジェクトは、読む人に見えないとき null（Value 9）
  z.strictObject({ kind: z.literal("developer_mode"), user_id: idOf("usr"), display_name: displayName, project: z.strictObject({ project_id: idOf("prj"), name: projectName }).nullable(), before: z.boolean(), after: z.boolean() }),
]);

// 記録の主体。人か委任か、ミッションのセッションの AI（session_short_id は引けなければ null）か、導入の時の移行か、利用者を作った初めてのサインイン（人として残る）
const actor = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("human"), user_id: idOf("usr"), display_name: displayName }),
  z.strictObject({ kind: z.literal("delegation"), user_id: idOf("usr"), display_name: displayName }),
  z.strictObject({ kind: z.literal("mission"), user_id: idOf("usr"), display_name: displayName, session_short_id: sessionNumber.nullable() }),
  z.strictObject({ kind: z.literal("migration") }),
  z.strictObject({ kind: z.literal("system") }),
]);

const auditRow = z.strictObject({
  record_id: idOf("aud"),
  occurred_at: at,
  actor,
  operation: z.string().regex(/^(?:[a-z_]+\.[a-z_]+)?$/),
  changes: z.array(change).min(1).max(100),
  developer_mode: developerMarkKind.nullable(),
  // 件数にまとめた記録だけが持つ、まとめた要求の件数
  count: auditCount.optional(),
});

export const SAAS_OPERATIONS = [
  // 利用者を ID か、確認済みのメールアドレスの完全一致で 1 人だけ指す（#1752）。当たらないか、同じアドレスを複数の利用者が持てば 404 not_found
  readForPage("saas_users.get", ["F47"], {
    item: z.union([z.strictObject({ user_id: idOf("usr") }), z.strictObject({ email: emailLabel })]),
    result: okItem(z.strictObject({ user_id: idOf("usr"), display_name: displayName })),
    examples: { normal: [one({ user_id: OTHER, display_name: "acme-dev" })], edge: [one({ user_id: OTHER, display_name: "" })] },
  }),
  read("saas_flags.list", ["F47"], {
    item: z.strictObject({}),
    result: okList(flagRow),
    rowId: "name",
    examples: { normal: [list([...FLAGS])], edge: [list([{ ...FLAGS[1], name: `a${".b".repeat(31)}` }])] },
  }),
  human("saas_flags.update", ["F47"], "saas_flags.list", {}, {
    // version は読んだ段の行の版。行が無かったときは null
    item: z.strictObject({ name: flagName, level, user_id: idOf("usr").optional(), value: flagValue, version: version.nullable() }),
    sameTarget: ["name", "level", "user_id"],
    result: okItem(z.strictObject({ name: flagName, level, user_id: idOf("usr").optional(), on: z.boolean().nullable(), version: version.nullable() })),
    // required_flag_off: 先に On でなければならないトグル（定義の requires）が、変える段の人に Off
    reasons: [{ code: "required_flag_off", status: 409, when: "always", ground: "wait" }],
    examples: { normal: [one({ name: "notice.web_push", level: "global", on: true, version: 3 })], edge: [] },
  }),
  read("saas_owners.list", ["F47"], {
    item: z.strictObject({}),
    result: okList(ownerRow),
    rowId: "user_id",
    examples: { normal: [list(OWNERS)], edge: [list([{ ...OWNERS[0]!, display_name: "o".repeat(32) }])] },
  }),
  human("saas_owners.add", ["F47"], "saas_owners.list", { ...IDEMPOTENT, ...CLOSED_IN_TAB }, {
    item: z.strictObject({ user_id: idOf("usr"), idempotency_key: uuidValue }),
    sameTarget: ["user_id"],
    result: okItem(z.strictObject({ user_id: idOf("usr") })),
    reasons: [{ code: "already_saas_owner", status: 409, when: "always", ground: "corruption" }],
    examples: { normal: [one({ user_id: OTHER })], edge: [] },
  }),
  // 自分を外すこともできる。最後の 1 人は外せない
  human("saas_owners.remove", ["F47"], "saas_owners.list", CLOSED_IN_TAB, {
    item: z.strictObject({ user_id: idOf("usr") }),
    sameTarget: ["user_id"],
    result: okItem(z.strictObject({ user_id: idOf("usr") })),
    reasons: [LAST_SAAS_OWNER],
    examples: { normal: [one({ user_id: OTHER })], edge: [] },
  }),
  // 開発者モード（docs/nd-factory/local-browser.md の「開発者モード」）。呼んだ人に見えるプロジェクトと、本人が入れているか
  readMode("saas_developer_modes.list", ["F47"], {
    item: z.strictObject(pageItem),
    result: okList(z.strictObject({ project_id: idOf("prj"), name: projectName, on: z.boolean() })),
    reasons: [FEATURE_DISABLED],
    examples: { normal: [list([{ project_id: PROJECT, name: "acme-web", on: true }])], edge: [list([])] },
  }),
  // 後の値を受け、今と同じなら何も変えない。セッションの AI（つないだタブを含む）には閉じる
  humanMode("saas_developer_modes.update", ["F47"], "saas_developer_modes.list", { ...missionClosed("/admin?item=developer"), ...CLOSED_IN_TAB }, {
    item: z.strictObject({ project_id: idOf("prj"), on: z.boolean() }),
    sameTarget: ["project_id"],
    result: okItem(z.strictObject({ project_id: idOf("prj"), on: z.boolean() })),
    reasons: [FEATURE_DISABLED, { code: "developer_mode_limit", status: 409, when: "always", ground: "capacity" }],
    examples: { normal: [one({ project_id: PROJECT, on: true })], edge: [] },
  }),
  read("saas_audit_records.list", ["F47"], {
    item: z.strictObject(pageItem),
    result: okList(auditRow),
    rowId: "record_id",
    examples: {
      normal: [
        list([
          { record_id: `aud_${uuid(0xf201)}`, occurred_at: "2026-01-03T00:00:00.000Z", actor: { kind: "human", user_id: SELF, display_name: "acme" }, operation: "saas_owners.add", changes: [{ kind: "owner", user_id: OTHER, display_name: "acme-dev", action: "add" }], developer_mode: null },
          { record_id: `aud_${uuid(0xf200)}`, occurred_at: "2026-01-02T00:00:00.000Z", actor: { kind: "migration" }, operation: "", changes: [{ kind: "owner", user_id: SELF, display_name: "acme", action: "add" }], developer_mode: null },
        ]),
      ],
      edge: [
        list([
          {
            record_id: `aud_${uuid(0xf202)}`,
            occurred_at: "2026-01-04T00:00:00.000Z",
            actor: { kind: "human", user_id: SELF, display_name: "o".repeat(32) },
            operation: "saas_flags.update",
            changes: [{ kind: "flag", name: "notice.web_push", level: "user", user_id: OTHER, display_name: "acme-dev", before: null, after: true }],
            developer_mode: null,
          },
          {
            record_id: `aud_${uuid(0xf203)}`,
            occurred_at: "2026-01-04T00:00:00.000Z",
            actor: { kind: "human", user_id: SELF, display_name: "acme" },
            operation: "saas_developer_modes.update",
            changes: [{ kind: "developer_mode", user_id: SELF, display_name: "acme", project: null, before: false, after: true }],
            developer_mode: "connected",
            count: 1234,
          },
        ]),
      ],
    },
  }),
  readUsage("saas_feature_usage.get", ["F47"], {
    item: z.strictObject({}),
    result: okItem(featureUsageReport),
    examples: {
      normal: [
        one({
          counted_days: ["2026-01-15", "2026-01-14"],
          judged_days: 14,
          low_below: 10,
          features: [
            { kind: "flag", name: "local_browser", status: "low", uses: 2, days: [{ day: "2026-01-14", uses: 2, people: 1 }] },
            { kind: "flag", name: "element_pick", status: "recent", uses: 0, days: [] },
            { kind: "operation", name: "local_inputs.create", status: "used", uses: 58, days: [{ day: "2026-01-15", uses: 30, people: 2 }, { day: "2026-01-14", uses: 28, people: 2 }] },
          ],
        }),
      ],
      edge: [one({ counted_days: ["2026-01-15"], judged_days: 14, low_below: 10, features: [{ kind: "operation", name: "consultations.create", status: "recent", uses: 0, days: [] }] })],
      empty: one({ counted_days: [], judged_days: 14, low_below: 10, features: [] }),
    },
  }),
] as const;

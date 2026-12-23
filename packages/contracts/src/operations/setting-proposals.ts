// 設定の案（docs/nd-factory/detail/api.md の「設定の案」）の操作の形。ファイルの名前に plan を使わない。packages/contracts で名前に plan を含むファイルは、料金プランの値とみなされる（.dependency-cruiser.cjs の PLAN_VALUE_FILES）
import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { SETTING_PLAN_CHANGES_MAX, settingChange, settingPlanChange, type SettingPlanChange } from "../rows/local/setting-proposals.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";
import { list, MACHINE, one, PROJECT_A, uuid } from "./samples.ts";

// F43: 会話の AI が書いた設定の案と、その確定（#1598。docs/nd-factory/detail/api.md の「設定の案」）。読むのも確定するのも、本人のログインだけ。
// 確定は、変更の種類ごとに、フロントがふだん呼ぶ同じ操作を同じ認可で呼ぶ。設定ごとの書き込みの道を別に作らない（I14・I46・I47）
const { read, human } = ownedBy("#1598");

const PLAN = (n: number): string => `spl_${uuid(0xf600 + n)}`;
const SESSION = `ses_${uuid(0xe801)}`;
const TEAM = `team_${uuid(0xa001)}`;
const NO_NAMES = { team: null, project: null, machine: null };

const plan = z.strictObject({
  plan_id: idOf("spl"),
  machine_id: idOf("mch"),
  session_id: idOf("ses"),
  direct: z.boolean(),
  changes: z.array(settingPlanChange).max(SETTING_PLAN_CHANGES_MAX),
  created_at: at,
  expires_at: at,
});
type Plan = z.infer<typeof plan>;

const CHANGES: SettingPlanChange[] = [
  { change: { kind: "team_create", name: "acme-sales" }, before: {}, names: NO_NAMES, state: "open" },
  { change: { kind: "project_rename", project_id: PROJECT_A, name: "acme-site" }, before: { name: "acme-web" }, names: { ...NO_NAMES, project: "acme-web" }, state: "applied" },
  { change: { kind: "machine_concurrency", machine_id: MACHINE, container: 4, machine: null }, before: { container: 2, machine: null }, names: { ...NO_NAMES, machine: "acme-pc" }, state: "open" },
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
const DIRECT: SettingPlanChange = { change: { kind: "account", color_theme: "dark-modern" }, before: { color_theme: "standard" }, names: NO_NAMES, state: "applied" };

// 確定する変更 1 件。フロントが出した中身（人が直した値を含む）を明示し、サーバーは案の同じ番号の変更と、種類と対象が同じことを照らす
const applyItem = z.strictObject({ plan_id: idOf("spl"), index: z.int().min(0).max(SETTING_PLAN_CHANGES_MAX - 1), change: settingChange, idempotency_key: uuidValue });

// 案を読む操作。委任には、403 でなく 404 を返す
export const SETTING_PLANS_HIDDEN_FROM_DELEGATION = ["setting_plans.list"] as const;

export const SETTING_PLAN_OPERATIONS = [
  // 1 つのセッションの、期限の内の設定の案（新しい順）
  read("setting_plans.list", ["F43"], {
    item: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses") }),
    result: okList(plan),
    rowId: "plan_id",
    examples: { normal: [list([planOf(1, {})])], edge: [list([planOf(2, { direct: true, changes: [DIRECT] })]), list([])] },
  }),
  // 案の変更を 1 件確定する。選んだ変更の数だけ要素を並べる
  human("setting_plans.apply", ["F43"], "setting_plans.list", { ...IDEMPOTENT, auditKeys: ["plan_id", "team_id", "project_id", "machine_id", "session_id", "transfer_id"] }, {
    item: applyItem,
    sameTarget: ["plan_id", "index"],
    // 変更の種類ごとに呼ぶ操作（projects.create・session_containers.create・secret_transfers.create）の理由。もう確定した・案の後に値が変わった・種類か対象が案と違うときは state_mismatch
    reasons: [
      ...(["primary_repository_missing", "primary_repository_taken", "repository_not_allowed", "repository_already_added", "repository_is_work", "repository_is_document_place", "runtime_outdated", "containers_unavailable", "machine_stopped", "repo_not_in_project", "team_not_enabled", "project_transfer_in_progress", "too_many_secrets", "session_containers_full"] as const).map((code) => ({ code, status: 409, when: "always" }) as const),
      { code: "not_copyable", status: 400, when: "always" },
    ],
    // team_id などは、作ったか変えた対象の ID（無ければ無い）
    result: okItem(z.strictObject({ plan_id: idOf("spl"), index: z.int().min(0), team_id: idOf("team").optional(), project_id: idOf("prj").optional(), machine_id: idOf("mch").optional(), session_id: idOf("ses").optional(), transfer_id: idOf("stf").optional() })),
    examples: { normal: [one({ plan_id: PLAN(1), index: 0, team_id: TEAM })], edge: [] },
  }),
  // 確定なしで変えたものを、変える前の値に戻す。その後に値が変わっていれば state_mismatch
  human("setting_plans.revert", ["F43"], "setting_plans.list", IDEMPOTENT, {
    item: z.strictObject({ plan_id: idOf("spl"), idempotency_key: uuidValue }),
    sameTarget: ["plan_id"],
    result: okItem(z.strictObject({ plan_id: idOf("spl") })),
    examples: { normal: [one({ plan_id: PLAN(2) })], edge: [] },
  }),
] as const;

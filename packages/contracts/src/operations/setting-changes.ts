import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { uuid as uuidValue } from "../rows/common.ts";
import { changedSetting, changedSettingValue, settingChangeRow } from "../rows/local/setting-changes.ts";
import { at } from "./fields.ts";
import { IDEMPOTENT, missionClosed, ownedBy } from "./marks.ts";
import { list, one, PROJECT_A, uuid } from "./samples.ts";

// F43: 確認なしで変えた設定の、変更の記録と、本人の「元に戻す」（issues/3877/design.md の「API」）。読むのも戻すのも、本人のログインだけ
const { read, human } = ownedBy("#4119");

const CHANGE = (n: number): string => `scg_${uuid(0xf700 + n)}`;
const SESSION = `ses_${uuid(0xe801)}`;

const change = z.strictObject({
  change_id: idOf("scg"),
  session_id: idOf("ses"),
  project_id: idOf("prj"),
  changed_by: settingChangeRow.shape.changed_by,
  setting: changedSetting,
  // 戻した変更。戻しの記録だけが持つ
  reverts: idOf("scg").optional(),
  // 設定の今の値。新しい値と違えば、後の変更を消すので戻せない。対象がもう無ければ null
  current: changedSettingValue.nullable(),
  changed_at: at,
});
const RENAMED: z.infer<typeof change> = {
  change_id: CHANGE(1),
  session_id: SESSION,
  project_id: PROJECT_A,
  changed_by: "organizer",
  setting: { kind: "project_rename", target_id: PROJECT_A, before: { name: "acme-site" }, after: { name: "acme-shop" } },
  current: { name: "acme-shop" },
  changed_at: "2026-01-03T00:00:00.000Z",
};
const NARROWED: z.infer<typeof change> = {
  ...RENAMED,
  change_id: CHANGE(2),
  setting: { kind: "repository_documents", target_id: `repo_${uuid(0xb001)}`, github_repo: "acme/web", before: { doc_branch: null, doc_paths: ["docs"] }, after: { doc_branch: null, doc_paths: ["docs/guide"] } },
  current: null,
};
const REVERTED: z.infer<typeof change> = {
  ...RENAMED,
  change_id: CHANGE(3),
  changed_by: "person",
  setting: { kind: "project_rename", target_id: PROJECT_A, before: { name: "acme-shop" }, after: { name: "acme-site" } },
  reverts: CHANGE(1),
  current: { name: "acme-site" },
};

// 本人の会話の記録なので、委任には在ることも見せない
export const SETTING_CHANGES_HIDDEN_FROM_DELEGATION = ["setting_changes.list"] as const;

export const SETTING_CHANGE_OPERATIONS = [
  // 本人がそのセッションで変えた設定の記録（新しい順）。今は見えないプロジェクトのものは含めない
  read("setting_changes.list", ["F43"], {
    item: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses") }),
    result: okList(change),
    rowId: "change_id",
    reasons: [FEATURE_DISABLED],
    examples: { normal: [list([RENAMED])], edge: [list([REVERTED, { ...RENAMED, current: { name: "acme-site" } }]), list([NARROWED]), list([])] },
  }),
  // 前の値へ戻す。今の値が記録の新しい値と違えば state_mismatch。もう戻してあれば、何も書かずに、そのときの結果を返す
  human("setting_changes.revert", ["F43"], "setting_changes.list", { ...IDEMPOTENT, ...missionClosed("/"), auditKeys: ["change_id", "project_id", "session_id"] }, {
    item: z.strictObject({ change_id: idOf("scg"), idempotency_key: uuidValue }),
    sameTarget: ["change_id"],
    reasons: [FEATURE_DISABLED],
    // change_id は戻しの記録、reverts は戻した変更
    result: okItem(z.strictObject({ change_id: idOf("scg"), reverts: idOf("scg"), project_id: idOf("prj"), session_id: idOf("ses") })),
    examples: { normal: [one({ change_id: CHANGE(3), reverts: CHANGE(1), project_id: PROJECT_A, session_id: SESSION })], edge: [] },
  }),
] as const;

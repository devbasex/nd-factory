import { z } from "zod";
import { idOf } from "../ids.ts";
import { itemWith, okItem, okList } from "../operation.ts";
import { reasonCode } from "../rows/common.ts";
import { planName } from "../rows/teams.ts";
import { costId, costIdOf, usageKind, usageQuantity } from "../rows/usage.ts";
import { githubIssueRef, money } from "../values.ts";
import { at, version } from "./fields.ts";
import { OWNER_ONLY, ownedBy } from "./marks.ts";
import { pageItem, requiredProjectsItem } from "./paging.ts";
import { PROJECT_A, SPRINT_A, uuid } from "./samples.ts";
import { TEAM_A, teamScopeItem } from "./team-scope.ts";

// F19: 使った量・費用の記録・月の上限額（受け持つ子 #29）
const { read, human } = ownedBy("#29");

// 費用の記録の行（rows/usage.ts の費用の記録の列）。スプリントの詳細（R5）は 1 つのスプリントの記録を足して費用を出す
const usageRecordRow = z.strictObject({
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  lane_id: idOf("lane"),
  cost_id: costId,
  issue: githubIssueRef,
  kind: usageKind,
  quantity: z.array(usageQuantity).max(4),
  amount: money,
  occurred_at: at,
});

const LANE = `lane_${uuid(0xd004)}`;
const record = (seq: number, amount: number, occurred: string) => ({
  project_id: PROJECT_A,
  sprint_id: SPRINT_A,
  lane_id: LANE,
  cost_id: costIdOf(LANE, `acme/web#${11 + seq}`),
  issue: `acme/web#${11 + seq}`,
  kind: "inference" as const,
  quantity: [{ unit: "tokens_in" as const, value: 1200 * seq }],
  amount: { amount_minor: amount, currency: "USD" },
  occurred_at: occurred,
});

// 今月の使える量（rows/teams.ts の月の使った量とチームの月間上限額）。start_blocked は使える量の判定が返す
// 「今スプリントを始められない」理由のコードで、始められるなら null。画面は上限を自分で比べず、料金プランの名前で分岐しない（I8）
const usageItem = z.strictObject({
  team_id: idOf("team"),
  // UTC の年月
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  used: money,
  // 月間上限額。決めていなければ null
  cap: money.nullable(),
  start_blocked: reasonCode.nullable(),
  // 料金プランの行の名前（data/plans.json の name）。画面は見せるだけに使う
  plan: planName,
  version,
});

type Usage = z.infer<typeof usageItem>;

const USAGE: Usage = {
  team_id: TEAM_A,
  month: "2026-01",
  used: { amount_minor: 12_345, currency: "USD" },
  cap: { amount_minor: 50_000, currency: "USD" },
  start_blocked: null,
  plan: "unlimited",
  version: 1,
};

// 月間上限額の入力欄。額は通貨の最小単位で、通貨はチームの通貨のまま変えない（画面 R12）
const CAP_FIELDS = z.strictObject({ amount: z.int().min(0).max(10_000_000_000) });

export const USAGE_OPERATIONS = [
  read("usage.get", ["F19"], {
    item: teamScopeItem,
    result: okItem(usageItem),
    examples: {
      normal: [{ ok: true, item: USAGE }],
      // 上限に当たった月と、上限額を決めていない月
      edge: [
        { ok: true, item: { ...USAGE, used: { amount_minor: 50_000, currency: "USD" }, start_blocked: "monthly_cap_reached" } },
        { ok: true, item: { ...USAGE, cap: null } },
      ],
      // 使える量と費用の画面（R12）の未設定の状態。今月はまだ使っておらず、上限額を決めていない（#28 の設計の「いつもある設定を読む」）
      empty: { ok: true, item: { ...USAGE, used: { amount_minor: 0, currency: "USD" }, cap: null } },
      after: { "spend_caps.update": [{ ok: true, item: { ...USAGE, cap: { amount_minor: 10_000, currency: "USD" }, version: 2 } }] },
    },
  }),
  read("usage_records.list", ["F9", "F19"], {
    // 読む範囲は project_ids で指したプロジェクトの記録だけで、省けない。sprint_id はその中の絞り込みで、
    // スプリントの詳細は 1 つのプロジェクトと 1 つのスプリントを指す。使える量と費用（R12）は、チームに今割り当てたプロジェクトを指して読む
    item: z.strictObject({ ...requiredProjectsItem, sprint_id: idOf("spr").optional(), ...pageItem }),
    result: okList(usageRecordRow),
    rowId: "cost_id",
    examples: {
      normal: [{ ok: true, items: [record(2, 180, "2026-01-02T02:50:00.000Z"), record(1, 125, "2026-01-02T01:30:00.000Z")], next_cursor: null }],
      edge: [{ ok: true, items: [{ ...record(1, 0, "2026-01-02T01:30:00.000Z"), quantity: [] }], next_cursor: null }],
    },
  }),
  human("spend_caps.update", ["F19"], "usage.get", OWNER_ONLY, {
    fields: CAP_FIELDS,
    item: itemWith(CAP_FIELDS, { team_id: idOf("team"), version }),
    sameTarget: ["team_id"],
    result: okItem(z.strictObject({ team_id: idOf("team"), version })),
    after: [{ read: "usage.get", target: "item.team_id" }],
    examples: { normal: [{ ok: true, item: { team_id: TEAM_A, version: 2 } }], edge: [] },
  }),
] as const;

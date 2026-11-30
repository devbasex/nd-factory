import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem, okList } from "../operation.ts";
import { reasonCode } from "../rows/common.ts";
import { segmentId } from "../rows/sprints.ts";
import { usageKind, usageQuantity } from "../rows/usage.ts";
import { money } from "../values.ts";
import { OWNER_ONLY, ownedBy } from "./marks.ts";
import { pageItem, requiredProjectsItem } from "./paging.ts";
import { PROJECT_A, SPRINT_A, uuid } from "./samples.ts";
import { TEAM_A, teamScopeItem } from "./team-scope.ts";

// F19: 使った量・費用の記録・月の上限額（受け持つ子 #29）
const { read, human } = ownedBy("#29");

// 費用の記録の行（data.md の費用の記録の列）。スプリントの詳細（R5）は 1 つのスプリントの記録を足して費用を出す
const usageRecordRow = z.strictObject({
  project_id: idOf("prj"),
  sprint_id: idOf("spr"),
  lane_id: idOf("lane"),
  segment_id: segmentId,
  kind: usageKind,
  quantity: z.array(usageQuantity).max(4),
  amount: money,
  occurred_at: z.iso.datetime(),
});

const LANE = `lane_${uuid(0xd004)}`;
const record = (seq: number, amount: number, occurred: string) => ({
  project_id: PROJECT_A,
  sprint_id: SPRINT_A,
  lane_id: LANE,
  segment_id: `${LANE}#SEG#${String(seq).padStart(10, "0")}`,
  kind: "inference" as const,
  quantity: [{ unit: "tokens_in" as const, value: 1200 * seq }],
  amount: { amount_minor: amount, currency: "USD" },
  occurred_at: occurred,
});

// 今月の使える量（data.md の月の使った量とチームの月間上限額）。start_blocked は使える量の判定が返す
// 「今スプリントを始められない」理由のコードで、始められるなら null。画面は上限を自分で比べず、料金プランの名前で分岐しない（I8）
const usageItem = z.strictObject({
  team_id: idOf("team"),
  // UTC の年月
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  used: money,
  // 月間上限額。決めていなければ null
  cap: money.nullable(),
  start_blocked: reasonCode.nullable(),
  version: z.int().min(1),
});

const USAGE = {
  team_id: TEAM_A,
  month: "2026-01",
  used: { amount_minor: 12_345, currency: "USD" },
  cap: { amount_minor: 50_000, currency: "USD" },
  start_blocked: null,
  version: 1,
};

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
    },
  }),
  read("usage_records.list", ["F9", "F19"], {
    // 読む範囲は project_ids で指したプロジェクトの記録だけで、省けない。sprint_id はその中の絞り込みで、
    // スプリントの詳細は 1 つのプロジェクトと 1 つのスプリントを指す。使える量と費用（R12）の絞り込みは #28 の Task 20 が足す
    item: z.strictObject({ ...requiredProjectsItem, sprint_id: idOf("spr").optional(), ...pageItem }),
    result: okList(usageRecordRow),
    rowId: "segment_id",
    examples: {
      normal: [{ ok: true, items: [record(2, 180, "2026-01-02T02:50:00.000Z"), record(1, 125, "2026-01-02T01:30:00.000Z")], next_cursor: null }],
      edge: [{ ok: true, items: [{ ...record(1, 0, "2026-01-02T01:30:00.000Z"), quantity: [] }], next_cursor: null }],
    },
  }),
  human("spend_caps.update", ["F19"], "usage.get", OWNER_ONLY),
] as const;

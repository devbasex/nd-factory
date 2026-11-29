import { z } from "zod";
import { okItem } from "../operation.ts";
import { IDEMPOTENT, ownedBy } from "./marks.ts";

// F7〜F10: 待ちの数・課題の候補・スプリント・レーン・進捗の事象（受け持つ子 #6）
const { read, write } = ownedBy("#6");

// 枠のバッジの数。認可で絞った後の集まりから数えた値で、プロジェクトごとの内訳を持たない（docs/design/api.md の「件数」）
const count = z.number().int().min(0);
const waitingCounts = okItem(
  z.strictObject({
    // 人を待つもの（承認の依頼と問い）の数
    waiting: count,
    // 止まったオーガナイザーの数
    stopped: count,
  }),
);

export const SPRINT_OPERATIONS = [
  read("waiting_counts.get", ["F7", "F14"], {
    item: z.strictObject({}),
    result: waitingCounts,
    examples: {
      normal: [{ ok: true, item: { waiting: 2, stopped: 1 } }],
      // 枠は 99 を超えると 99+ にする
      edge: [{ ok: true, item: { waiting: 100, stopped: 0 } }],
      empty: { ok: true, item: { waiting: 0, stopped: 0 } },
    },
  }),
  read("issue_candidates.list", ["F8"]),
  write("sprints.create", ["F8"], "run", IDEMPOTENT),
  read("sprints.list", ["F7", "F9"]),
  read("sprints.get", ["F9"]),
  read("lanes.list", ["F9"]),
  read("progress_events.list", ["F9"]),
  write("sprints.cancel", ["F10"], "run", IDEMPOTENT),
] as const;

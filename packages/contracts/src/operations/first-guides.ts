import { z } from "zod";
import { idOf } from "../ids.ts";
import { okItem } from "../operation.ts";
import { githubRepo, issueTracker } from "../values.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { one, PROJECT_A } from "./samples.ts";

// 最初の 1 件の案内（docs/nd-factory/detail/users-and-teams.md の「最初の 1 件の案内の行」）。どれも呼んだ本人の案内だけを読み書きし、ほかの人の案内を指す項目を持たない
const { read, write } = ownedBy("#4002");

const firstGuide = z.strictObject({
  closed: z.boolean(),
  // 小さい 1 件を任せる段で任せた Issue。まだ任せていなければ null
  task: z
    .strictObject({
      project_id: idOf("prj"),
      repository: githubRepo,
      number: z.int().min(1),
      // チケットの管理先。GitHub の Issue なら null
      tracker: issueTracker.nullable(),
      pr: z.int().min(1).nullable(),
      started_at: at,
      // 実行が終わった時刻。終わるまでは null
      finished_at: at.nullable(),
    })
    .nullable(),
  // 結果を見た時刻。見るまでは null
  seen_at: at.nullable(),
  created_at: at,
});

const FRESH: z.infer<typeof firstGuide> = { closed: false, task: null, seen_at: null, created_at: "2026-01-01T00:00:00.000Z" };
const TASK = { project_id: PROJECT_A, repository: "acme/web", number: 12, tracker: null, pr: 15, started_at: "2026-01-01T01:00:00.000Z", finished_at: "2026-01-01T02:00:00.000Z" };
const SEEN = { ...FRESH, task: TASK, seen_at: "2026-01-01T03:00:00.000Z" };

export const FIRST_GUIDE_OPERATIONS = [
  // 案内の行が無い人と、手元のマシンを範囲に持たない委任には、guide を null で返す
  read("first_guides.get", ["F37"], {
    // viewing は、案内を開いている本人のセッション。添えて読み直している間だけ、nd ランタイムが既定のブランチの承認の範囲を読む（#4014）
    item: z.strictObject({ viewing: z.strictObject({ machine_id: idOf("mch"), session_id: idOf("ses") }).optional() }),
    // reads_default_branch は、viewing のマシンの nd ランタイムが既定のブランチを読めるか。段の判定に渡す。viewing が無いか、自分のセッションでなければ null
    result: okItem(z.strictObject({ guide: firstGuide.nullable(), reads_default_branch: z.boolean().nullable() })),
    examples: { normal: [one({ guide: SEEN, reads_default_branch: true }), one({ guide: FRESH, reads_default_branch: null })], edge: [one({ guide: null, reads_default_branch: null })] },
  }),
  // 閉じる・開き直す（closed）か、結果を見たことを残す（seen）。今と同じなら何も書かない。案内の行が無ければ 404
  write("first_guides.update", ["F37"], "manage", {}, {
    item: z.union([z.strictObject({ closed: z.boolean() }), z.strictObject({ seen: z.literal(true) })]),
    sameTarget: "item",
    result: okItem(z.strictObject({ guide: firstGuide })),
    examples: { normal: [one({ guide: { ...SEEN, closed: true } })], edge: [] },
  }),
] as const;

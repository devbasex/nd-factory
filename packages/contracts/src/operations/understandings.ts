import { z } from "zod";
import { FEATURE_DISABLED } from "../feature-flags.ts";
import { okItem, okList } from "../operation.ts";
import { githubIssueRef, UNDERSTANDING_VIEWPOINTS, understandingStage, understandingViewpoint } from "../values.ts";
import { at } from "./fields.ts";
import { ownedBy } from "./marks.ts";
import { list, one } from "./samples.ts";

// 理解の記録（docs/nd-factory/beginner-mode.md の「理解をどう見るか」）。どれも本人の記録だけを読み書きし、ほかの人の記録を指す項目を持たない。
// 本人と、本人が任せた委任だけが呼べる。どの操作も、フィーチャートグル guide.beginner_mode が Off の間は 404 feature_disabled で断る
const { read, write } = ownedBy("#1710");

const understanding = z.strictObject({
  viewpoint: understandingViewpoint,
  // 今の段。まだ記録が無ければ not_discussed
  stage: understandingStage,
  // 今の段になった時刻。まだ記録が無ければ null
  changed_at: at.nullable(),
  // 今の段になったきっかけの Issue。無いときと、委任から読むときは null（委任の範囲の外のリポジトリの名前を出さない）
  issue: githubIssueRef.nullable(),
});
type Understanding = z.infer<typeof understanding>;

const untouched = (viewpoint: Understanding["viewpoint"]): Understanding => ({ viewpoint, stage: "not_discussed", changed_at: null, issue: null });
const DISCUSSED: Understanding = { viewpoint: "completeness", stage: "discussed", changed_at: "2026-01-01T00:00:00.000Z", issue: "acme/web#12" };
const REVERTED: Understanding = { ...DISCUSSED, stage: "not_discussed", issue: null };

export const UNDERSTANDING_OPERATIONS = [
  // 5 つの観点を、いつも同じ順に全部返す
  read("understandings.list", ["F2"], {
    item: z.strictObject({}),
    result: okList(understanding),
    rowId: "viewpoint",
    reasons: [FEATURE_DISABLED],
    examples: { normal: [list([DISCUSSED, ...UNDERSTANDING_VIEWPOINTS.slice(1).map(untouched)])], edge: [list(UNDERSTANDING_VIEWPOINTS.map(untouched))] },
  }),
  // 段を進める。今の段が同じか先なら、何も書かずに今の段を返す（段を下げるのは understandings.revert だけ）
  write("understandings.advance", ["F2"], "manage", {}, {
    item: z.strictObject({ viewpoint: understandingViewpoint, stage: understandingStage.exclude(["not_discussed"]), issue: githubIssueRef.optional() }),
    sameTarget: ["viewpoint"],
    reasons: [FEATURE_DISABLED],
    result: okItem(understanding),
    examples: { normal: [one(DISCUSSED)], edge: [] },
  }),
  // 段を戻す。今の段が同じか手前なら、何も書かずに今の段を返す
  write("understandings.revert", ["F2"], "manage", {}, {
    item: z.strictObject({ viewpoint: understandingViewpoint, stage: understandingStage.exclude(["explained"]) }),
    sameTarget: ["viewpoint"],
    reasons: [FEATURE_DISABLED],
    result: okItem(understanding),
    examples: { normal: [one(REVERTED)], edge: [] },
  }),
] as const;

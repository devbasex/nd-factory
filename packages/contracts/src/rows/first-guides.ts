import { z } from "zod";
import { idOf } from "../ids.ts";
import { rowCodec } from "../row-codec.ts";
import { githubRepo, issueTracker, utcDateTime } from "../values.ts";
import { overwriteRow, type RowKey } from "./common.ts";

// 最初の 1 件の案内の行（docs/nd-factory/detail/users-and-teams.md の「最初の 1 件の案内の行」）

// 小さい 1 件を任せる段で任せた Issue。終わった実行は 7 日でキューから消えるので、ここに残す。2 件目からは書かない
const firstGuideTask = z.strictObject({
  project_id: idOf("prj"),
  // 実行のリポジトリの GitHub の owner/name
  repository: githubRepo,
  number: z.int().min(1),
  // チケットの管理先が GitHub でなければ持つ（number は、その管理先の番号）
  tracker: issueTracker.optional(),
  pr: z.int().min(1).optional(),
  started_at: utcDateTime,
  // 実行が終わるまでは持たない
  finished_at: utcDateTime.optional(),
});
export type FirstGuideTask = z.infer<typeof firstGuideTask>;

// 案内の行（USER#<利用者> / FIRST_GUIDE）。上書き。1 人に 1 行で、プロジェクトのセッションを初めて始めたときだけ作る。
// 設定を入れる段と承認の範囲を決める段が済んだかは、リポジトリの今の値から決めるので持たない
export const firstGuideRow = overwriteRow(1, {
  user_id: idOf("usr"),
  closed: z.boolean(),
  task: firstGuideTask.optional(),
  // 結果を見た時刻。見るまでは持たない
  seen_at: utcDateTime.optional(),
  created_at: utcDateTime,
});
export type FirstGuideRow = z.infer<typeof firstGuideRow>;
export const firstGuideKey = (row: Pick<FirstGuideRow, "user_id">): RowKey => ({ pk: `USER#${row.user_id}`, sk: "FIRST_GUIDE" });
export const firstGuideCodec = rowCodec({ latest: { version: 1, schema: firstGuideRow }, writeVersion: 1, keyOf: firstGuideKey });

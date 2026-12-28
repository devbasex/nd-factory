import { z } from "zod";
import { evaluatedFlag, FEATURE_FLAGS_MAX } from "../feature-flags.ts";
import { okItem } from "../operation.ts";
import { ownedBy } from "./marks.ts";
import { one } from "./samples.ts";

// F46: フィーチャートグル（#1750。docs/nd-factory/detail/saas-admin.md）。呼んだ人に効く値だけを、API が評価して返す
const { read } = ownedBy("#1750");

// 定義のフラグを 1 件ずつ、名前と真偽だけで返す。ほかの利用者の値と、どの段で決まったかは返さない
const flagsResult = z.strictObject({ flags: z.array(evaluatedFlag).max(FEATURE_FLAGS_MAX) });

export const FEATURE_FLAG_OPERATIONS = [
  read("feature_flags.get", ["F46"], {
    item: z.strictObject({}),
    result: okItem(flagsResult),
    examples: {
      normal: [one({ flags: [{ name: "notice.web_push", on: true }, { name: "notice.slack", on: false }] })],
      // 名前の長さの上限
      edge: [one({ flags: [{ name: `a${".b".repeat(31)}`, on: true }] })],
      empty: one({ flags: [] }),
    },
  }),
] as const;

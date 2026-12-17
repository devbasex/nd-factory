import { z } from "zod";
import { repairIdentity, rowCodec } from "../row-codec.ts";
import { idOf } from "../ids.ts";
import { githubIssueRef, money, utcDateTime } from "../values.ts";
import { overwriteRow, type RowKey } from "./common.ts";

// db-usage の行（費用の記録）。セッションと Issue の組ごとに 1 件を持ち、NDF の累計の額で上書きする（足すと二重になる）

export const usageKind = z.enum(["compute", "inference", "byok_inference", "machine_time"]);

export const usageQuantity = z.strictObject({
  unit: z.enum(["seconds", "tokens_in", "tokens_out", "tokens_cache"]),
  value: z.int().min(0),
});

// 費用の記録の ID（<セッションの ID>#<Issue>）。同じ Issue を続けて流しても同じ ID になる
export const costId = z.string().min(1).max(200);
export const costIdOf = (sessionId: string, issue: string): string => `${sessionId}#${issue}`;

// 費用の記録（PROJECT#<プロジェクト> / COST#<費用の記録の ID>）。上書き
export const costRecordRow = overwriteRow(1, {
  project_id: idOf("prj"),
  session_id: idOf("ses"),
  cost_id: costId,
  issue: githubIssueRef,
  kind: usageKind,
  quantity: z.array(usageQuantity),
  // 量だけのものは 0
  amount: money,
  // 額が最後に変わった時刻
  occurred_at: utcDateTime,
});
export type CostRecordRow = z.infer<typeof costRecordRow>;
export const costRecordKey = (row: CostRecordRow): RowKey => ({ pk: `PROJECT#${row.project_id}`, sk: `COST#${row.cost_id}` });

// 行の版の読み手と書き手。今の行はどれも版 1 で、前の版を持たない。
// U3b より前の書き手が保存した行（incarnation と、U3b で足した version の無い行）を、旧形式の補い（repairIdentity）で読む
export const costRecordCodec = rowCodec({ latest: { version: 1, schema: costRecordRow }, writeVersion: 1, repair: repairIdentity({ version: false }), keyOf: costRecordKey });

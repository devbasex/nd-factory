import { z } from "zod";
import { idOf } from "../../ids.ts";
import { SECRET_CANDIDATES_MAX, secretCandidate } from "../../secret-sources.ts";
import { ownedBy } from "../marks.ts";
import { batchItemResult, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#1505");

export const SECRET_SCANS_OPERATIONS = [
  // PC の認証情報の候補を探す依頼を読み、候補を返す。どの依頼に返したかだけを操作の記録に残し、名前と場所は残さない
  self("machine", "machine.secret_scans.list", "write"),
  self("machine", "machine.secret_scans.update", "write", { auditKeys: ["machine_id", "scan_ids"] }),
] as const;

// ---- PC の認証情報の候補（#1505。docs/nd-factory/secret-transfer.md の「見つける場所」） ----

// 1 回に渡す、探す依頼の数の上限。残りは次の回に渡す
export const SECRET_SCAN_BATCH_MAX = 8;
export const secretScansRequest = z.strictObject({});
// まだ候補を返していない依頼。nd ランタイムは決めた場所を 1 回読み、どの依頼にも同じ候補を返す
export const secretScansResponse = z.strictObject({ scans: z.array(z.strictObject({ scan_id: idOf("scn") })).max(SECRET_SCAN_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });
export type SecretScansResponse = z.infer<typeof secretScansResponse>;
// 依頼ごとの候補。候補は名前・種類・場所・大きさ・推す扱いだけで、値の欄を形の上で持たない
export const secretScanResult = z.strictObject({ scan_id: idOf("scn"), candidates: z.array(secretCandidate).max(SECRET_CANDIDATES_MAX) });
export type SecretScanResult = z.infer<typeof secretScanResult>;
export const secretScanResultsRequest = z
  .strictObject({ scans: z.array(secretScanResult).min(1).max(SECRET_SCAN_BATCH_MAX) })
  .refine((v) => new Set(v.scans.map((scan) => scan.scan_id)).size === v.scans.length, { message: "scan_id が重なる" });
export type SecretScanResultsRequest = z.infer<typeof secretScanResultsRequest>;
// closed は、期限を過ぎたか、もう候補を受けた依頼
export const secretScanResultsResponse = z.strictObject({ results: z.array(batchItemResult).max(SECRET_SCAN_BATCH_MAX), request_interval_seconds: requestIntervalSeconds });

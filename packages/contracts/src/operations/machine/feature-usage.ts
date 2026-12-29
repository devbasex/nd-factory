import { z } from "zod";
import { featureUsageReport } from "../../rows/saas.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#2635");

export const FEATURE_USAGE_OPERATIONS = [
  // SaaS オーナーの PC のセッションの中で、機能の使われ方を読む。読んだことだけを残す
  self("machine", "machine.feature_usage.get", "write", PERIODIC),
] as const;

// 機能の使われ方（machine.feature_usage.get。docs/nd-factory/feature-usage.md）。持ち主が SaaS オーナーでないマシンには 404 not_found
export const featureUsageRequest = z.strictObject({});
export const featureUsageResponse = z.strictObject({ ...featureUsageReport.shape, request_interval_seconds: requestIntervalSeconds });

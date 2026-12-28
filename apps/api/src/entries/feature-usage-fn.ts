import { createClock } from "@nd-factory/core/clock";
import { createDb, dynamoDocumentClient } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import { countFeatureUsage } from "../modules/saas/feature-usage.ts";
import { tableNamesOf } from "./api-fn.ts";

// 機能の使われ方を数える Lambda の起点。スケジュールが 1 日 1 回呼ぶ。中身は modules/saas/feature-usage.ts にある。
// 読み書きできなければ投げ、Lambda の失敗として残す。数え残した日は次の日の回が数える
export const handler = async (): Promise<void> => {
  await countFeatureUsage({ db: createDb(dynamoDocumentClient(), tableNamesOf(process.env)), clock: createClock(), log: createLogger({ request_id: "scheduled", fn: "feature-usage-fn", endpoint: "scheduled" }) });
};

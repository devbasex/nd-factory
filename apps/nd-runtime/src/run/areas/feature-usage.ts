import { featureUsageResponse } from "@nd-factory/contracts/machine-endpoint";
import { type FeatureUsageAsk, featureUsageAsksOf, type FeatureUsageOutcome, readOutcomeOf, writeFeatureUsageOutcome } from "../../feature-usage.ts";
import { createWithdrawableQueue } from "../../session-messages.ts";
import { failedOf } from "../../rejected-requests.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { Step } from "../link.ts";

/** セッションの中の `nd-feature-usage` の頼み（docs/nd-factory/feature-usage.md の「セッションの中で読む」）。API から読み、結果をコンテナへ書き戻す */
export function createArea({ base: { log }, link: { exchange, finish }, sessions }: RunContext): RunArea {
  const asks = createWithdrawableQueue<FeatureUsageAsk>();

  const doFeatureUsage = async (): Promise<Step> => {
    const item = asks.next();
    if (item === null) return {};
    // 断られても、ここでは何もしない: 下で、送れなかった結果をコマンドへ書き戻し、依頼を片付ける
    const { data, failed } = await exchange("feature_usage", "feature_usage/get", {}, featureUsageResponse, [item.session_id], () => undefined);
    const outcome: FeatureUsageOutcome | null = data !== null ? readOutcomeOf(data) : failed.kind === "rejected" ? failedOf(failed) : null;
    if (outcome !== null) {
      const place = (await sessions.places()).find((p) => p.container_id === item.session_id);
      if (place !== undefined) await writeFeatureUsageOutcome(sessions.jobs, place.container_id, item.request_id, outcome);
      asks.settle(item);
      // 数と機能の名前は書かない
      log("feature_usage_read", { session_id: item.session_id, result: outcome.result });
    }
    return await finish(failed);
  };
  return {
    steps: { feature_usage: doFeatureUsage },
    due: () => ({ featureUsageDue: asks.next() !== null }),
    readRequests: async (reading) => asks.replace(reading.container_id, featureUsageAsksOf(reading)),
  };
}

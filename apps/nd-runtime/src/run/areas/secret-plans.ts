import { secretTransferPlanResponse } from "@nd-factory/contracts/machine-endpoint";
import { scanSecretCandidates } from "../../secret-scan.ts";
import { createSecretPlanQueue, secretPlanRequestsOf, writeSecretPlanOutcome } from "../../secret-transfer-plans.ts";
import { failedOf, rejectedText } from "../../rejected-requests.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { Step } from "../link.ts";

/** セッションの中の `nd-secret-transfer scan|plan`（secret-transfer.md の「相談しながら送る」） */
export function createArea({ base: { io, log }, link: { exchange, finish }, sessions }: RunContext): RunArea {
  /** 「ndf-home」のセッションの中の `nd-secret-transfer scan|plan` の依頼（secret-transfer.md の「相談しながら送る」）。返しと同じ間隔で見に行く */
  const secretPlans = createSecretPlanQueue(() => scanSecretCandidates(io.home));

  /**
   * セッションの中の `nd-secret-transfer scan|plan` の依頼を 1 件送り、結果をコンテナへ書き戻す。探す依頼は、ここで PC の決めた場所を読み、名前・種類・場所・大きさ・推す扱いだけを送る。
   * 値は読まない。拒まれた要求は、送れなかったとしてコマンドへ返す。ログには数だけを残す
   */
  const doSecretPlans = async (): Promise<Step> => {
    const item = secretPlans.next();
    if (item === null) return {};
    const place = (await sessions.places()).find((p) => p.container_id === item.container_id);
    const prepared = await secretPlans.prepare(item);
    if ("outcome" in prepared) {
      if (place !== undefined) await writeSecretPlanOutcome(sessions.jobs, place.container_id, item.request_id, prepared.outcome);
      secretPlans.settle(item);
      return {};
    }
    // 断られても、ここでは何もしない: 下で、送れなかった結果をコマンドへ書き戻し、依頼を片付ける
    const { data, failed } = await exchange("secret_plans", "secret_transfer_plans/create", prepared.send, secretTransferPlanResponse, [item.container_id], () => undefined);
    const outcome = data !== null ? secretPlans.outcomeOf(item, prepared.found, data.result) : failed.kind === "rejected" ? { result: "failed" as const, text: rejectedText(failedOf(failed)) } : null;
    if (outcome !== null) {
      if (place !== undefined) await writeSecretPlanOutcome(sessions.jobs, place.container_id, item.request_id, outcome);
      secretPlans.settle(item);
      log("secret_planned", { action: item.action, candidates: prepared.found.candidates.length, entries: prepared.send.entries.length, result: outcome.result });
    }
    return await finish(failed);
  };
  return {
    steps: { secret_plans: doSecretPlans },
    due: () => ({ secretPlansDue: secretPlans.next() !== null }),
    readRequests: async (reading) => secretPlans.add(secretPlanRequestsOf(reading)),
  };
}

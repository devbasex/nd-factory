import { type SettingPlanRequest, settingPlanResponse } from "@nd-factory/contracts/machine-endpoint";
import { createRelayQueue } from "../../approval-triages.ts";
import { callerRole } from "../../caller-role.ts";
import { holdResultOf, type PlacedSettingPlan, settingPlanRequestPath, settingPlanRequestsOf, type SettingPlanResult, writeSettingPlanResult } from "../../setting-plans.ts";
import { failedOf, rejectedText } from "../../rejected-requests.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { Step } from "../link.ts";

/** セッションの中の `nd-settings` の依頼（docs/nd-factory/detail/setting-plans.md の「設定の案」）。オーガナイザーの返しと同じ間隔で見に行く */
export function createArea({ base: { log }, link: { exchange, finish }, readings, sessions, featureFlags }: RunContext): RunArea {
  const plans = createRelayQueue<PlacedSettingPlan>();

  /** 要求に載せる、依頼を出した会話の役。トグルが Off か、トグルを知らない前の版の API なら載せない（知らない項目のある要求を断る） */
  const roleOf = async (item: PlacedSettingPlan) => {
    if (!featureFlags.isOn("session_settings")) return {};
    const place = (await sessions.places()).find((p) => p.container_id === item.container_id);
    const conversations = readings.reportedAll().filter((notice) => notice.containerId === item.container_id);
    return { role: place === undefined ? ("other" as const) : await callerRole(place.run("sh"), settingPlanRequestPath(item), conversations) };
  };

  /** 依頼を 1 件送り、結果をコンテナへ書き戻す。拒まれた要求は、送れなかったとしてコマンドへ返す。ログには変更の種類と結果だけを残す */
  const doSettingPlans = async (): Promise<Step> => {
    const item = plans.next();
    if (item === null) return {};
    const sender: Pick<SettingPlanRequest, "role"> = await roleOf(item);
    // 断られても、ここでは何もしない: 下で、送れなかった結果をコマンドへ書き戻し、依頼を片付ける
    const { data, failed } = await exchange("setting_plans", "setting_plans/create", { session_id: item.container_id, changes: item.changes, ...sender }, settingPlanResponse, [item.container_id], () => undefined);
    const result: SettingPlanResult | null = data !== null ? (item.hold === true ? holdResultOf(data.result, sender.role) : data.result) : failed.kind === "rejected" ? { result: "failed", text: rejectedText(failedOf(failed)) } : null;
    if (result !== null) {
      const place = (await sessions.places()).find((p) => p.container_id === item.container_id);
      if (place !== undefined) await writeSettingPlanResult(sessions.jobs, place.container_id, item.request_id, result);
      plans.settle(item);
      log("settings_planned", { kinds: item.changes.map((change) => change.kind), result: result.result });
    }
    return await finish(failed);
  };
  return {
    steps: { setting_plans: doSettingPlans },
    due: () => ({ settingPlansDue: plans.next() !== null }),
    readRequests: async (reading) => plans.add(settingPlanRequestsOf(reading)),
  };
}

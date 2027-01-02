import { cloudSetupReportResponse, cloudSetupsResponse } from "@nd-factory/contracts/machine-endpoint";
import { createCloudSetupManager } from "../../cloud-setups.ts";
import { createStreamRunner } from "../../command.ts";
import { guardStream } from "../../storage-recovery.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** クラウドの自動設定の、指示の受け取りと知らせ */
export function createArea({ base: { deps, log, now, waker }, link: { exchange, finish, handleFailure }, sessions, containersAllowed, featureFlags }: RunContext): RunArea {
  const isOn = (): boolean => featureFlags.isOn("cloud_setup");
  const setups = createCloudSetupManager({
    docker: sessions.docker,
    stream: guardStream(deps.dockerStream ?? createStreamRunner("docker"), containersAllowed),
    containers: sessions.manager,
    isOn,
    now,
    onReport: () => waker.wake(),
    // 理由のコードだけを残す。URL・コード・CLI の出力は書かない
    onProblem: (reason) => log("cloud_setup_problem", { reason }),
  });
  let ordersDue = false;

  const doSetups = async (): Promise<Step> => {
    ordersDue = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、次のハートビートの応答が、指示があることをまた知らせる
    const { data, failed } = await exchange("cloud_setups", "cloud_setups/list", {}, cloudSetupsResponse, [], () => undefined);
    if (failed !== null) {
      ordersDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    setups.accept(data.setups);
    return await finish(null);
  };

  /** 知らせを、できた順に 1 件ずつ送る */
  const doReports = async (): Promise<Step> => {
    const [report] = setups.reports();
    if (report === undefined) return {};
    // 断られても、ここでは何もしない: 要求ごと断られたときも、件が断られたときも、下で同じく準備を止めて片付ける
    const { data, failed } = await exchange("cloud_setup_reports", "cloud_setup_reports/create", report, cloudSetupReportResponse, [], () => undefined);
    if (isSettled(failed)) setups.sent(report, data?.result !== "recorded");
    return await finish(failed);
  };
  return {
    steps: { cloud_setups: doSetups, cloud_setup_reports: doReports },
    due: () => ({ cloudSetupsDue: ordersDue, cloudSetupReportsDue: setups.reports().length > 0 }),
    heard: (response) => {
      if (response.has_cloud_setups === true) ordersDue = true;
    },
    woken: (type) => {
      if (type === "auth" && isOn()) ordersDue = true;
    },
    dockerReady: () => setups.refresh(),
    busy: () => setups.busy(),
    close: () => setups.close(),
  };
}

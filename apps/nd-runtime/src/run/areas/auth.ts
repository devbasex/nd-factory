import { authLoginsResponse, authReportsResponse } from "@nd-factory/contracts/machine-endpoint";
import { NDF_AUTHS_MAX } from "@nd-factory/contracts/rows/local";
import { createNdfAuthManager } from "../../ndf-auths.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** NDF の認証（ログイン・取り消し・認証を外す） */
export function createArea({ base: { log, now, waker }, link: { exchange, finish, handleFailure }, sessions }: RunContext): RunArea {
  const ndfAuths = createNdfAuthManager({
    jobs: sessions.jobs,
    deviceSides: sessions.loginSides,
    prepareLogin: async (onImage) => await sessions.manager.prepareLogin(onImage),
    authHolds: async () => await sessions.manager.authHolds(),
    now,
    onReport: () => waker.wake(),
    // 理由のコードだけを残す。URL・コード・認証コードは書かない
    onProblem: (reason) => log("ndf_auth_problem", { reason }),
  });
  let authLoginsDue = false;

  /** NDF の認証のログイン・取り消し・認証を外す指示を受け取り、裏で進める */
  const doAuthLogins = async (): Promise<Step> => {
    authLoginsDue = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で authLoginsDue に残す
    const { data, failed } = await exchange("auth_logins", "auth_logins/list", { removals: true }, authLoginsResponse, [], () => undefined);
    if (failed !== null) {
      authLoginsDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    ndfAuths.accept(data.logins, data.cancelled);
    return await finish(null);
  };

  /** NDF の認証の知らせと状態を送る。閉じたと返った知らせ（期限切れ・取り消し）も片付ける */
  const doAuthReports = async (): Promise<Step> => {
    const reports = ndfAuths.reports().slice(0, NDF_AUTHS_MAX);
    const statuses = ndfAuths.statuses();
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で知らせを片付けて送り直さない
    const { failed } = await exchange("auth_reports", "auth_reports/create", { reports, ...(statuses === undefined ? {} : { statuses }) }, authReportsResponse, [], () => undefined);
    if (isSettled(failed)) ndfAuths.sent(reports, statuses);
    return await finish(failed);
  };
  return {
    steps: { auth_logins: doAuthLogins, auth_reports: doAuthReports },
    due: () => ({ authLoginsDue, authReportsDue: ndfAuths.reports().length > 0 || ndfAuths.statuses() !== undefined }),
    heard: (response) => {
      if (response.has_auth_logins === true) authLoginsDue = true;
    },
    woken: (type) => {
      if (type === "auth") authLoginsDue = true;
    },
    dockerReady: () => ndfAuths.refresh(),
    busy: () => ndfAuths.busy(),
    usesPart: () => ndfAuths.working(),
  };
}

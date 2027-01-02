import { type SecretCheckResultRequest, secretCheckResultResponse, secretChecksResponse } from "@nd-factory/contracts/machine-endpoint";
import { runSecretCheck } from "../../secret-check.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** シークレットの接続の確認の依頼（mission-scenario-checks.md の「接続の確認」）。依頼は 1 回だけ渡されるので、受けたものを 1 回だけ打つ */
export function createArea({ base: { log, waker }, link: { exchange, finish, handleFailure }, sessions }: RunContext): RunArea {
  let secretChecksDue = false;
  let running = 0;
  // 返し終えるまで持つ、依頼の ID と結果の種類
  let results: SecretCheckResultRequest[] = [];

  /** 依頼を受け取り、それぞれのセッションの中で打ち始める。10 秒かかりうるので、ほかの要求を待たせない */
  const doSecretChecks = async (): Promise<Step> => {
    secretChecksDue = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で secretChecksDue に残す
    const { data, failed } = await exchange("secret_checks", "secret_checks/list", {}, secretChecksResponse, [], () => undefined);
    if (failed !== null) {
      secretChecksDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    for (const check of data.checks) {
      running += 1;
      void runSecretCheck(sessions.manager.runnerOf(check.session_id, "sh"), check).then((result) => {
        running -= 1;
        results = [...results, { check_id: check.check_id, result }];
        waker.wake();
      });
    }
    // 数だけを残す。名前と結果は書かない
    if (data.checks.length > 0) log("secret_checks_started", { checks: data.checks.length });
    return await finish(null);
  };

  /** 結果を 1 つ返す。閉じたと返った依頼（期限切れ・もう受けたもの）も片付ける */
  const doSecretCheckResults = async (): Promise<Step> => {
    const [result] = results;
    if (result === undefined) return await finish(null);
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で結果を片付けて送り直さない
    const { failed } = await exchange("secret_check_results", "secret_checks/update", result, secretCheckResultResponse, [], () => undefined);
    if (isSettled(failed)) results = results.filter((one) => one !== result);
    return await finish(failed);
  };
  return {
    steps: { secret_checks: doSecretChecks, secret_check_results: doSecretCheckResults },
    due: () => ({ secretChecksDue, secretCheckResultsDue: results.length > 0 }),
    heard: (response) => {
      if (response.has_secret_checks === true) secretChecksDue = true;
    },
    // 入れ替えで起こし直すと、打っている途中の結果を失う
    busy: () => running > 0 || results.length > 0,
  };
}

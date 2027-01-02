import { SECRET_SCAN_BATCH_MAX, type SecretScanResult, secretScanResultsResponse, secretScansResponse } from "@nd-factory/contracts/machine-endpoint";
import { scanSecretCandidates } from "../../secret-scan.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, isUnanswered, type Step } from "../link.ts";

/** PC の認証情報を探す依頼（secret-transfer.md の「見つける場所」） */
export function createArea({ base: { io, log }, link: { exchange, finish, handleFailure } }: RunContext): RunArea {
  // PC の認証情報を探す依頼があると知らされた。探した候補は、返し終えるまで持つ（値は持たない）
  let secretScansDue = false;
  let secretScanResults: SecretScanResult[] = [];

  /** PC の認証情報を探す依頼を受け取り、決めた場所を 1 回読む。候補は名前・種類・場所・大きさ・推す扱いだけで、値を読まない（secret-transfer.md の「見つける場所」） */
  const doSecretScans = async (): Promise<Step> => {
    secretScansDue = false;
    // 断られても、ここでは何もしない: 受け取りの要求で失うものは無く、繰り返さないことは下で secretScansDue に残す
    const { data, failed } = await exchange("secret_scans", "secret_scans/list", {}, secretScansResponse, [], () => undefined);
    if (failed !== null) {
      secretScansDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    if (data.scans.length > 0) {
      const found = await scanSecretCandidates(io.home);
      const waiting = new Set(secretScanResults.map((result) => result.scan_id));
      secretScanResults = [...secretScanResults, ...data.scans.filter((scan) => !waiting.has(scan.scan_id)).map((scan) => ({ scan_id: scan.scan_id, ...found }))];
      // 数だけを残す。名前と場所は書かない
      log("secret_scanned", { scans: data.scans.length, candidates: found.candidates.length });
    }
    return await finish(null);
  };

  /** 探した候補を返す。閉じたと返った依頼（期限切れ・もう受けたもの）も片付ける */
  const doSecretScanResults = async (): Promise<Step> => {
    const scans = secretScanResults.slice(0, SECRET_SCAN_BATCH_MAX);
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で結果を片付けて送り直さない
    const { failed } = await exchange("secret_scan_results", "secret_scans/update", { scans }, secretScanResultsResponse, [], () => undefined);
    if (isSettled(failed)) secretScanResults = secretScanResults.filter((result) => !scans.includes(result));
    return await finish(failed);
  };
  return {
    steps: { secret_scans: doSecretScans, secret_scan_results: doSecretScanResults },
    due: () => ({ secretScansDue, secretScanResultsDue: secretScanResults.length > 0 }),
    heard: (response) => {
      if (response.has_secret_scans === true) secretScansDue = true;
    },
  };
}

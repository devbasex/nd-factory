import { sessionSecretsResponse } from "@nd-factory/contracts/machine-endpoint";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { SendFailure, Step } from "../link.ts";

/** 始める途中のセッションに渡すシークレットの受け取り */
export function createArea({ link, sessions: { secretReceiver } }: RunContext): RunArea {
  /** 始める途中のセッション 1 つに渡すシークレットを受け取る。応答の本文はログに出さない */
  const doSessionSecrets = async (): Promise<Step> => {
    link.mark("session_secrets");
    let failed: SendFailure | null = null;
    await secretReceiver.exchange(async (request) => {
      // 断られても、ここでは何もしない: 会話への知らせは要求の列が出し、いつ頼み直すかは、答えが無かったことを受けた部品（session-secrets.ts）が決める
      const answer = await link.request("session_secrets/list", request, sessionSecretsResponse, [request.session_id], () => undefined);
      failed = answer.failed ?? failed;
      return answer.data;
    });
    return await link.finish(failed);
  };
  return { steps: { session_secrets: doSessionSecrets }, due: () => ({ sessionSecretsDue: secretReceiver.due() }) };
}

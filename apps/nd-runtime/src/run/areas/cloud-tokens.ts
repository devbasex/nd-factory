import { cloudTokensResponse } from "@nd-factory/contracts/machine-endpoint";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { SendFailure, Step } from "../link.ts";

/** セッションに渡すクラウドの 1 時間の証明の受け取りと入れ替え */
export function createArea({ base: { persist }, link, sessions: { cloudTokenKeeper, cloudTokensChanged } }: RunContext): RunArea {
  /** セッションに渡すクラウドの証明を 1 つ受け取るか入れ替え、期限の過ぎた証明を空にする。応答の本文はログに出さない */
  const doCloudTokens = async (): Promise<Step> => {
    link.mark("cloud_tokens");
    let failed: SendFailure | null = null;
    let sent = false;
    await cloudTokenKeeper.exchange(async (request) => {
      sent = true;
      // 断られても、ここでは何もしない: 会話への知らせは要求の列が出し、いつ頼み直すかは、答えが無かったことを受けた部品（session-cloud-tokens.ts）が決める
      const answer = await link.request("cloud_tokens/list", request, cloudTokensResponse, [request.session_id], () => undefined);
      failed = answer.failed ?? failed;
      return answer.data;
    });
    if (cloudTokensChanged()) await persist();
    if (failed !== null) return link.handleFailure(failed);
    if (sent) await link.afterOk();
    return {};
  };
  return {
    steps: { cloud_tokens: doCloudTokens },
    due: () => ({ cloudTokensDue: cloudTokenKeeper.due() }),
    reported: ({ containers }) => {
      if (containers?.sessions !== undefined) cloudTokenKeeper.follow(containers.sessions.flatMap((s) => (s.state === "paused" ? [s.session_id] : [])));
    },
  };
}

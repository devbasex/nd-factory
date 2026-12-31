import { missionTokensResponse } from "@nd-factory/contracts/machine-endpoint";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { SendFailure, Step } from "../link.ts";

/** ミッションの証明の受け取りと差し替え。フィーチャートグル mission_token が Off の間は、頼まず、置いた証明を消す */
export function createArea({ base: { persist }, link, sessions: { missionTokenKeeper, followMissions }, featureFlags }: RunContext): RunArea {
  /** 証明を 1 つ受け取って置く。応答の本文はログに出さない */
  const doMissionTokens = async (): Promise<Step> => {
    link.mark("mission_tokens");
    let failed: SendFailure | null = null;
    let sent = false;
    await missionTokenKeeper.exchange(async (request) => {
      sent = true;
      // 断られても、ここでは何もしない: 会話への知らせは要求の列が出し、いつ頼み直すかは、答えが無かったことを受けた部品（session-proofs.ts）が決める
      const answer = await link.request("mission_tokens/create", request, missionTokensResponse, [request.session_id], () => undefined);
      failed = answer.failed;
      return answer.data;
    });
    await persist();
    return sent ? await link.finish(failed) : {};
  };
  return {
    steps: { mission_tokens: doMissionTokens },
    due: () => ({ missionTokensDue: featureFlags.isOn("mission_token") && missionTokenKeeper.due() }),
    heard: () => void followMissions(),
  };
}

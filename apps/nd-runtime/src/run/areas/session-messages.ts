import { type SessionMessageRequest, sessionMessageResponse } from "@nd-factory/contracts/machine-endpoint";
import { createWithdrawableQueue, outcomeOf, sessionMessagesOf, type SessionMessageOutcome, writeSessionMessageOutcome } from "../../session-messages.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { Step } from "../link.ts";

/** セッションの中の `nd-session-message` の依頼（session-messages.md）。1 件ずつ API へ送り、結果をコンテナへ書き戻す */
export function createArea({ base: { log }, link: { exchange, finish }, sessions }: RunContext): RunArea {
  const messages = createWithdrawableQueue<SessionMessageRequest>();

  const doSessionMessages = async (): Promise<Step> => {
    const item = messages.next();
    if (item === null) return {};
    const { data, failed } = await exchange("session_messages", "session_messages/create", item, sessionMessageResponse, [item.session_id]);
    // 応答が届かなければ、同じ依頼の ID で送り直す。API は二重に残さない
    const outcome: SessionMessageOutcome | null = data !== null ? outcomeOf(data.result) : failed.kind === "rejected" ? { result: "failed", status: failed.status } : null;
    if (outcome !== null) {
      const place = (await sessions.places()).find((p) => p.container_id === item.session_id);
      if (place !== undefined) await writeSessionMessageOutcome(sessions.jobs, place.container_id, item.request_id, outcome);
      messages.settle(item);
      // 送り先と文は書かない
      log("session_message_sent", { session_id: item.session_id, result: outcome.result, ...(outcome.result === "refused" ? { reason: outcome.reason } : {}) });
    }
    return await finish(failed);
  };
  return {
    steps: { session_messages: doSessionMessages },
    due: () => ({ sessionMessagesDue: messages.next() !== null }),
    readRequests: async (reading) => messages.replace(reading.container_id, sessionMessagesOf(reading)),
  };
}

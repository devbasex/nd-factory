import { type SessionMessageRequest, sessionMessageResponse, sessionMessageStatusResponse } from "@nd-factory/contracts/machine-endpoint";
import { createWithdrawableQueue, outcomeOf, type SessionMessageCheck, type SessionMessageCheckOutcome, sessionMessagesOf, type SessionMessageOutcome, writeSessionMessageOutcome } from "../../session-messages.ts";
import { failedOf } from "../../rejected-requests.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { Step } from "../link.ts";

/** セッションの中の `nd-session-message` の依頼（session-messages.md）。1 件ずつ API へ送り、結果をコンテナへ書き戻す */
export function createArea({ base: { log }, link: { exchange, finish }, sessions }: RunContext): RunArea {
  const messages = createWithdrawableQueue<SessionMessageRequest | SessionMessageCheck>();

  /** 結果をコンテナへ書き戻し、依頼を外す */
  const settle = async (item: SessionMessageRequest | SessionMessageCheck, outcome: SessionMessageOutcome | SessionMessageCheckOutcome): Promise<void> => {
    const place = (await sessions.places()).find((p) => p.container_id === item.session_id);
    if (place !== undefined) await writeSessionMessageOutcome(sessions.jobs, place.container_id, item.request_id, outcome);
    messages.settle(item);
  };

  const send = async (item: SessionMessageRequest): Promise<Step> => {
    // 断られても、ここでは何もしない: 下で、送れなかった結果をコマンドへ書き戻し、依頼を片付ける
    const { data, failed } = await exchange("session_messages", "session_messages/create", item, sessionMessageResponse, [item.session_id], () => undefined);
    // 応答が届かなければ、同じ依頼の ID で送り直す。API は二重に残さない
    const outcome: SessionMessageOutcome | null = data !== null ? outcomeOf(data.result) : failed.kind === "rejected" ? failedOf(failed) : null;
    if (outcome !== null) {
      await settle(item, outcome);
      // 送り先と文は書かない
      log("session_message_sent", { session_id: item.session_id, result: outcome.result, ...(outcome.result === "refused" ? { reason: outcome.reason } : {}) });
    }
    return await finish(failed);
  };

  /** 送った文が渡ったかを読む。応答が届かなければ、読み直す */
  const check = async (item: SessionMessageCheck): Promise<Step> => {
    // 断られても、ここでは何もしない: 下で、送れなかった結果をコマンドへ書き戻し、依頼を片付ける
    const { data, failed } = await exchange("session_messages", "session_messages/get", { request_id: item.sent_request_id, session_id: item.session_id }, sessionMessageStatusResponse, [item.session_id], () => undefined);
    if (data !== null) await settle(item, { result: "read", status: data.status });
    else if (failed.kind === "rejected") await settle(item, failedOf(failed));
    return await finish(failed);
  };

  const doSessionMessages = async (): Promise<Step> => {
    const item = messages.next();
    if (item === null) return {};
    return "sent_request_id" in item ? await check(item) : await send(item);
  };
  return {
    steps: { session_messages: doSessionMessages },
    due: () => ({ sessionMessagesDue: messages.next() !== null }),
    readRequests: async (reading) => messages.replace(reading.container_id, sessionMessagesOf(reading)),
  };
}

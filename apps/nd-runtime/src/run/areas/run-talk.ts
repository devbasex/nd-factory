import { runTalkChunkResponse } from "@nd-factory/contracts/machine-endpoint";
import { readTalkOnce } from "../../collect.ts";
import { createRunTalkSender } from "../../run-talks.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import type { Step } from "../link.ts";

/** 持ち主が進捗のパネルで開いている実行の会話の会話ログを送る（#1458）。会話ログのパスは、セッションのキューの読み取りで覚えたもの */
export function createArea({ base: { muted, now }, link: { exchange, finish }, collector, queues: { issueFacts } }: RunContext): RunArea {
  const runTalks = createRunTalkSender({
    pathOf: (sessionId, talk) => issueFacts.get(sessionId)?.talkPaths.get(talk) ?? null,
    read: (sessionId, path, offset) => readTalkOnce(collector, sessionId, path, offset),
    outside: (sessionId, talk) => issueFacts.get(sessionId)?.talksOutside.add(talk),
    now,
  });

  /** 開いている実行の会話の会話ログを、サーバーが次に受ける位置から 1 チャンク送る。増えていなければ何も送らない */
  const doRunTalk = async (): Promise<Step> => {
    const request = await runTalks.next();
    if (request === null) return {};
    // 断られても、ここでは何もしない: 送った位置を進めないので、間隔を空けて同じ所から読み直す。会話への知らせは要求の列が出す
    const { data, failed } = await exchange("run_talk", "run_talk_messages/create", request, runTalkChunkResponse, [request.session_id], () => undefined);
    runTalks.sent(data);
    return await finish(failed);
  };
  return {
    steps: { run_talk: doRunTalk },
    due: () => ({ runTalkDue: !muted && runTalks.due() }),
    heard: (response) => runTalks.accept(response.run_talk_viewed),
  };
}

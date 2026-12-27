import { sessionHandoffGetResponse, sessionHandoffsResponse } from "@nd-factory/contracts/machine-endpoint";
import { RUNTIME_CONTAINER } from "../../runtime-container.ts";
import { createHandoffSender, readHandoffNote } from "../../session-handoffs.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, type SendFailure, type Step } from "../link.ts";

/** 引継ぎ文書。変わった写しを送り、「前のセッションから続ける」で始めるセッションに置く文書を受け取る（session-handoffs.ts） */
export function createArea({ base: { log, signal }, link, collector, runtimeContainer, sessions: { handoffReceiver, manager: sessionContainers } }: RunContext): RunArea {
  const { exchange, finish } = link;
  const handoffSender = createHandoffSender();

  /** 動いているセッションのコンテナの hook が写した引継ぎ文書を、1 つずつ読む。読めなかったセッションは前の値のまま。変わったものがあれば真 */
  const readHandoffs = async (): Promise<boolean> => {
    const sessions = (await sessionContainers.state()).sessions ?? [];
    handoffSender.keep(new Set(sessions.map((s) => s.session_id)));
    let changed = false;
    for (const { session_id } of sessions.filter((s) => s.state === "running")) {
      const read = await readHandoffNote(collector.docker, runtimeContainer.open() ? RUNTIME_CONTAINER : collector.name, session_id, signal);
      if (read === null || !handoffSender.update(session_id, read.handoffs)) continue;
      changed = true;
      // 本文と名前は残さない。上限を超えた文書の数だけを残す
      if (read.tooLarge > 0) log("session_handoff_too_large", { session_id, count: read.tooLarge });
    }
    return changed;
  };

  /** 始める途中のセッション 1 つに置く引継ぎ文書を受け取る。応答の本文はログに出さない */
  const doSessionHandoff = async (): Promise<Step> => {
    link.mark("session_handoff");
    let failed: SendFailure | null = null;
    await handoffReceiver.exchange(async (request) => {
      const answer = await link.request("session_handoffs/get", request, sessionHandoffGetResponse, [request.session_id]);
      failed = answer.failed ?? failed;
      // 拒まれた要求は、送り直しても変わらない
      return answer.failed?.kind === "rejected" ? { handoff: null } : answer.data;
    });
    return await finish(failed);
  };

  /** 変わった引継ぎ文書の写しを、セッション 1 つ分送る。閉じたと返った写し（相談・もう無いセッション）も、送り終えたものにする */
  const doSessionHandoffs = async (): Promise<Step> => {
    const request = handoffSender.next();
    if (request === null) return {};
    const { failed } = await exchange("session_handoffs", "session_handoffs/create", request, sessionHandoffsResponse, [request.session_id]);
    if (isSettled(failed)) handoffSender.sent(request);
    return await finish(failed);
  };
  return {
    steps: { session_handoff: doSessionHandoff, session_handoffs: doSessionHandoffs },
    due: () => ({ sessionHandoffDue: handoffReceiver.due(), sessionHandoffsDue: handoffSender.next() !== null }),
    readSessions: readHandoffs,
  };
}

import { sessionHandoffGetResponse, sessionHandoffsResponse } from "@nd-factory/contracts/machine-endpoint";
import type { RefusalNotice } from "../../refusal-notices.ts";
import { createHandoffSender } from "../../session-handoffs.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, type SendFailure, type Step } from "../link.ts";

/** 引継ぎ文書。変わった写しを送り、「前のセッションから続ける」で始めるセッションに置く文書を受け取る（session-handoffs.ts） */
/** 登録の無いリポジトリの引継ぎ文書の知らせ。登録しただけでは送り直さないので、書き直すことまで伝える */
const UNREGISTERED_WORDING = {
  fact: "このセッションの引継ぎ文書のうち、プロジェクトに登録していないリポジトリのものは、コピーを残していません（ほかのセッションへ引き継げません）",
  next: "プロジェクトの設定でリポジトリを登録するよう持ち主に頼み、登録された後に引継ぎ文書を書き直してください",
};

export function createArea({ base: { log }, link, sessions: { handoffReceiver, jobs, manager: sessionContainers }, tellRefusal }: RunContext): RunArea {
  const { exchange, finish } = link;
  const handoffSender = createHandoffSender();
  /** 会話へまだ置けていない、写しを残さなかった知らせ。セッションごとに最後の 1 つ */
  const untold = new Map<string, RefusalNotice>();

  /** 知らせを会話へ置く。置けなければ残し、次に読むときにまた試す */
  const tellUntold = async (): Promise<void> => {
    for (const [sessionId, notice] of [...untold]) if ((await tellRefusal(notice)) !== "undelivered") untold.delete(sessionId);
  };

  /** 動いているセッションのコンテナの hook が写した引継ぎ文書を、1 つずつ読む。読めなかったセッションは前の値のまま。変わったものがあれば真 */
  const readHandoffs = async (): Promise<boolean> => {
    const sessions = (await sessionContainers.state()).sessions ?? [];
    const sessionIds = new Set(sessions.map((s) => s.session_id));
    handoffSender.keep(sessionIds);
    for (const id of [...untold.keys()]) if (!sessionIds.has(id)) untold.delete(id);
    await tellUntold();
    let changed = false;
    for (const { session_id } of sessions.filter((s) => s.state === "running")) {
      const read = await jobs.read_handoffs({ session_id });
      if (read === null || !handoffSender.update(session_id, { handoffs: read.handoffs, complete: read.complete })) continue;
      changed = true;
      // 本文と名前は残さない。上限を超えた文書の数だけを残す
      if (read.too_large > 0) log("session_handoff_too_large", { session_id, count: read.too_large });
    }
    return changed;
  };

  /** 始める途中のセッション 1 つに置く引継ぎ文書を受け取る。応答の本文はログに出さない */
  const doSessionHandoff = async (): Promise<Step> => {
    link.mark("session_handoff");
    let failed: SendFailure | null = null;
    await handoffReceiver.exchange(async (request) => {
      // 断られても、ここでは何もしない: 会話への知らせは要求の列が出し、もう送らないことは、下で文書が無いと返して伝える
      const answer = await link.request("session_handoffs/get", request, sessionHandoffGetResponse, [request.session_id], () => undefined);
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
    const { session_id, list } = request;
    // 断られても、ここでは何もしない: 会話への知らせは要求の列が出す。写しは、受けられたときと同じく、下で送り終えたものにする
    const { data, failed } = await exchange("session_handoffs", "session_handoffs/create", { session_id, handoffs: list.handoffs, ...(list.complete === false ? { complete: false } : {}) }, sessionHandoffsResponse, [session_id], () => undefined);
    if (isSettled(failed)) handoffSender.sent(request);
    if (data?.result === "reduced") {
      const { result, reason, next, detail, unregistered } = data;
      // 同じ中身かは、残さなかった文書だけで比べる。ほかの文書が変わっても、知らせ直さない
      const content = JSON.stringify(list.handoffs.filter(({ name }) => unregistered.includes(name)).map(({ repository, name, sha256 }) => [repository, name, sha256]));
      untold.set(session_id, { sessionId: session_id, target: session_id, content, answer: { result, reason, next, detail }, wording: UNREGISTERED_WORDING });
      await tellUntold();
    } else if (data !== null) untold.delete(session_id);
    return await finish(failed);
  };
  return {
    steps: { session_handoff: doSessionHandoff, session_handoffs: doSessionHandoffs },
    due: () => ({ sessionHandoffDue: handoffReceiver.due(), sessionHandoffsDue: handoffSender.next() !== null }),
    readSessions: readHandoffs,
  };
}

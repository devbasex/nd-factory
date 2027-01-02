import { consultationDiffsResponse } from "@nd-factory/contracts/machine-endpoint";
import { createDiffSender } from "../../consultation-diffs.ts";
import type { RunArea } from "../area.ts";
import type { RunContext } from "../context.ts";
import { isSettled, type Step } from "../link.ts";

/** 相談の、push していない差分の送り（consultation-diffs.ts） */
export function createArea({ link: { exchange, finish }, sessions: { jobs, manager: sessionContainers } }: RunContext): RunArea {
  const diffSender = createDiffSender();

  /** 動いている相談の、push していない差分を読む。相談でないセッションと、読めなかった相談は前の値のまま */
  const readDiffs = async (): Promise<boolean> => {
    const sessions = (await sessionContainers.state()).sessions ?? [];
    diffSender.keep(new Set(sessions.map((s) => s.session_id)));
    let changed = false;
    for (const { session_id } of sessions.filter((s) => s.state === "running")) {
      const read = await jobs.read_consultation_diff({ session_id });
      if (read !== null && diffSender.update(session_id, read.diff)) changed = true;
    }
    return changed;
  };

  /** 変わった相談の差分を、相談 1 つ分送る。閉じたと返った差分（もう無いセッション）も、送り終えたものにする */
  const doConsultationDiffs = async (): Promise<Step> => {
    const request = diffSender.next();
    if (request === null) return {};
    // 断られても、ここでは何もしない: 受けられたときと同じく、下で差分を片付けて送り直さない。会話への知らせは要求の列が出す
    const { failed } = await exchange("consultation_diffs", "consultation_diffs/create", request, consultationDiffsResponse, [request.session_id], () => undefined);
    if (isSettled(failed)) diffSender.sent(request);
    return await finish(failed);
  };
  return {
    steps: { consultation_diffs: doConsultationDiffs },
    due: () => ({ consultationDiffsDue: diffSender.next() !== null }),
    readSessions: readDiffs,
  };
}

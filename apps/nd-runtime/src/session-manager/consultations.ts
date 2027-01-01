import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { EXIT_CODES, handedUrls, SessionFailure, tail } from "../session-containers.ts";
import type { SessionOperations } from "./host.ts";
import type { Step } from "./queue.ts";
import type { InstructionImages } from "./instruction-handling.ts";

// 相談とミッションのセッションの、GitHub への受け渡し

/** 相談のセッション */
export function createConsultations({ operate }: SessionOperations, { ensureImage }: InstructionImages) {
  /** 相談のセッションの AI は自分で push する。前の API が残した push の指示には、しないことだけを知らせる */
  const refusePush = async (_i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("push");
    throw new SessionFailure("push_failed", "GitHub へは、このセッションの AI が直に push します。会話で頼んでください");
  };

  /**
   * 人が読んだ文を、既存のプロジェクトの Issue にする（work-repository.md の「既存のプロジェクトへ伝える」）。本人の GitHub のログインのある一時のコンテナで行い、
   * 相談の作業場所はマウントしない。文は標準入力で渡し、ログにも記録にも出さない。作り始めた後に止まったら、作ったものを返し、作り直さない
   */
  const hand = async (i: SessionInstruction, step: Step): Promise<SessionReport> => {
    step("hand");
    const { handover } = i;
    if (i.consultation === undefined || handover === undefined) throw new SessionFailure("hand_failed", "");
    await ensureImage();
    const result = await operate({ name: "one_off_run", task: { kind: "consult_issue", handover } }).catch(() => ({ code: 124, stdout: "", stderr: "" }));
    const urls = handedUrls(result.stdout);
    // 時間切れでは、作ったかを確かめられない
    const code = result.code === 0 ? null : (EXIT_CODES[result.code] ?? (result.code === 124 ? "hand_unknown" : "hand_failed"));
    return { session_id: i.session_id, generation: i.generation, kind: "handed", urls, problem: code === null ? null : { code, text: tail(result.stderr) } };
  };

  return { refusePush, hand };
}
export type Consultations = ReturnType<typeof createConsultations>;

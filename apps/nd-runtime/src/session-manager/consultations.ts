import type { SessionInstruction, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { ConsultationDiff } from "@nd-factory/contracts/rows/local";
import { CONSULT_BRANCH_LABEL, CONSULT_REPO_LABEL, diffOf, EXIT_CODES, handedUrls, LABEL, SESSION_LABEL, SessionFailure, sessionNames, tail } from "../session-containers.ts";
import type { ManagerDeps, SessionHost } from "./host.ts";
import type { Step } from "./queue.ts";
import type { SessionImages } from "./images.ts";

// 相談とミッションのセッションの、GitHub への受け渡しと差分

/** 相談のセッション */
export function createConsultations(deps: ManagerDeps, { run, operate, inspect }: SessionHost, { ensureImage, presentImage }: SessionImages) {
  const { machineId } = deps;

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

  /** 相談の作業場所を、ログインもネットワークも無い一時のコンテナで読み、差分を作る */
  const consultationDiff = async (sessionId: string): Promise<ConsultationDiff | null | undefined> => {
    const found = await inspect("container", sessionNames(sessionId, machineId).container, sessionId).catch(() => null);
    const own = (found?.["Config"] as { Labels?: Record<string, string> } | undefined)?.Labels ?? {};
    const repository = own[CONSULT_REPO_LABEL];
    const tag = repository === undefined ? null : await presentImage().catch(() => null);
    if (repository === undefined || tag === null) return undefined;
    const result = await operate({ name: "one_off_run", task: { kind: "consult_diff", session_id: sessionId, repository, branch: own[CONSULT_BRANCH_LABEL] || null } }).catch(() => null);
    return result?.code === 0 ? diffOf(result.stdout) : undefined;
  };

  const missions = async (): Promise<string[]> => {
    const format = `{{.Label "${SESSION_LABEL}"}} {{.Label "${CONSULT_BRANCH_LABEL}"}}`;
    const result = await run(["ps", "--filter", `label=${LABEL}.machine=${machineId}`, "--filter", `label=${LABEL}.role=session`, "--filter", `label=${CONSULT_REPO_LABEL}`, "--filter", "status=running", "--format", format]).catch(() => null);
    return (result?.code === 0 ? result.stdout.split("\n") : []).flatMap((line) => {
      const [sessionId = "", branch = ""] = line.trim().split(" ");
      return sessionId !== "" && branch === `mission/${sessionId}` ? [sessionId] : [];
    });
  };

  return { refusePush, hand, consultationDiff, missions };
}
export type Consultations = ReturnType<typeof createConsultations>;

import type { Handler } from "@nd-factory/core/dispatch";
import type { AnswerResume } from "../local/session-containers/message-resumes.ts";
import type { ConnectionApi } from "../local/wake.ts";
import type { ProjectModuleDeps } from "../projects/index.ts";
import type { AwaitDeps } from "./answerable.ts";
import { approvalsAnswerHandler } from "./answer.ts";
import { approvalsGetHandler, approvalsListHandler, waitingCountsGetHandler } from "./reads.ts";

// 承認のモジュール（#8）。待ちの数（F7）と、承認の依頼の読み出しと答え（F11・F12）のハンドラーを出す。
// 依頼を作るのは session.ts で、エンドポイント machine が呼ぶ

export type DecisionModuleDeps = Pick<ProjectModuleDeps, "github" | "visibleProjects" | "log"> & Pick<AwaitDeps, "flags"> & {
  // 答えた直後に PC を起こす、WebSocket の接続への通知の送り手。無ければ起こさない（次のハートビートが答えを知らせる）
  readonly connections?: ConnectionApi;
  // 人の回答で、止まっているセッションを再開する書き込みを組む口（local の createAnswerResume）
  readonly answerResume: AnswerResume;
};

export function createDecisionHandlers(deps: DecisionModuleDeps): Readonly<Record<string, Handler>> {
  return {
    "waiting_counts.get": waitingCountsGetHandler(deps),
    "approvals.list": approvalsListHandler(deps),
    "approvals.get": approvalsGetHandler(deps),
    "approvals.answer": approvalsAnswerHandler(deps.answerResume),
  };
}

export { approvalTargetOf } from "./reads.ts";
export { closeMachineApprovals, createApprovalMachineRoutes } from "./session.ts";

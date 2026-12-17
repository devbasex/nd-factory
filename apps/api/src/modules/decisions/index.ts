import type { Handler } from "@nd-factory/core/dispatch";
import type { ProjectModuleDeps } from "../projects/index.ts";
import { approvalsAnswerHandler } from "./answer.ts";
import { approvalsGetHandler, approvalsListHandler, waitingCountsGetHandler } from "./reads.ts";

// 承認のモジュール（#8）。待ちの数（F7）と、承認の依頼の読み出しと答え（F11・F12）のハンドラーを出す。
// 依頼を作るのは session.ts で、エンドポイント machine が呼ぶ

export type DecisionModuleDeps = Pick<ProjectModuleDeps, "github" | "visibleProjects">;

export function createDecisionHandlers(deps: DecisionModuleDeps): Readonly<Record<string, Handler>> {
  return {
    "waiting_counts.get": waitingCountsGetHandler(deps),
    "approvals.list": approvalsListHandler(deps),
    "approvals.get": approvalsGetHandler(deps),
    "approvals.answer": approvalsAnswerHandler(),
  };
}

export { approvalTargetOf } from "./reads.ts";
export { closeMachineApprovals, createApprovalMachineRoutes } from "./session.ts";

import type { Handler } from "@nd-factory/core/dispatch";
import type { ProjectModuleDeps } from "../projects/index.ts";
import { approvalsAnswerHandler } from "./answer.ts";
import { approvalsGetHandler, approvalsListHandler, stoppedIssuesListHandler } from "./reads.ts";

// 承認のモジュール（#8）。承認の依頼の読み出しと答え（F11・F12）と、止まった課題の一覧のハンドラーを出す。
// 依頼を作るのは create.ts で、エンドポイント machine がスプリントの部品を通して呼ぶ

export type DecisionModuleDeps = Pick<ProjectModuleDeps, "github" | "visibleProjects">;

export function createDecisionHandlers(deps: DecisionModuleDeps): Readonly<Record<string, Handler>> {
  return {
    "approvals.list": approvalsListHandler(deps),
    "approvals.get": approvalsGetHandler(deps),
    "approvals.answer": approvalsAnswerHandler(),
    "stopped_issues.list": stoppedIssuesListHandler(deps),
  };
}

export { approvalTargetOf } from "./reads.ts";

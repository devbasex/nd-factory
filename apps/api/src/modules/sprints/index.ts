import type { Handler } from "@nd-factory/core/dispatch";
import type { LocalDeps } from "../local/index.ts";
import type { ProjectModuleDeps } from "../projects/index.ts";
import { issueCandidatesListHandler } from "./candidates.ts";
import { lanesListHandler, progressEventsListHandler, sprintsGetHandler, sprintsListHandler, waitingCountsGetHandler } from "./reads.ts";
import { executionSettingsGetHandler, executionSettingsUpdateHandler } from "./settings.ts";
import { retiredHandler, sprintsCancelHandler } from "./writes.ts";

// スプリントのモジュール（#6）。F7〜F10 と続きから流す操作・実行の場所の操作のハンドラーと、
// エンドポイント machine と定期ジョブが呼ぶレーンの部品を出す

// connections があれば、始めた直後にマシンを起こす
export type SprintModuleDeps = Pick<ProjectModuleDeps, "github" | "visibleProjects"> & LocalDeps;

export function createSprintHandlers(deps: SprintModuleDeps): Readonly<Record<string, Handler>> {
  return {
    "waiting_counts.get": waitingCountsGetHandler(deps),
    "issue_candidates.list": issueCandidatesListHandler(deps),
    // 始めると続けるはやめた（#632 の段 2）。読む・取り消す・承認に答えるは、廃止の最後の段まで残す
    "sprints.create": retiredHandler,
    "sprints.list": sprintsListHandler(deps),
    "sprints.get": sprintsGetHandler(deps),
    "sprints.cancel": sprintsCancelHandler(deps),
    "lanes.list": lanesListHandler(deps),
    "lanes.resume": retiredHandler,
    "progress_events.list": progressEventsListHandler(deps),
    "execution_settings.get": executionSettingsGetHandler(deps),
    "execution_settings.update": executionSettingsUpdateHandler(deps),
  };
}

export { failMachineLanes, laneMachineRoutes } from "./machine.ts";
export { stopTransferSprints } from "./transfer.ts";
export { sprintTargetOf } from "./reads.ts";

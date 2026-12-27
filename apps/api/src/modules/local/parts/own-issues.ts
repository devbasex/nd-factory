import type { LocalDeps } from "../deps.ts";
import { ownIssuesAsks, ownIssuesHandlers, ownIssuesResults, queueAddResults } from "../own-issues.ts";

type MachineRoutes = {
  // 計画に無い自分の Issue / チケット（own-issues.ts。#2275）。渡すのは読むだけ。結果の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly ownIssuesAsks: typeof ownIssuesAsks;
  readonly ownIssuesResults: typeof ownIssuesResults;
  readonly queueAddResults: typeof queueAddResults;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  ownIssuesAsks,
  ownIssuesResults,
  queueAddResults,
});

export const handlers = (deps: LocalDeps) => ownIssuesHandlers(deps);

export const TARGETLESS_OPERATIONS = ["session_own_issues.get", "session_queue_issues.add"] as const;

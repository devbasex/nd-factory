import type { LocalDeps } from "../deps.ts";
import { subPatrolsGetHandler, subPatrolsUpdateHandler } from "../sub-patrols.ts";

export const handlers = (deps: LocalDeps) => ({
  "sub_patrols.get": subPatrolsGetHandler(deps),
  "sub_patrols.update": subPatrolsUpdateHandler(deps),
});

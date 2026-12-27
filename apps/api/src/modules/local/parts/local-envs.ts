import type { LocalDeps } from "../deps.ts";
import { localEnvHandlers } from "../local-envs.ts";

export const handlers = (deps: LocalDeps) => localEnvHandlers(deps);

export const TARGETLESS_OPERATIONS = ["local_envs.list", "local_envs.open", "local_envs.start", "local_envs.stop", "local_envs.remove"] as const;

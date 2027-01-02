import type { LocalDeps } from "../deps.ts";
import { localEnvHandlers, localEnvsHeartbeat, localEnvStartsDropped, localEnvsWanted } from "../local-envs.ts";

type MachineRoutes = {
  // ローカル検証環境（local-envs.ts）。状態と結果の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く。頼みは読むだけ
  readonly localEnvsHeartbeat: typeof localEnvsHeartbeat;
  readonly localEnvStartsDropped: typeof localEnvStartsDropped;
  readonly localEnvsWanted: typeof localEnvsWanted;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({ localEnvsHeartbeat, localEnvStartsDropped, localEnvsWanted });

export const handlers = (deps: LocalDeps) => localEnvHandlers(deps);

export const TARGETLESS_OPERATIONS = ["local_envs.list", "local_envs.open", "local_envs.start", "local_envs.stop", "local_envs.serve", "local_envs.remove"] as const;

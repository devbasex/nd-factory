import { contextExtensionAnswers, contextExtensionHandlers, contextExtensionsHeartbeat } from "../context-extensions.ts";
import type { LocalDeps } from "../deps.ts";

type MachineRoutes = {
  // 会話の量の上限の延長（context-extensions.ts）。待ちと結果の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く。答えは読むだけ
  readonly contextExtensionsHeartbeat: typeof contextExtensionsHeartbeat;
  readonly contextExtensionAnswers: typeof contextExtensionAnswers;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  contextExtensionsHeartbeat,
  contextExtensionAnswers,
});

export const handlers = (deps: LocalDeps) => contextExtensionHandlers(deps);

export const TARGETLESS_OPERATIONS = ["session_context_extensions.answer"] as const;

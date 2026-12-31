import type { LocalDeps } from "../deps.ts";
import { refusalsHeartbeat } from "../session-refusals.ts";

type MachineRoutes = {
  // 会話へ知らせた断り（session-refusals.ts）。要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly refusalsHeartbeat: typeof refusalsHeartbeat;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({ refusalsHeartbeat });

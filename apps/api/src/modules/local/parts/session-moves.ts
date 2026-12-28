import type { LocalDeps } from "../deps.ts";
import { claimSession } from "../session-moves.ts";

type MachineRoutes = {
  // 起こす直前の確かめ（session-moves.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly claimSession: typeof claimSession;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  claimSession,
});

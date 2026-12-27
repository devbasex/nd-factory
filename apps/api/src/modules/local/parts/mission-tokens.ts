import type { LocalDeps } from "../deps.ts";
import { issueMissionToken } from "../mission-tokens.ts";

type MachineRoutes = {
  // ミッションの証明の発行（mission-tokens.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly issueMissionToken: typeof issueMissionToken;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  issueMissionToken,
});

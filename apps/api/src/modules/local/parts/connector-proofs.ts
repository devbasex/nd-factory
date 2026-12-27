import { issueConnectorProof } from "../connector-proofs.ts";
import type { LocalDeps } from "../deps.ts";

type MachineRoutes = {
  // コネクタの証明の発行（connector-proofs.ts）。書き方はミッションの証明と同じ
  readonly issueConnectorProof: typeof issueConnectorProof;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  issueConnectorProof,
});

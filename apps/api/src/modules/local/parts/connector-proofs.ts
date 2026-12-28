import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import { issueConnectorProof, type IssuedConnectorProof } from "../connector-proofs.ts";
import type { LocalDeps } from "../deps.ts";

type MachineRoutes = {
  // コネクタの証明の発行（connector-proofs.ts）。書き方はミッションの証明と同じ
  readonly issueConnectorProof: (db: Db, machine: MachineRow, request: Parameters<typeof issueConnectorProof>[2], nowMs: number) => Promise<IssuedConnectorProof>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  issueConnectorProof: (db, machine, request, nowMs) => issueConnectorProof(db, machine, request, nowMs, deps.connectorRelayUrl),
});

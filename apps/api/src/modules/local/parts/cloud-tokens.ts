import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import { issueCloudTokens, type IssuedCloudTokens } from "../cloud-tokens.ts";
import type { LocalDeps } from "../deps.ts";

type MachineRoutes = {
  // セッションに渡すクラウドの証明（cloud-tokens.ts）。書き込みは無い
  readonly issueCloudTokens: (db: Db, machine: MachineRow, request: Parameters<typeof issueCloudTokens>[2], nowMs: number) => Promise<IssuedCloudTokens>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  issueCloudTokens: (db, machine, request, nowMs) => issueCloudTokens(db, machine, request, nowMs, deps.cloudSigner),
});

import type { SecretTransferPlanOutcome, SecretTransferPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { LocalDeps } from "../deps.ts";
import { hasSecretScans, type PlanWriting, secretScanHandlers, secretScansList, secretScansUpdate, secretTransferPlansCreate } from "../secret-scans.ts";

type MachineRoutes = {
  // PC の認証情報の候補を探す依頼（secret-scans.ts）。候補の受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly hasSecretScans: typeof hasSecretScans;
  readonly secretScansList: typeof secretScansList;
  readonly secretScansUpdate: typeof secretScansUpdate;
  // 相談しながら送る転送と、その案（secret-scans.ts）。要求の照合と記録が確定した後に呼び、行と会話への文を自分で書く
  readonly secretTransferPlansCreate: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SecretTransferPlanRequest, nowMs: number, writing: PlanWriting) => Promise<SecretTransferPlanOutcome>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  hasSecretScans,
  secretScansList,
  secretScansUpdate,
  secretTransferPlansCreate: (...args) => secretTransferPlansCreate(deps, ...args),
});

export const handlers = (deps: LocalDeps) => secretScanHandlers(deps);

export const TARGETLESS_OPERATIONS = ["secret_scans.list", "secret_scans.create"] as const;

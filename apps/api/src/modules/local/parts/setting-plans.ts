import type { SettingPlanOutcome, SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { LocalDeps } from "../deps.ts";
import { settingPlanImportHandler } from "../setting-plans-import.ts";
import { settingChangeHandlers, settingRequestsCreate } from "../setting-changes.ts";
import { type PlanAudit, type ReadableSettings, settingPlanHandlers } from "../setting-plans.ts";

type MachineRoutes = {
  // 設定の案（setting-plans.ts）。要求の照合と記録が確定した後に呼び、行を自分で書く
  readonly settingPlansCreate: (db: Db, clock: Clock, machine: Pick<MachineRow, "machine_id" | "user_id">, request: SettingPlanRequest, audit: PlanAudit, readable: ReadableSettings) => Promise<SettingPlanOutcome>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  settingPlansCreate: (...args) => settingRequestsCreate(deps, ...args),
});

export const handlers = (deps: LocalDeps) => ({
  ...settingPlanHandlers(deps),
  "setting_plans.import": settingPlanImportHandler(deps),
  ...settingChangeHandlers(deps),
});

export const TARGETLESS_OPERATIONS = ["setting_plans.list", "setting_plans.apply", "setting_plans.import", "setting_changes.list", "setting_changes.revert"] as const;

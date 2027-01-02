import type { Db } from "@nd-factory/core/db";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { CloudSetupReport } from "@nd-factory/contracts/machine-endpoint";
import { cloudSetupReport, cloudSetupsList, hasCloudSetups } from "../cloud-setup-reports.ts";
import { cloudSetupHandlers } from "../cloud-setups.ts";
import type { LocalDeps } from "../deps.ts";

type MachineRoutes = {
  // クラウドの自動設定（cloud-setup-reports.ts）。知らせは書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly hasCloudSetups: typeof hasCloudSetups;
  readonly cloudSetupsList: (db: Db, machine: MachineRow, nowMs: number) => ReturnType<typeof cloudSetupsList>;
  readonly cloudSetupReport: (db: Db, machine: MachineRow, report: CloudSetupReport, nowMs: number) => ReturnType<typeof cloudSetupReport>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  hasCloudSetups,
  cloudSetupsList: (...args) => cloudSetupsList(deps, ...args),
  cloudSetupReport: (...args) => cloudSetupReport(deps, ...args),
});

export const handlers = (deps: LocalDeps) => cloudSetupHandlers(deps);

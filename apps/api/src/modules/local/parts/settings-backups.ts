import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { LocalDeps } from "../deps.ts";
import { settingsBackupGet, type SettingsBackupGiven, settingsBackupUpdate, settingsBackupWanted } from "../settings-backups.ts";

type MachineRoutes = {
  // 設定の控え（settings-backups.ts）。要求の照合と記録が確定した後に呼び、状態の行を自分で書く
  readonly settingsBackupWanted: typeof settingsBackupWanted;
  readonly settingsBackupGet: (db: Db, machine: MachineRow, nowMs: number) => Promise<SettingsBackupGiven>;
  readonly settingsBackupUpdate: typeof settingsBackupUpdate;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  settingsBackupWanted,
  settingsBackupGet: (db, machine, nowMs) => settingsBackupGet(deps.github, db, machine, nowMs),
  settingsBackupUpdate,
});

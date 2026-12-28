import type { LocalDeps } from "../deps.ts";
import { hasNdfSettingChanges, ndfFlagsForMachine, ndfSettingChangeHandlers, ndfSettingResultsCreate, ndfSettingsForMachine } from "../ndf-setting-changes.ts";

type MachineRoutes = {
  // ndf設定の変更（ndf-setting-changes.ts）。下の 2 つは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly hasNdfSettingChanges: typeof hasNdfSettingChanges;
  readonly ndfSettingsForMachine: typeof ndfSettingsForMachine;
  // SaaS 管理ページで決めた NDF のフラグ。読むだけ
  readonly ndfFlagsForMachine: typeof ndfFlagsForMachine;
  readonly ndfSettingResultsCreate: typeof ndfSettingResultsCreate;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  hasNdfSettingChanges,
  ndfSettingsForMachine,
  ndfFlagsForMachine,
  ndfSettingResultsCreate,
});

export const handlers = (deps: LocalDeps) => ndfSettingChangeHandlers(deps);

export const TARGETLESS_OPERATIONS = ["ndf_setting_changes.get", "ndf_setting_changes.create", "ndf_setting_changes.withdraw"] as const;

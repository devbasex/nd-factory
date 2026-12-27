import type { LocalDeps } from "../deps.ts";
import { ndfSettingReportsCreate, ndfSettingsListHandler, ndfSettingsViewed } from "../ndf-settings.ts";

type MachineRoutes = {
  // ndf設定（ndf-settings.ts）。読み取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly ndfSettingsViewed: typeof ndfSettingsViewed;
  readonly ndfSettingReportsCreate: typeof ndfSettingReportsCreate;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  ndfSettingsViewed,
  ndfSettingReportsCreate,
});

export const handlers = (deps: LocalDeps) => ({
  "ndf_settings.list": ndfSettingsListHandler(deps),
});

export const TARGETLESS_OPERATIONS = ["ndf_settings.list"] as const;

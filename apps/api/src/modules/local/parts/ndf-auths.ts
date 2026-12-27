import type { LocalDeps } from "../deps.ts";
import { authLoginsList, authReportsCreate, hasAuthLogins, ndfAuthHandlers } from "../ndf-auths.ts";

type MachineRoutes = {
  // NDF の認証のログイン（ndf-auths.ts）。知らせは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く
  readonly hasAuthLogins: typeof hasAuthLogins;
  readonly authLoginsList: typeof authLoginsList;
  readonly authReportsCreate: typeof authReportsCreate;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  hasAuthLogins,
  authLoginsList,
  authReportsCreate,
});

export const handlers = (deps: LocalDeps) => ndfAuthHandlers(deps);

export const TARGETLESS_OPERATIONS = ["ndf_auths.get", "ndf_auths.delete", "ndf_auths.update", "ndf_auth_logins.create", "ndf_auth_logins.code", "ndf_auth_logins.cancel"] as const;

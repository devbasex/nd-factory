import type { LocalDeps } from "../deps.ts";
import { buildDevContainersWrite, devContainerDocumentPlaces, devContainersListHandler, devContainersUpdateHandler } from "../dev-containers.ts";

type MachineRoutes = {
  readonly buildDevContainersWrite: typeof buildDevContainersWrite;
  readonly devContainerDocumentPlaces: typeof devContainerDocumentPlaces;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  buildDevContainersWrite,
  devContainerDocumentPlaces,
});

export const handlers = (deps: LocalDeps) => ({
  "dev_containers.list": devContainersListHandler(deps),
  "dev_containers.update": devContainersUpdateHandler,
});

export const TARGETLESS_OPERATIONS = ["dev_containers.list", "dev_containers.update"] as const;

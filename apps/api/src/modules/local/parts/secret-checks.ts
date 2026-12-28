import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { LocalDeps } from "../deps.ts";
import { hasSecretChecks, secretCheckHandlers, secretChecksList, secretCheckUpdate } from "../secret-checks.ts";

type MachineRoutes = {
  // シークレットの接続の確認（secret-checks.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly hasSecretChecks: (db: Db, machine: MachineRow, nowMs: number) => Promise<boolean>;
  readonly secretChecksList: (db: Db, machine: MachineRow, clock: Clock) => ReturnType<typeof secretChecksList>;
  readonly secretCheckUpdate: typeof secretCheckUpdate;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  hasSecretChecks: (...args) => hasSecretChecks(deps, ...args),
  secretChecksList: (...args) => secretChecksList(deps, ...args),
  secretCheckUpdate,
});

export const handlers = (deps: LocalDeps) => secretCheckHandlers(deps);

export const TARGETLESS_OPERATIONS = ["secret_checks.list", "secret_checks.create"] as const;

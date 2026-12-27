import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Db } from "@nd-factory/core/db";
import type { LocalDeps } from "../deps.ts";
import { type DeliveredSecrets, deliverSecrets } from "../session-secrets.ts";

type MachineRoutes = {
  // セッションに渡すシークレット（session-secrets.ts）。渡した記録の書き込みを返すだけで、自分では書かない
  readonly deliverSecrets: (db: Db, machine: MachineRow, request: Parameters<typeof deliverSecrets>[2], nowMs: number) => Promise<DeliveredSecrets>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  deliverSecrets: (db, machine, request, nowMs) => deliverSecrets(db, machine, request, nowMs, deps.decrypt),
});

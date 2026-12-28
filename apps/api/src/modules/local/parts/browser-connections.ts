import type { BrowserConnectionInstruction, BrowserConnectionsCreateRequest, BrowserConnectionStatus } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { browserConnectionHandlers, type BrowserConnectionRequested, browserConnectionsCreate, browserConnectionStatus, browserInstructions, settleBrowserConnections } from "../browser-connections.ts";
import type { LocalDeps } from "../deps.ts";

type MachineRoutes = {
  // 手元の Chrome への接続（browser-connections.ts）。頼みは書き込みを返し、要求の照合と 1 回のトランザクションで書く。browserConnectionStatus は読むだけで、後の 2 つは行ごとに自分で書く
  readonly browserConnectionsCreate: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: BrowserConnectionsCreateRequest, clock: Clock) => Promise<BrowserConnectionRequested>;
  readonly browserConnectionStatus: (db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, sessionId: string, nowMs: number, readsFinished: boolean) => Promise<BrowserConnectionStatus | null>;
  readonly settleBrowserConnections: (db: Db, machineId: string, nowMs: number) => Promise<boolean>;
  readonly browserInstructions: (db: Db, machineId: string, nowMs: number) => Promise<BrowserConnectionInstruction[]>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  browserConnectionsCreate: (...args) => browserConnectionsCreate(deps, ...args),
  browserConnectionStatus: (...args) => browserConnectionStatus(deps, ...args),
  settleBrowserConnections: (...args) => settleBrowserConnections(deps.editors, ...args),
  browserInstructions: (db, machineId, nowMs) => browserInstructions(deps.editors, db, machineId, nowMs, deps.log),
});

export const handlers = (deps: LocalDeps) => browserConnectionHandlers(deps);

export const TARGETLESS_OPERATIONS = ["browser_connections.list", "browser_connections.get_session", "browser_connections.open", "browser_connections.choose", "browser_connections.extend", "browser_connections.close"] as const;

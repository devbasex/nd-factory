import type { MachineStatusInstruction } from "@nd-factory/contracts/machine-endpoint";
import type { Db } from "@nd-factory/core/db";
import type { LocalDeps } from "../deps.ts";
import { hasPendingMachineStatuses, machineStatusHandlers, machineStatusInstructions } from "../machine-status.ts";

type MachineRoutes = {
  // 「ステータス」パネルの中継（machine-status.ts）。nd ランタイム用のチケットを作って 1 回だけ渡す。行ごとに自分で書く
  readonly machineStatusInstructions: (db: Db, machineId: string, nowMs: number) => Promise<MachineStatusInstruction[]>;
  readonly hasPendingMachineStatuses: typeof hasPendingMachineStatuses;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  machineStatusInstructions: (db, machineId, nowMs) => machineStatusInstructions(deps.editors, db, machineId, nowMs, deps.log),
  hasPendingMachineStatuses,
});

export const handlers = (deps: LocalDeps) => machineStatusHandlers(deps);

export const TARGETLESS_OPERATIONS = ["machine_status.open", "machine_status.close"] as const;

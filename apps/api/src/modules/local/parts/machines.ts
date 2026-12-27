import type { LocalDeps } from "../deps.ts";
import { machineConcurrencyUpdateHandler } from "../machine-concurrency.ts";
import { machineSessionCarryUpdateHandler } from "../machine-session-carry.ts";
import { machineTeamsUpdateHandler } from "../machine-teams.ts";

export const handlers = (deps: LocalDeps) => ({
  "machine_teams.update": machineTeamsUpdateHandler(deps),
  "machine_concurrency.update": machineConcurrencyUpdateHandler,
  "machine_session_carry.update": machineSessionCarryUpdateHandler(deps),
});

export const TARGETLESS_OPERATIONS = ["machine_teams.update", "machine_concurrency.update", "machine_session_carry.update"] as const;

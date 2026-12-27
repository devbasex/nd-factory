import type { LocalDeps } from "../deps.ts";
import { settleTerminals, terminalInstructions } from "../terminal-rows.ts";
import { sessionTerminalsHandlers } from "../terminals.ts";

type MachineRoutes = {
  // ターミナルパネルのターミナル（terminal-rows.ts）。指示を渡すことと、終わった行の片付け。行ごとに自分で書く
  readonly terminalInstructions: typeof terminalInstructions;
  readonly settleTerminals: typeof settleTerminals;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  terminalInstructions,
  settleTerminals,
});

export const handlers = (deps: LocalDeps) => sessionTerminalsHandlers(deps);

export const TARGETLESS_OPERATIONS = ["session_terminals.open", "session_terminals.close"] as const;

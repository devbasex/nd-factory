import type { LocalDeps, WithoutDeps } from "../deps.ts";
import { completeCarry, createCarry, getCarry, settleCarry } from "../session-carries.ts";

type MachineRoutes = {
  // 再開用のコピーの受け渡し（session-carries.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly createCarry: WithoutDeps<typeof createCarry>;
  readonly completeCarry: WithoutDeps<typeof completeCarry>;
  readonly getCarry: WithoutDeps<typeof getCarry>;
  readonly settleCarry: WithoutDeps<typeof settleCarry>;
};

export const machineRoutes = (deps: LocalDeps): MachineRoutes => ({
  createCarry: (...args) => createCarry(deps, ...args),
  completeCarry: (...args) => completeCarry(deps, ...args),
  getCarry: (...args) => getCarry(deps, ...args),
  settleCarry: (...args) => settleCarry(deps, ...args),
});

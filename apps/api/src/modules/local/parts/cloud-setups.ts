import { cloudSetupHandlers } from "../cloud-setups.ts";
import type { LocalDeps } from "../deps.ts";

export const handlers = (deps: LocalDeps) => cloudSetupHandlers(deps);

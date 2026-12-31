import type { LocalDeps } from "../deps.ts";
import { developmentConfirmationHandlers } from "../development-confirmations.ts";

export const handlers = (deps: LocalDeps) => developmentConfirmationHandlers(deps);

export const TARGETLESS_OPERATIONS = ["development_confirmations.list"] as const;

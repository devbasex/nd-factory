import { consultationDiffsCreate, consultationDiffsListHandler } from "../consultation-diffs.ts";
import type { LocalDeps } from "../deps.ts";

type MachineRoutes = {
  // 相談の push していない差分（consultation-diffs.ts）。要求の照合と記録が確定した後に呼び、自分で書く
  readonly consultationDiffsCreate: typeof consultationDiffsCreate;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  consultationDiffsCreate,
});

export const handlers = (_deps: LocalDeps) => ({
  "consultation_diffs.list": consultationDiffsListHandler,
});

export const TARGETLESS_OPERATIONS = ["consultation_diffs.list"] as const;

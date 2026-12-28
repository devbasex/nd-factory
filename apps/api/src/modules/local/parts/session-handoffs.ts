import type { LocalDeps } from "../deps.ts";
import { handoffsConsistent, sessionHandoffGet, sessionHandoffsCreate, sessionHandoffsListHandler } from "../session-handoffs.ts";

type MachineRoutes = {
  // 引継ぎ文書の写し（session-handoffs.ts）。受け取りは、要求の照合と記録が確定した後に呼び、行ごとに自分で書く。渡すのは読むだけ
  readonly handoffsConsistent: typeof handoffsConsistent;
  readonly sessionHandoffsCreate: typeof sessionHandoffsCreate;
  readonly sessionHandoffGet: typeof sessionHandoffGet;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  handoffsConsistent,
  sessionHandoffsCreate,
  sessionHandoffGet,
});

export const handlers = (_deps: LocalDeps) => ({
  "session_handoffs.list": sessionHandoffsListHandler,
});

export const TARGETLESS_OPERATIONS = ["session_handoffs.list"] as const;

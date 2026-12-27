import type { SessionMessageRequest } from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import type { LocalDeps } from "../deps.ts";
import { sessionMessageCreate, type SessionMessageOutcome, sessionMessagesDismissHandler, sessionMessagesListHandler } from "../session-messages.ts";

type MachineRoutes = {
  // 別のセッションへの文（session-messages.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly sessionMessageCreate: (db: Db, machine: MachineRow, request: SessionMessageRequest, clock: Clock) => Promise<SessionMessageOutcome>;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  sessionMessageCreate,
});

export const handlers = (_deps: LocalDeps) => ({
  "session_messages.list": sessionMessagesListHandler,
  "session_messages.dismiss": sessionMessagesDismissHandler,
});

export const TARGETLESS_OPERATIONS = ["session_messages.list", "session_messages.dismiss"] as const;

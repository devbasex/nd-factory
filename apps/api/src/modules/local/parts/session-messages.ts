import type { LocalDeps } from "../deps.ts";
import { expireSessionMessages, sessionMessageCreate, sessionMessageFailedWrites, sessionMessagesDismissHandler, sessionMessagesListHandler, sessionMessageStatusOf } from "../session-messages.ts";

type MachineRoutes = {
  // 別のセッションへの文（session-messages.ts）。書き込みを返し、要求の照合と 1 回のトランザクションで書く
  readonly sessionMessageCreate: typeof sessionMessageCreate;
  // 渡らなかったことの知らせ。文の結果の書き込みと 1 回のトランザクションで書く
  readonly sessionMessageFailedWrites: typeof sessionMessageFailedWrites;
  // 渡す期限を過ぎた文の知らせ。ハートビートの記録を確定した後に、自分で書く
  readonly expireSessionMessages: typeof expireSessionMessages;
  readonly sessionMessageStatusOf: typeof sessionMessageStatusOf;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  sessionMessageCreate,
  sessionMessageFailedWrites,
  expireSessionMessages,
  sessionMessageStatusOf,
});

export const handlers = (_deps: LocalDeps) => ({
  "session_messages.list": sessionMessagesListHandler,
  "session_messages.dismiss": sessionMessagesDismissHandler,
});

export const TARGETLESS_OPERATIONS = ["session_messages.list", "session_messages.dismiss"] as const;

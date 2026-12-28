import type { LocalDeps } from "../deps.ts";
import { runTalkChunkCreate, runTalkMessagesListHandler, runTalkViewed } from "../run-talks.ts";

type MachineRoutes = {
  // 進捗のパネルで開いている実行の会話（run-talks.ts）。開いた会話は読むだけで、会話ログのチャンクは、マシンの行の照合の書き込みと 1 回で書く
  readonly runTalkViewed: typeof runTalkViewed;
  readonly runTalkChunkCreate: typeof runTalkChunkCreate;
};

export const machineRoutes = (_deps: LocalDeps): MachineRoutes => ({
  runTalkViewed,
  runTalkChunkCreate,
});

export const handlers = (deps: LocalDeps) => ({
  "run_talk_messages.list": runTalkMessagesListHandler(deps.log),
});

export const TARGETLESS_OPERATIONS = ["run_talk_messages.list"] as const;

import type { QueueRunTarget, SessionQueue } from "@nd-factory/contracts/rows/local";
import type { SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { CommandRunner } from "../../src/command.ts";
import { createSessionJobs } from "../../src/session-jobs.ts";
import { type IssueFacts, readSessionQueue } from "../../src/session-queues.ts";
import type { Mask } from "../../src/session-secrets.ts";
import { maskedRunner, sessionRunner } from "../../src/session-shell.ts";
import { createStatusReads } from "../../src/session-status.ts";
import { noOperate } from "./runtime-container.ts";

type RunnerOf = (sessionId: string, command: string) => CommandRunner;

/** 本体の中の、セッションの仕事の実装。コンテナの中のコマンドは runnerOf が答える */
export const localJobs = (runnerOf: RunnerOf, mask: Mask = (text) => text): SessionJobs => {
  const statuses = createStatusReads();
  return createSessionJobs({ runnerOf, maskedRunnerOf: (sessionId, command) => maskedRunner(runnerOf(sessionId, command), async () => mask), sharedRunnerOf: (sessionId, command, shared) => statuses.share(sessionId, shared, runnerOf(sessionId, command), async () => mask), operate: noOperate, readRelayFile: async () => null });
};

/** 本体の中の実装と同じ打ち方で、コンテナのキューを読む */
export async function readQueueIn(docker: CommandRunner, container: string, nowMs: number, facts: IssueFacts, mask: Mask, onUnread: (reason: string) => void, signal?: AbortSignal, viewed: QueueRunTarget | null = null): Promise<SessionQueue | null> {
  const maskOf = async (): Promise<Mask> => mask;
  const raw = (command: string): CommandRunner => sessionRunner(docker, [container], command, maskOf);
  return await readSessionQueue({ raw, masked: (command) => maskedRunner(raw(command), maskOf) }, nowMs, facts, onUnread, signal, viewed);
}

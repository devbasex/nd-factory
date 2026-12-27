import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { runDockerOperation } from "../../src/docker-operations.ts";
import type { SessionOperationParts } from "../../src/docker-operations/area.ts";
import { createExecStreams } from "../../src/docker-operations/streams.ts";
import type { SessionManager, SessionManagerDeps } from "../../src/session-containers.ts";
import { readSessionFiles } from "../../src/session-image.ts";
import { createSessionManager } from "../../src/session-manager.ts";
import { noOperationTargets } from "./runtime-container.ts";

/** セッションの管理を、run.ts と同じく、Docker の決めた操作を本体の中で直に行う手段につないで組み立てる。`onOperation` は、行った操作と結果を受ける */
export function createOperatingManager(deps: SessionManagerDeps, onOperation: (operation: DockerOperation, result: unknown) => void = () => undefined): SessionManager {
  const signal = deps.signal ?? new AbortController().signal;
  const sessionParts: SessionOperationParts = {
    containersAllowed: () => deps.containersAllowed?.() !== false,
    dir: deps.dir,
    bundlePath: deps.bundlePath,
    files: async () => deps.files ?? (await readSessionFiles()),
    published: deps.published ?? null,
    values: () => manager.values,
  };
  const operations = { ...noOperationTargets, docker: deps.docker, machineId: deps.machineId, maskOf: async (sessionId: string) => await manager.maskOf(sessionId), streams: createExecStreams(() => Promise.reject(new Error("使わない")), signal), signal, sessionParts };
  const manager: SessionManager = createSessionManager({
    operate: async (operation, watch) => {
      const result = await runDockerOperation({ ...operations, ...watch }, operation);
      onOperation(operation, result);
      return result;
    },
    ...deps,
  });
  return manager;
}

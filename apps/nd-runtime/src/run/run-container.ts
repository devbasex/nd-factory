import type { CollectorContext } from "../collect.ts";
import { type CommandRunner, createStreamRunner } from "../command.ts";
import { createIsolatedDockerExec } from "../docker-config.ts";
import { RUNNING_NODE } from "../node-switch.ts";
import { isMachineStopped } from "../pc-stops.ts";
import { createRuntimeContainer, type RuntimeContainer } from "../runtime-container.ts";
import { PUBLISHED_SESSION_IMAGE, readSessionFiles } from "../session-image.ts";
import { guardStream } from "../storage-recovery.ts";
import { openTerminalShell } from "../terminal-shell.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { DevWatch } from "./dev-watch.ts";
import type { Sessions } from "./sessions.ts";

/** sessions・dev・areas は後から作るので、関数で受けて、呼ばれたときに引く */
type RunContainerDeps = {
  readonly docker: CommandRunner;
  readonly collector: CollectorContext;
  readonly containersAllowed: () => boolean;
  readonly sessions: () => Sessions;
  readonly dev: () => DevWatch;
  readonly areas: () => readonly RunArea[];
};

/** 会話の収集を受け持つ nd ランタイムのコンテナ（runtime-container.ts）。動かない間は、収集コンテナへ `docker exec` を打つ */
export async function createRunContainer({ deps, dir, io, log, machineId, now }: RunBase, { docker, collector, containersAllowed, sessions, dev, areas }: RunContainerDeps): Promise<RuntimeContainer> {
  return await createRuntimeContainer({
    dir,
    machineId,
    version: deps.version,
    image: (deps.node ?? RUNNING_NODE).dist?.image,
    docker,
    exec: deps.editorExec ?? createIsolatedDockerExec(dir, io.env, io.home),
    maskOf: async (sessionId) => await sessions().manager.maskOf(sessionId),
    stream: guardStream(deps.dockerStream ?? createStreamRunner("docker"), containersAllowed),
    loginContainers: {
      authArgs: async (...args) => await sessions().manager.authArgs(...args),
      authHoldArgs: async (...args) => await sessions().manager.authHoldArgs(...args),
      authExecArgs: (...args) => sessions().manager.authExecArgs(...args),
      authHolds: async () => await sessions().manager.authHolds(),
    },
    devContainers: { scan: async () => await dev().scan(), run: async (id, command) => await dev().run(id, command) },
    sessionParts: { containersAllowed, dir, bundlePath: collector.bundlePath, collectorName: collector.name, files: readSessionFiles, published: PUBLISHED_SESSION_IMAGE, values: () => sessions().manager.values, instructionParts: () => sessions().manager.instructionParts },
    openShell: openTerminalShell,
    inUse: () => areas().some((area) => area.usesPart?.() === true),
    startable: async () => containersAllowed() && !(await isMachineStopped(dir)),
    removeCollector: async () => await sessions().manager.removeCollector(),
    restoreCollector: async () => await sessions().manager.restoreCollector(),
    now,
    log,
  });
}

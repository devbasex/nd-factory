import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import type { CommandResult, CommandRunner } from "../../src/command.ts";
import { runDockerOperation } from "../../src/docker-operations.ts";
import { createExecStreams } from "../../src/docker-operations/streams.ts";
import { RpcRefusal } from "../../src/rpc-peer.ts";
import { PUBLISHED_SESSION_IMAGE, readSessionFiles } from "../../src/session-image.ts";
import type { SessionManager, SessionManagerDeps } from "../../src/session-containers.ts";
import { createSessionJobs } from "../../src/session-jobs.ts";
import { createStatusReads } from "../../src/session-status.ts";
import { createSessionManager } from "../../src/session-manager.ts";
import { noOperationTargets } from "./runtime-container.ts";

type Given = Omit<SessionManagerDeps, "operate" | "jobs"> & { /** 決めた操作を頼む仕事。省くと、本体の中の実装で行う */ readonly jobs?: SessionManagerDeps["jobs"]; /** 反映のパイプラインが置いたセッションのイメージ */ readonly published?: string | null; /** 決めた操作が打つ `docker`。省くと、手順が直に打つものと同じ */ readonly operationDocker?: CommandRunner; /** 本体が断る決めた操作。省くと断らない */ readonly refuses?: (operation: DockerOperation) => boolean };

/** セッションの管理を、本物の決めた操作（docker-operations.ts）を同じ `docker` で直に行う形で組み立てる。nd ランタイムのつなぎ方（run.ts）と同じにする。`onOperation` は、行った操作と結果を受ける */
export function createOperatingManager({ published = PUBLISHED_SESSION_IMAGE, operationDocker, refuses = () => false, ...given }: Given, onOperation: (operation: DockerOperation, result: unknown) => void = () => undefined): SessionManager {
  const never = new AbortController().signal;
  const operate: SessionManagerDeps["operate"] = async (operation, watch) => {
    if (refuses(operation)) throw new RpcRefusal(-32602, "断る");
    const result = await runDockerOperation(
      {
        ...noOperationTargets,
        docker: operationDocker ?? given.docker,
        machineId: given.machineId,
        maskOf: async (sessionId) => await manager.maskOf(sessionId),
        statuses: createStatusReads(),
        streams: createExecStreams(() => Promise.reject(new Error("使わない")), never),
        sessionParts: { containersAllowed: given.containersAllowed ?? (() => true), dir: given.dir, bundlePath: given.bundlePath, collectorName: given.collectorName, files: async () => given.files ?? (await readSessionFiles()), published, values: () => manager.values, instructionParts: () => manager.instructionParts },
        signal: never,
        ...watch,
      },
      operation,
    );
    onOperation(operation, result);
    return result;
  };
  const local = createSessionJobs({
    runnerOf: () => () => Promise.reject(new Error("使わない")),
    maskedRunnerOf: () => () => Promise.reject(new Error("使わない")),
    sharedRunnerOf: () => () => Promise.reject(new Error("使わない")),
    operate: async (operation) => await operate(operation),
    readRelayFile: async () => null,
  });
  const manager: SessionManager = createSessionManager({ jobs: local, ...given, operate });
  return manager;
}

/** 偽の Docker の、作ったコンテナとボリュームの控え。`answer` は、作るコマンドを控え、`inspect` に、手順が読む JSON か、決めた操作が相手を確かめる「ID マシン 役目」で答える。ほかのコマンドには答えない */
export function createOwned(running: ReadonlySet<string> = new Set()) {
  const made = new Map<string, Record<string, string>>();
  const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
  return {
    answer: (args: readonly string[]): CommandResult | undefined => {
      const [first, second] = args;
      const name = String(args.at(-1));
      if (second === "inspect" && (first === "container" || first === "volume")) {
        const labels = made.get(`${first} ${name}`);
        if (labels === undefined) return { code: 1, stdout: "", stderr: `Error: no such ${first}` };
        if (args.includes("--format")) return ok(`${name} ${labels["dev.nd-factory.machine"]} ${labels["dev.nd-factory.role"]}\n`);
        return ok(JSON.stringify([first === "container" ? { Config: { Labels: labels }, State: { Running: running.has(name) } } : { Labels: labels }]));
      }
      const labels = Object.fromEntries(args.flatMap((arg, i) => (args[i - 1] === "--label" ? [arg.split("=") as [string, string]] : [])));
      if (first === "create") made.set(`container ${args[args.indexOf("--name") + 1]}`, labels);
      else if (first === "volume" && second === "create") made.set(`volume ${name}`, labels);
      else return undefined;
      return ok();
    },
  };
}

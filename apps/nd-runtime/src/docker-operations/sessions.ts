import { sessionNames } from "../session-containers.ts";
import { maskedRunner, sessionRunner } from "../session-shell.ts";
import { type AreaOperations, DOCKER_SHORT_MS, type DockerOperationDeps, outcomeOf, ownContainerId, refuse, SESSION_USER } from "./area.ts";

// セッションの範囲の、Docker の決めた操作

/** 自分のマシンのセッションのコンテナの ID。違うコンテナなら断る */
export const ownSessionId = async (deps: Pick<DockerOperationDeps, "docker" | "machineId">, sessionId: string): Promise<string> =>
  (await ownContainerId(deps, sessionNames(sessionId, deps.machineId).container, "session")) ?? refuse("このマシンのセッションのコンテナではありません");

export const OPERATIONS: AreaOperations<"sessions"> = {
  container_states: async ({ docker }) => {
    const listed = await docker(["ps", "--all", "--no-trunc", "--format", "{{.ID}} {{.State}}"], { timeoutMs: DOCKER_SHORT_MS });
    if (listed.code !== 0) throw new Error("docker ps");
    return listed.stdout.split("\n").flatMap((line) => {
      const [id = "", state] = line.trim().split(" ");
      return id === "" ? [] : [{ id, running: state === "running" }];
    });
  },
  session_exec: async (deps, { session_id, command, args, cwd, input, masked, started_for, timeout_ms }) => {
    const id = await ownSessionId(deps, session_id);
    const target = [...(input === undefined ? [] : ["--interactive"]), "--user", SESSION_USER, id];
    const maskOf = async () => await deps.maskOf(session_id);
    const plain = sessionRunner(deps.docker, target, command, maskOf);
    const run =
      started_for !== undefined ? deps.statuses.share(session_id, { startedFor: started_for, masked: masked === true }, plain, maskOf) : masked === true ? maskedRunner(plain, maskOf) : plain;
    return await outcomeOf(run(args, { timeoutMs: timeout_ms, signal: deps.signal, ...(cwd === undefined ? {} : { cwd }), ...(input === undefined ? {} : { input }) }));
  },
};

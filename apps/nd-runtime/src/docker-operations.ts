import { type DockerOperation, dockerOperation, RPC_ERROR } from "@nd-factory/contracts/runtime-channel";
import type { CommandRunner } from "./command.ts";
import { RpcRefusal } from "./rpc-peer.ts";
import { LABEL } from "./session-containers.ts";

// Docker の決めた操作（docs/nd-factory/runtime-split.md の「Docker の決めた操作」）。Docker を操作するのは本体だけで、
// nd ランタイムのコンテナは、ここの一覧の名前と、型の決まった引数だけを頼める。`docker` の引数は本体が組む

const DOCKER_SHORT_MS = 30_000;
const EXEC_MS = 60_000;
/** セッションのコンテナの利用者（session/base.Dockerfile）。管理者では打たない */
const SESSION_USER = "node";

export type DockerOperationDeps = { docker: CommandRunner; machineId: string };

const refuse = (message: string): never => {
  throw new RpcRefusal(RPC_ERROR.invalidParams, message);
};

/** 自分のマシンのセッションのコンテナの ID。違うコンテナなら断る。名前は後から別のコンテナを指しうるので、ID で打つ */
async function ownSessionId({ docker, machineId }: DockerOperationDeps, container: string): Promise<string> {
  const format = `{{.Id}} {{index .Config.Labels "${LABEL}.machine"}} {{index .Config.Labels "${LABEL}.role"}}`;
  const found = await docker(["container", "inspect", "--format", format, container], { timeoutMs: DOCKER_SHORT_MS });
  const [id = "", machine, role] = found.stdout.trim().split(" ");
  return found.code === 0 && id !== "" && machine === machineId && role === "session" ? id : refuse("このマシンのセッションのコンテナではありません");
}

type Operations = { readonly [Name in DockerOperation["name"]]: (deps: DockerOperationDeps, params: Extract<DockerOperation, { name: Name }>) => Promise<unknown> };
const OPERATIONS: Operations = {
  container_states: async ({ docker }) => {
    const listed = await docker(["ps", "--all", "--no-trunc", "--format", "{{.ID}} {{.State}}"], { timeoutMs: DOCKER_SHORT_MS });
    if (listed.code !== 0) throw new Error("docker ps");
    return listed.stdout.split("\n").flatMap((line) => {
      const [id = "", state] = line.trim().split(" ");
      return id === "" ? [] : [{ id, running: state === "running" }];
    });
  },
  session_exec: async (deps, { container, command, input }) => {
    const id = await ownSessionId(deps, container);
    return await deps.docker(["exec", ...(input === undefined ? [] : ["--interactive"]), "--user", SESSION_USER, id, ...command], { timeoutMs: EXEC_MS, ...(input === undefined ? {} : { input }) });
  },
};

/** 操作の名前（記録用）。名前の形でなければ伏せる */
export function operationName(params: unknown): string {
  const name = typeof params === "object" && params !== null && "name" in params ? params.name : null;
  return typeof name === "string" && /^[a-z_]{1,64}$/.test(name) ? name : "unknown";
}

/** 決めた操作を 1 つ行う。一覧に無い名前と、形の違う引数は断る */
export async function runDockerOperation(deps: DockerOperationDeps, params: unknown): Promise<unknown> {
  const parsed = dockerOperation.safeParse(params);
  if (!parsed.success) return refuse("決めた操作の一覧に無いか、引数の形が違います");
  const run = OPERATIONS[parsed.data.name] as (deps: DockerOperationDeps, params: DockerOperation) => Promise<unknown>;
  return await run(deps, parsed.data);
}

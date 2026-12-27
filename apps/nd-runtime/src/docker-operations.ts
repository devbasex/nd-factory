import { type DockerOperation, dockerOperation, RPC_ERROR, type SessionExecOutcome } from "@nd-factory/contracts/runtime-channel";
import type { CommandRunner } from "./command.ts";
import { RpcRefusal } from "./rpc-peer.ts";
import { LABEL, sessionNames } from "./session-containers.ts";
import type { Mask } from "./session-secrets.ts";
import { sessionRunner } from "./session-shell.ts";

// Docker の決めた操作（docs/nd-factory/runtime-split.md の「Docker の決めた操作」）。Docker を操作するのは本体だけで、
// nd ランタイムのコンテナは、ここの一覧の名前と、型の決まった引数だけを頼める。`docker` の引数は本体が組む

const DOCKER_SHORT_MS = 30_000;
/** セッションのコンテナの利用者（session/base.Dockerfile）。管理者では打たない */
const SESSION_USER = "node";

export type DockerOperationDeps = {
  docker: CommandRunner;
  machineId: string;
  /** セッションへ渡したシークレットの値を伏せる。分からなければ null */
  maskOf: (sessionId: string) => Promise<Mask | null>;
  /** 通り道が閉じた。打っている途中のコマンドを止める */
  signal?: AbortSignal;
};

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
  session_exec: async (deps, { session_id, command, args, cwd, timeout_ms }): Promise<SessionExecOutcome> => {
    const id = await ownSessionId(deps, sessionNames(session_id, deps.machineId).container);
    const run = sessionRunner(deps.docker, ["--user", SESSION_USER, id], command, async () => await deps.maskOf(session_id));
    try {
      return await run(args, { timeoutMs: timeout_ms, ...(cwd === undefined ? {} : { cwd }), ...(deps.signal === undefined ? {} : { signal: deps.signal }) });
    } catch (error) {
      // 時間切れなどの種類だけを返し、呼んだ側が今までと同じに見分ける
      return { error: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "failed" };
    }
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

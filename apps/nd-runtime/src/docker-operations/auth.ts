import { AUTH_LOGIN_TTL_SECONDS } from "@nd-factory/contracts/rows/local";
import { AUTH_HOLD_ROLE, authContainerName } from "../session-containers.ts";
import { type AreaOperations, DOCKER_SHORT_MS, type DockerOperationDeps, outcomeOf, ownContainerId, refuse } from "./area.ts";

// 認証と文書の範囲の、Docker の決めた操作。ログインの待ちのコンテナ（session.sh の `hold`）は、本体のひな形で作り、認証ボリュームだけをマウントする

/** コンテナを起こすのと、ログインの 1 段を待つ長さ */
const STEP_MS = 120_000;

/** 自分のマシンの、ログインの待ちのコンテナの ID。違うコンテナなら null */
const loginContainerId = async (deps: DockerOperationDeps, name: string): Promise<string | null> => await ownContainerId(deps, name, AUTH_HOLD_ROLE);

async function remove(deps: DockerOperationDeps, name: string): Promise<void> {
  const id = await loginContainerId(deps, name);
  if (id !== null) await deps.docker(["rm", "--force", id], { timeoutMs: DOCKER_SHORT_MS });
}

export const OPERATIONS: AreaOperations<"auth"> = {
  login_container_create: async (deps, { login_id }) => {
    const name = authContainerName(login_id);
    const args = await deps.loginContainers.authHoldArgs(name, AUTH_LOGIN_TTL_SECONDS);
    await remove(deps, name);
    if ((await deps.docker(args, { timeoutMs: STEP_MS, signal: deps.signal })).code !== 0) throw new Error("docker run");
  },
  login_container_exec: async (deps, { login_id, command, account, input }) => {
    const id = (await loginContainerId(deps, authContainerName(login_id))) ?? refuse("ログインの待ちのコンテナではありません");
    const args = deps.loginContainers.authExecArgs(id, ["login", command, account]);
    return await outcomeOf(deps.docker(args, { timeoutMs: STEP_MS, signal: deps.signal, ...(input === undefined ? {} : { input }) }));
  },
  login_container_remove: async (deps, { login_id }) => {
    const names = login_id === null ? await deps.loginContainers.authHolds() : [authContainerName(login_id)];
    if (names === null) throw new Error("docker ps");
    await Promise.all(names.map(async (name) => await remove(deps, name)));
  },
};

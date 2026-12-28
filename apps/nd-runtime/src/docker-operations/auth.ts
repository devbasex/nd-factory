import { Duplex } from "node:stream";
import type { StreamOpened } from "@nd-factory/contracts/runtime-channel/editor";
import { AUTH_LOGIN_TTL_SECONDS } from "@nd-factory/contracts/rows/local";
import type { StreamProcess } from "../command.ts";
import { AUTH_HOLD_ROLE, authContainerName } from "../session-containers.ts";
import { type AreaOperations, DOCKER_SHORT_MS, type DockerOperationDeps, outcomeOf, ownContainerId, refuse } from "./area.ts";
import type { HeldProcess } from "./streams.ts";

// 認証と文書の範囲の、Docker の決めた操作。NDF の認証のコンテナは、本体のひな形で作り、認証ボリュームだけをマウントする

/** コンテナを起こすのと、ログインの 1 段を待つ長さ */
const STEP_MS = 120_000;

/** 自分のマシンの、ログインのコンテナの ID。違うコンテナなら null */
const loginContainerId = async (deps: DockerOperationDeps, name: string): Promise<string | null> => await ownContainerId(deps, name, AUTH_HOLD_ROLE);

async function remove(deps: DockerOperationDeps, name: string): Promise<void> {
  const id = await loginContainerId(deps, name);
  if (id !== null) await deps.docker(["rm", "--force", id], { timeoutMs: DOCKER_SHORT_MS });
}

/** ログインの CLI を、番号で読み書きできる形にする。終えると、残ったコンテナを `cleanUp` で消す */
function loginProcess(cli: StreamProcess, cleanUp: () => Promise<void>): HeldProcess {
  const stream = new Duplex({
    read: () => undefined,
    write: (chunk: Buffer, _encoding, done) => {
      cli.write(chunk.toString("utf8"));
      done();
    },
  });
  cli.onOutput((text) => stream.push(text));
  const finish = (): void => void stream.push(null);
  cli.exited.then(finish, finish);
  return {
    stream,
    exitCode: async () => await cli.exited,
    end: async () => {
      cli.kill();
      await cleanUp();
    },
  };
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
  login_device_open: async (deps, { login_id, kind }): Promise<StreamOpened> => {
    const name = authContainerName(login_id);
    const args = await deps.loginContainers.authArgs(["login", kind], true, name);
    if (args === null) throw new Error("docker run");
    await remove(deps, name);
    const opened = await deps.streams.openProcess(async () => loginProcess(deps.stream(args), async () => await remove(deps, name)));
    return { stream_id: opened ?? refuse("開いたままの実行が多すぎます") };
  },
  auth_status: async (deps) => {
    const args = await deps.loginContainers.authArgs(["status"], false);
    return args === null ? null : await outcomeOf(deps.docker(args, { timeoutMs: STEP_MS, signal: deps.signal }));
  },
  auth_logout: async (deps, { kind, account }) => {
    const args = await deps.loginContainers.authArgs(["logout", kind, ...(account === null ? [] : [account])], true);
    if (args === null) throw new Error("docker run");
    return await outcomeOf(deps.docker(args, { timeoutMs: STEP_MS, signal: deps.signal }));
  },
};

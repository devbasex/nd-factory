import { readFile } from "node:fs/promises";
import type { StreamOpened } from "@nd-factory/contracts/runtime-channel/editor";
import { RELAY_ROOT } from "../collect.ts";
import { receiveFile } from "../command.ts";
import { refuseUnsafeArgs, RELAY_VOLUME, sessionNames, SHORT_MS, volume, WORK } from "../session-containers.ts";
import { type AreaOperations, type DockerOperationDeps, outcomeOf, ownContainerId, refuse } from "./area.ts";
import { TOO_MANY } from "./editor.ts";
import { hostOf, mustBeAllowed } from "./session-host.ts";

// 再開用のコピーの範囲の、Docker の決めた操作（docs/nd-factory/session-move.md の「本体とコンテナの分け方」）。まとめる一時のコンテナを、本体のひな形で作り、決まったコマンドだけを打ち、消す

const CARRY_ROLE = "carry";
/** 一時のコンテナが自ら終わる秒。nd ランタイムが途中で落ちても残り続けない */
const HOLD_SECONDS = 1_800;
/** まとめ終えるのを待つ長さ */
const PACK_MS = 15 * 60_000;
/** コンテナの中で nd ランタイムの写しを置く場所 */
const RUNTIME = "/tmp/nd-runtime.mjs";

const carryId = async (deps: DockerOperationDeps, sessionId: string): Promise<string | null> => await ownContainerId(deps, sessionNames(sessionId, deps.machineId).carry, CARRY_ROLE);
const mustCarryId = async (deps: DockerOperationDeps, sessionId: string): Promise<string> => (await carryId(deps, sessionId)) ?? refuse("コピーをまとめる一時のコンテナではありません");

async function remove(deps: DockerOperationDeps, sessionId: string): Promise<void> {
  const id = await carryId(deps, sessionId);
  if (id !== null) await deps.docker(["rm", "--force", id], { timeoutMs: SHORT_MS });
}

/** 一時のコンテナを裏で起動する `docker` の引数（session.sh の `hold`）。作業場所と、会話ログの置き場の自分の分を読むだけでマウントし、外とつながらない。認証ボリュームは渡さない */
async function containerArgs(deps: DockerOperationDeps, sessionId: string): Promise<readonly string[]> {
  const { inspectContainer, labels, oneOff } = hostOf(deps);
  const names = sessionNames(sessionId, deps.machineId);
  const container = await inspectContainer(names.container, sessionId);
  if (container === null || container.running) return refuse("止まったセッションのコンテナがありません");
  const relay = volume(RELAY_VOLUME, `${RELAY_ROOT}/${sessionId}`, `,volume-subpath=${sessionId},readonly`);
  return oneOff(container.image, ["--detach", "--name", names.carry, ...labels(sessionId, CARRY_ROLE), "--cap-drop", "ALL", "--network", "none", ...volume(names.work, WORK, ",readonly"), ...relay], ["hold", String(HOLD_SECONDS)]);
}

export const OPERATIONS: AreaOperations<"carries"> = {
  carry_container_create: async (deps, { session_id }) => {
    mustBeAllowed(deps);
    const args = await containerArgs(deps, session_id);
    refuseUnsafeArgs(args);
    await remove(deps, session_id);
    // 出力には作業場所の中身が混ざりうるので、誤りの文に入れない
    const must = async (command: readonly string[], input?: string): Promise<void> => {
      if ((await deps.docker(command, { timeoutMs: SHORT_MS, signal: deps.signal, ...(input === undefined ? {} : { input }) })).code !== 0) throw new Error(`docker ${command[0]}`);
    };
    await must(args);
    const runtime = await readFile(deps.sessionParts.bundlePath, "utf8");
    await must(["exec", "--interactive", await mustCarryId(deps, session_id), "sh", "-c", receiveFile("600"), "sh", RUNTIME, String(Buffer.byteLength(runtime))], runtime);
  },
  carry_container_pack: async (deps, { facts }) => {
    const id = await mustCarryId(deps, facts.session_id);
    return await outcomeOf(deps.docker(["exec", id, "node", RUNTIME, "session-carry", JSON.stringify(facts)], { timeoutMs: PACK_MS, signal: deps.signal }));
  },
  carry_container_read: async (deps, { session_id, file }): Promise<StreamOpened> => {
    const id = await mustCarryId(deps, session_id);
    return { stream_id: (await deps.streams.open(["exec", id, "cat", file])) ?? refuse(TOO_MANY) };
  },
  carry_container_remove: async (deps, { session_id }) => await remove(deps, session_id),
};

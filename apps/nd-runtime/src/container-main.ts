import { readFile } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { collectRequest } from "@nd-factory/contracts/machine-endpoint";
import { CHANNEL_JOBS, CHANNEL_PROTOCOL, type DockerOperation, INSTRUCTION_JOBS, RPC_ERROR, SESSION_JOBS, type SessionJobName } from "@nd-factory/contracts/runtime-channel";
import { commandOutcome } from "@nd-factory/contracts/runtime-channel/command";
import { z } from "zod";
import { collectResponseOf, readRelayFile, RELAY_ROOT } from "./collect.ts";
import type { CommandRunner } from "./command.ts";
import { createContainerInstructions } from "./container-instructions.ts";
import { openContainerState, RUNTIME_STATE_ROOT } from "./container-state.ts";
import { createRpcPeer, RpcRefusal } from "./rpc-peer.ts";
import { createSessionJobs } from "./session-jobs.ts";
import { sha256Hex } from "./tail.ts";

// nd ランタイムのコンテナの部分（`nd-runtime-container.mjs`）の入口。本体が `docker exec -i` で `agent` を起こし、標準入出力を通り道にする。
// ネットワークも端末キーも Docker のソケットも持たず、本体が切れば終わる（docs/nd-factory/runtime-split.md）

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const HELLO_TIMEOUT_MS = 30_000;
/** 打つ長さを決めないコマンドの上限と、本体が打つ前後に掛かる時間の分 */
const EXEC_MS = 60_000;
const EXEC_MARGIN_MS = 60_000;

const isInstructionJob = (method: string): method is keyof typeof INSTRUCTION_JOBS => Object.hasOwn(INSTRUCTION_JOBS, method);
const isSessionJob = (method: string): method is SessionJobName => Object.hasOwn(SESSION_JOBS, method);
/** 形を確かめた引数。違えば断る */
function paramsOf<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new RpcRefusal(RPC_ERROR.invalidParams, "引数の形が違います");
  return parsed.data;
}

export type ContainerIo = { stdin: Readable; stdout: Writable; scriptPath: string; relayRoot?: string; /** 状態のボリュームの場所 */ stateRoot?: string };

/** 終了コード: 0 本体が通り道を閉じた・1 本体が名乗りを受けなかった・2 引数の誤り */
export async function containerMain(argv: readonly string[], io: ContainerIo): Promise<number> {
  if (argv.length !== 1 || argv[0] !== "agent") return EXIT_USAGE;
  const sha256 = sha256Hex(await readFile(io.scriptPath));
  const operate = async (operation: DockerOperation, timeoutMs: number): Promise<unknown> => await peer.request("docker", operation, timeoutMs);
  /** セッションのコンテナの中のコマンドは、本体の Docker の決めた操作に頼んで打つ */
  const execOf = (session_id: string, command: string, extra: { masked?: true; started_for?: number } = {}): CommandRunner => async (args, { cwd, input, timeoutMs = EXEC_MS } = {}) => {
    const operation: DockerOperation = { name: "session_exec", session_id, command, args: [...args], timeout_ms: timeoutMs, ...extra, ...(cwd === undefined ? {} : { cwd }), ...(input === undefined ? {} : { input }) };
    const outcome = commandOutcome.parse(await operate(operation, timeoutMs + EXEC_MARGIN_MS));
    if ("error" in outcome) throw Object.assign(new Error("コマンドが終わりませんでした"), { code: outcome.error });
    return outcome;
  };
  const jobs = createSessionJobs({ runnerOf: (sessionId, command) => execOf(sessionId, command), maskedRunnerOf: (sessionId, command) => execOf(sessionId, command, { masked: true }), sharedRunnerOf: (sessionId, command, { startedFor, masked }) => execOf(sessionId, command, { started_for: startedFor, ...(masked ? { masked: true } : {}) }), operate, readRelayFile: async (sessionId, file) => await readRelayFile(io.relayRoot ?? RELAY_ROOT, sessionId, file) });
  // 状態の置き場を使えなければ、指示を二重に行わないことを守れないので、指示の処理を名乗らず、本体に任せる
  const instructions = await openContainerState(io.stateRoot ?? RUNTIME_STATE_ROOT)
    .then(async (state) => await createContainerInstructions(operate, state))
    .catch(() => null);
  const peer = createRpcPeer(io.stdin, io.stdout, async (method, params) => {
    if (method === "collect") return await collectResponseOf(io.relayRoot ?? RELAY_ROOT, paramsOf(collectRequest, params));
    if (instructions !== null && isInstructionJob(method)) return await (instructions.jobs[method] as (params: unknown) => Promise<null>)(paramsOf<unknown>(INSTRUCTION_JOBS[method].params, params));
    if (!isSessionJob(method)) throw new RpcRefusal(RPC_ERROR.methodNotFound, "知らない頼みです");
    const job = jobs[method] as (params: unknown) => Promise<unknown>;
    const { params: given, result } = SESSION_JOBS[method] as { params: z.ZodType; result: z.ZodType };
    return z.encode(result, await job(paramsOf(given, params)));
  });
  try {
    await peer.request("hello", { sha256, protocol: CHANNEL_PROTOCOL, jobs: instructions === null ? Object.keys(SESSION_JOBS) : CHANNEL_JOBS }, HELLO_TIMEOUT_MS);
  } catch {
    peer.close();
    return EXIT_FAILURE;
  }
  instructions?.resume();
  await peer.closed;
  await instructions?.close();
  return 0;
}

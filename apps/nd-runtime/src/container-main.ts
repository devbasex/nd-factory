import { readFile } from "node:fs/promises";
import type { Readable, Writable } from "node:stream";
import { collectRequest } from "@nd-factory/contracts/machine-endpoint";
import { CHANNEL_PROTOCOL, RPC_ERROR } from "@nd-factory/contracts/runtime-channel";
import { collectResponseOf, RELAY_ROOT } from "./collect.ts";
import { createRpcPeer, RpcRefusal } from "./rpc-peer.ts";
import { sha256Hex } from "./tail.ts";

// nd ランタイムのコンテナの部分（`nd-runtime-container.mjs`）の入口。本体が `docker exec -i` で `agent` を起こし、標準入出力を通り道にする。
// ネットワークも端末キーも Docker のソケットも持たず、本体が切れば終わる（docs/nd-factory/runtime-split.md）

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;
const HELLO_TIMEOUT_MS = 30_000;

export type ContainerIo = { stdin: Readable; stdout: Writable; scriptPath: string; relayRoot?: string };

/** 終了コード: 0 本体が通り道を閉じた・1 本体が名乗りを受けなかった・2 引数の誤り */
export async function containerMain(argv: readonly string[], io: ContainerIo): Promise<number> {
  if (argv.length !== 1 || argv[0] !== "agent") return EXIT_USAGE;
  const sha256 = sha256Hex(await readFile(io.scriptPath));
  const peer = createRpcPeer(io.stdin, io.stdout, async (method, params) => {
    if (method !== "collect") throw new RpcRefusal(RPC_ERROR.methodNotFound, "知らない頼みです");
    const request = collectRequest.safeParse(params);
    if (!request.success) throw new RpcRefusal(RPC_ERROR.invalidParams, "引数の形が違います");
    return await collectResponseOf(io.relayRoot ?? RELAY_ROOT, request.data);
  });
  try {
    await peer.request("hello", { sha256, protocol: CHANNEL_PROTOCOL }, HELLO_TIMEOUT_MS);
  } catch {
    peer.close();
    return EXIT_FAILURE;
  }
  await peer.closed;
  return 0;
}

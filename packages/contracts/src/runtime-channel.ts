import { z } from "zod";

// nd ランタイムの本体と nd ランタイムのコンテナの通り道の形（docs/nd-factory/runtime-split.md の「本体とコンテナの通信」。#1765）。
// 本体が開いた `docker exec -i` の標準入出力に、JSON-RPC 2.0 の要求と応答を 1 行に 1 つ流す

// 取り決めの版。Docker の決めた操作を足すか、下の形を変えたら 1 つ上げる
export const CHANNEL_PROTOCOL = 1;
// 本体が受ける取り決めか。今の版と、1 つ前の版を受ける
export const acceptsProtocol = (protocol: number, own: number = CHANNEL_PROTOCOL): boolean => protocol === own || protocol === own - 1;

// コンテナの部分の配布物の名前。中身の SHA-256 で決まるので、本体は、配布キーで確かめたマニフェストの値だけから取得の URL を作れる
export const runtimeContainerFileName = (sha256Hex: string): string => `nd-runtime-container-${sha256Hex.slice(0, 12)}.mjs`;

export const rpcMessage = z.union([
  z.strictObject({ jsonrpc: z.literal("2.0"), id: z.int().min(1), method: z.string().min(1).max(64), params: z.unknown() }),
  z.strictObject({ jsonrpc: z.literal("2.0"), id: z.int().min(1), result: z.unknown() }),
  z.strictObject({ jsonrpc: z.literal("2.0"), id: z.int().min(1), error: z.strictObject({ code: z.int(), message: z.string().max(200) }) }),
]);
export type RpcMessage = z.infer<typeof rpcMessage>;
// JSON-RPC 2.0 が決めた誤りの番号
export const RPC_ERROR = { methodNotFound: -32601, invalidParams: -32602, internal: -32603 } as const;

// 名乗り。通り道を開いた最初の要求で、コンテナの部分が送る。後の版が項目を足しても取り決めの版まで読めるよう、知らない項目は捨てる
export const channelHello = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), protocol: z.int().min(1) });

// Docker の決めた操作。コンテナの部分が本体に頼めるのは、ここにある名前と引数だけ
export const dockerOperation = z.discriminatedUnion("name", [
  // コンテナの ID と、動いているか。読むだけ
  z.strictObject({ name: z.literal("container_states") }),
  // 自分のマシンのセッションのコンテナの中で、セッションの利用者としてコマンドを打つ
  z.strictObject({
    name: z.literal("session_exec"),
    container: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/),
    command: z.array(z.string().max(65_536)).min(1).max(64),
    input: z.string().max(1_048_576).optional(),
  }),
]);
export type DockerOperation = z.infer<typeof dockerOperation>;

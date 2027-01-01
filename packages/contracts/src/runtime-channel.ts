import { z } from "zod";
import * as auth from "./runtime-channel/auth.ts";
import * as carries from "./runtime-channel/carries.ts";
import * as devContainers from "./runtime-channel/dev-containers.ts";
import * as editor from "./runtime-channel/editor.ts";
import * as queues from "./runtime-channel/queues.ts";
import * as sessionContainers from "./runtime-channel/session-containers.ts";
import { INSTRUCTION_JOBS } from "./runtime-channel/session-instructions.ts";
import * as sessions from "./runtime-channel/sessions.ts";

// nd ランタイムの本体と nd ランタイムのコンテナの通り道の形（docs/nd-factory/runtime-split.md の「本体とコンテナの通信」。#1765）。
// 本体が開いた `docker exec -i` の標準入出力に、JSON-RPC 2.0 の要求と応答を 1 行に 1 つ流す。
// 仕事（JOBS）と Docker の決めた操作（OPERATIONS）の形は、機能のまとまりごとに runtime-channel/ のファイルが持つ。足すときは、そのまとまりのファイルだけを変える

// 取り決めの版。Docker の決めた操作を足すか、形を変えたら 1 つ上げる。仕事を足すだけなら、名乗りの jobs で分かるので上げない
export const CHANNEL_PROTOCOL = 14;
// 本体が受ける取り決めか。今の版と、1 つ前の版を受ける
export const acceptsProtocol = (protocol: number, own: number = CHANNEL_PROTOCOL): boolean => protocol === own || protocol === own - 1;

// 配布物の名前。中身の SHA-256 で決まるので、本体は、配布キーで確かめたマニフェストの値だけから取得の URL を作れる
export const runtimeFileName = (sha256Hex: string): string => `nd-runtime-${sha256Hex.slice(0, 12)}.mjs`;
export const runtimeContainerFileName = (sha256Hex: string): string => `nd-runtime-container-${sha256Hex.slice(0, 12)}.mjs`;

export const rpcMessage = z.union([
  z.strictObject({ jsonrpc: z.literal("2.0"), id: z.int().min(1), method: z.string().min(1).max(64), params: z.unknown() }),
  z.strictObject({ jsonrpc: z.literal("2.0"), id: z.int().min(1), result: z.unknown() }),
  z.strictObject({ jsonrpc: z.literal("2.0"), id: z.int().min(1), error: z.strictObject({ code: z.int(), message: z.string().max(200) }) }),
]);
export type RpcMessage = z.infer<typeof rpcMessage>;
// JSON-RPC 2.0 が決めた誤りの番号
export const RPC_ERROR = { methodNotFound: -32601, invalidParams: -32602, internal: -32603 } as const;

// 名乗り。通り道を開いた最初の要求で、コンテナの部分が送る。後の版が項目を足しても取り決めの版まで読めるよう、知らない項目は捨てる。
// jobs は、コンテナの部分が行える仕事の名前。本体は、ここにある仕事だけを任せる。版が 2 までのものは載せないので、仕事を任せない
export const channelHello = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), protocol: z.int().min(1), jobs: z.array(z.string().max(64)).max(256).default([]) });

// 機能のまとまり。認証と文書・再開用のコピー・開発コンテナ・エディター・キュー・セッションのコンテナ・セッション
type Areas = { auth: typeof auth; carries: typeof carries; dev_containers: typeof devContainers; editor: typeof editor; queues: typeof queues; session_containers: typeof sessionContainers; sessions: typeof sessions };
export type ChannelArea = keyof Areas;

// Docker の決めた操作。コンテナの部分が本体に頼めるのは、ここにある名前と引数だけ
export const dockerOperation = z.discriminatedUnion("name", [...auth.OPERATIONS, ...carries.OPERATIONS, ...devContainers.OPERATIONS, ...editor.OPERATIONS, ...queues.OPERATIONS, ...sessionContainers.OPERATIONS, ...sessions.OPERATIONS]);
export type DockerOperation = z.infer<typeof dockerOperation>;
/** まとまり 1 つの、Docker の決めた操作 */
export type AreaOperation<A extends ChannelArea> = z.infer<Areas[A]["OPERATIONS"][number]>;

export { INSTRUCTION_JOBS };

// セッションの仕事。本体がコンテナの部分に頼む（#1766）。頼みの名前は、JSON-RPC の method にする
export const SESSION_JOBS = { ...auth.JOBS, ...carries.JOBS, ...devContainers.JOBS, ...editor.JOBS, ...queues.JOBS, ...sessionContainers.JOBS, ...sessions.JOBS } as const;
type JobsOf<T extends Record<string, { params: z.ZodType; result: z.ZodType }>> = { readonly [N in keyof T]: (params: z.infer<T[N]["params"]>) => Promise<z.infer<T[N]["result"]>> };
export type SessionJobs = JobsOf<typeof SESSION_JOBS>;
/** まとまり 1 つの、セッションの仕事 */
export type AreaJobs<A extends ChannelArea> = JobsOf<Areas[A]["JOBS"]>;
export type SessionJobName = keyof SessionJobs;
/** コンテナの部分が行える仕事のすべて。指示の処理（INSTRUCTION_JOBS）は、やり直し方がほかの仕事と違うので、セッションの仕事に入れない */
export const CHANNEL_JOBS = [...Object.keys(SESSION_JOBS), ...Object.keys(INSTRUCTION_JOBS)] as readonly string[];
export type SessionJobParams<N extends SessionJobName> = z.infer<(typeof SESSION_JOBS)[N]["params"]>;
export type SessionJobResult<N extends SessionJobName> = z.infer<(typeof SESSION_JOBS)[N]["result"]>;

import { z } from "zod";
import { idOf } from "./ids.ts";
import { approvalAnswer, approvalRequest } from "./operations/machine-endpoint.ts";
import { browserApproval, terminalWaitingKind } from "./rows/local.ts";

// nd ランタイムの本体と nd ランタイムのコンテナの通り道の形（docs/nd-factory/runtime-split.md の「本体とコンテナの通信」。#1765）。
// 本体が開いた `docker exec -i` の標準入出力に、JSON-RPC 2.0 の要求と応答を 1 行に 1 つ流す

// 取り決めの版。Docker の決めた操作を足すか、下の形を変えたら 1 つ上げる
export const CHANNEL_PROTOCOL = 2;
// セッションの仕事（SESSION_JOBS）を受けるコンテナの部分の、最初の取り決めの版
export const SESSION_JOBS_PROTOCOL = 2;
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
    session_id: idOf("ses"),
    command: z.string().regex(/^[a-z]{1,32}$/),
    args: z.array(z.string().max(65_536)).max(64),
    cwd: z.string().regex(/^\//).max(1_024).optional(),
    timeout_ms: z.int().min(1).max(120_000),
  }),
]);
export type DockerOperation = z.infer<typeof dockerOperation>;
// session_exec の結果。error は、コマンドが終わらなかった理由（CommandRunner が投げる値の code）
export const sessionExecOutcome = z.union([z.strictObject({ code: z.int(), stdout: z.string(), stderr: z.string() }), z.strictObject({ error: z.string().max(64) })]);
export type SessionExecOutcome = z.infer<typeof sessionExecOutcome>;

// ---- セッションの仕事 ----
// 本体がコンテナの部分に頼む、セッションの中身を読む仕事と、答えを渡す仕事（#1766）。頼みの名前は、JSON-RPC の method にする

const sessionId = idOf("ses");
const nowMs = z.int().min(0);
const terminalRole = z.enum(["organizer", "butler"]);
const conversation = { session_id: sessionId, conversation_id: z.string().min(1), process: z.object({ pid: z.int().min(1), started: z.string() }).nullable() };

// 待っている承認 1 件と、それを登録するリポジトリ・チケットの管理先・行の元（`ndf run`・計画・`ndf ask`）・質問を出した会話。元と会話は手元だけで使い、サーバーへは送らない
const placeApproval = approvalRequest.omit({ container_id: true, issuer: true }).extend({ source: z.enum(["run", "plan", "ask"]), asker: z.string().nullish() });
export type PlaceApproval = z.infer<typeof placeApproval>;
// コンテナ 1 つの、今待っている承認。repository は主リポジトリ
const placeApprovals = approvalRequest.pick({ container_id: true, repository: true }).extend({ approvals: z.array(placeApproval) });
export type PlaceApprovals = z.infer<typeof placeApprovals>;

// 答えが指す、今待っている承認か質問。reply と target は、スーパーバイザーが待つものだけが持つ
const heldApproval = z.object({ ...approvalRequest.pick({ issue: true, step: true, what: true, digest: true, material: true }).shape, pr: approvalRequest.shape.pr.optional() });
const supervisorHeld = heldApproval.extend({ pr: approvalRequest.shape.pr, reply: z.strictObject({ approved: z.string(), rejected: z.string() }), target: z.union([z.int().min(1), z.literal("release")]).nullable() });
const answerHeld = z.union([supervisorHeld, heldApproval]).nullable();
export type AnswerHeld = z.infer<typeof answerHeld>;

export const SESSION_JOBS = {
  // 動いているセッションの、待っている承認と問い合わせ
  read_approvals: { params: z.strictObject({ session_ids: z.array(sessionId), now: nowMs }), result: z.array(placeApprovals) },
  // コンテナの中のコマンドが共有の場所に書いた依頼（置き場ごとの、依頼の ID と中身）と、待っている質問と承認の印
  read_relay: { params: z.strictObject({ session_id: sessionId }), result: z.strictObject({ requests: z.array(z.tuple([z.string(), z.array(z.tuple([z.string(), z.string()]))])), mark: z.string().nullable() }) },
  // オーガナイザーの返しの結果を、共有の場所へ書き戻す。書けなければ偽
  write_triage_outcome: { params: z.strictObject({ session_id: sessionId, request_id: z.uuid(), outcome: z.unknown() }), result: z.boolean() },
  // 質問を NDF で取り下げる。取り下げたら null、できなければ理由の文
  retract_ask: { params: z.strictObject({ session_id: sessionId, repository: approvalRequest.shape.repository, question_id: z.string().min(1), reason: z.string() }), result: z.string().nullable() },
  // 答えを渡すクローンと、答えの承認か質問を今も待っているか。`check` が偽なら、質問を読み直さない（held は null）
  find_answer: {
    params: z.strictObject({ answer: approvalAnswer, check: z.boolean() }),
    result: z.discriminatedUnion("state", [z.strictObject({ state: z.enum(["no_clone", "unread", "gone"]) }), z.strictObject({ state: z.literal("found"), path: z.string(), held: answerHeld })]),
  },
  // コンテナの中の NDF が、答えを安全に渡せる版か
  takes_answers: { params: z.strictObject({ session_id: sessionId }), result: z.boolean() },
  // 答えを NDF へ渡す
  give_answer: {
    params: z.strictObject({ answer: approvalAnswer, path: z.string(), held: answerHeld }),
    result: z.strictObject({ state: z.enum(["ok", "unusable", "failed", "unknown", "refused", "closed"]), text: z.string().nullable() }),
  },
  // 閉じてよい案内を閉じ、端末が人の答えを待っている選択肢の種類を返す。待っていなければ null
  settle_terminal: { params: z.strictObject({ session_id: sessionId, role: terminalRole }), result: terminalWaitingKind.nullable() },
  terminal_awaits_choice: { params: z.strictObject({ session_id: sessionId, role: terminalRole }), result: z.boolean() },
  // オーガナイザーの端末へ、命令を打ってよいか
  command_terminal: { params: z.strictObject({ session_id: sessionId }), result: z.enum(["ready", "wait", "draft"]) },
  type_command: { params: z.strictObject({ ...conversation, line: z.string().min(1) }), result: z.enum(["typed", "busy", "missing", "half"]) },
  interrupt_response: { params: z.strictObject({ ...conversation, starting: z.boolean() }), result: z.enum(["delivered", "failed"]).nullable() },
  // コマンドが待っている、ブラウザーでの承認
  browser_approval: { params: z.strictObject({ session_id: sessionId, now: nowMs }), result: browserApproval.nullable() },
} as const;
export type SessionJobName = keyof typeof SESSION_JOBS;
export type SessionJobParams<N extends SessionJobName> = z.infer<(typeof SESSION_JOBS)[N]["params"]>;
export type SessionJobResult<N extends SessionJobName> = z.infer<(typeof SESSION_JOBS)[N]["result"]>;
export type SessionJobs = { readonly [N in SessionJobName]: (params: SessionJobParams<N>) => Promise<SessionJobResult<N>> };

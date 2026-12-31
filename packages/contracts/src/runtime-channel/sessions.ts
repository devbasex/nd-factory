import { z } from "zod";
import { idOf } from "../ids.ts";
import { approvalAnswer, approvalRequest } from "../operations/machine-endpoint.ts";
import { messageState } from "../operations/machine/collector.ts";
import { refusal } from "../refusal.ts";
import { unreadWaitings } from "../rows/decisions.ts";
import { browserApproval, containerId, localRole, terminalWaitingKind, wrapperId } from "../rows/local.ts";
import { malformedAsk } from "../rows/local/malformed-asks.ts";
import { commandArgs, commandCwd, commandName } from "./command.ts";

// 通り道の形のうち、セッションの範囲。承認と問い合わせの読み取り・答えの受け渡し・端末の見分けと、そのためにセッションのコンテナで打つ操作（#1765・#1766）

const nowMs = z.int().min(0);

export const OPERATIONS = [
  // コンテナの ID と、動いているか。読むだけ
  z.strictObject({ name: z.literal("container_states") }),
  // 自分のマシンのセッションのコンテナの中で、セッションの利用者としてコマンドを打つ。結果は commandOutcome
  z.strictObject({
    name: z.literal("session_exec"),
    session_id: idOf("ses"),
    command: commandName,
    args: commandArgs,
    cwd: commandCwd.optional(),
    // 標準入力へ渡す文
    input: z.string().max(8_388_608).optional(),
    // 出力の全部から、渡したシークレットの値を伏せて返す
    masked: z.literal(true).optional(),
    // 読み取りが始まったきっかけの時刻。同じきっかけの、伏せる頼みと伏せない頼みは、同じコマンドを 1 回だけ打って出力を共にする
    started_for: nowMs.optional(),
    timeout_ms: z.int().min(1).max(120_000),
  }),
] as const;

const sessionId = idOf("ses");
const terminalRole = z.enum(["organizer", "butler"]);
const conversation = { session_id: sessionId, conversation_id: z.string().min(1), process: z.object({ pid: z.int().min(1), started: z.string() }).nullable() };

// 待っている承認 1 件と、それを登録するリポジトリ・チケットの管理先・行の元（`ndf run`・計画・`ndf ask`）・質問を出した会話。元と会話は手元だけで使い、サーバーへは送らない
const placeApproval = approvalRequest.omit({ container_id: true, issuer: true }).extend({ source: z.enum(["run", "plan", "ask"]), asker: z.string().nullish() });
export type PlaceApproval = z.infer<typeof placeApproval>;
// コンテナ 1 つの、今待っている承認。repository は主リポジトリ。malformed は、形に合わず依頼にできない質問と検証依頼（あるときだけ）。
// unread は、載せられなかったものの理由と件数で、全部を読めていれば空。1 つ前の版のコンテナは送らないので、空とみなす。
// unread_repositories は、読めなかったのがほかのクローンだけで、そのリポジトリの名前がどれも分かるときの名前（それ以外は無い）
const placeApprovals = approvalRequest.pick({ container_id: true, repository: true }).extend({
  approvals: z.array(placeApproval),
  unread: unreadWaitings.default([]),
  unread_repositories: z.array(approvalRequest.shape.repository).optional(),
  malformed: z.array(malformedAsk.omit({ container_id: true })).optional(),
});
export type PlaceApprovals = z.infer<typeof placeApprovals>;

// 承認 1 件の、サーバーの受付の結果。コンテナの中の `nd-approvals` が表示だけに使う（#3493）。
// accepted は待っている依頼として持つ、held は待たせている、refused は断られた、pending はまだ送っていない。確かめられない承認は載せない
const approvalIntake = z.object({
  digest: approvalRequest.shape.digest,
  status: z.enum(["accepted", "held", "refused", "pending"]),
  reason: refusal.shape.reason.nullable(),
  next: refusal.shape.next.nullable(),
});
export type ApprovalIntake = z.infer<typeof approvalIntake>;
export const approvalIntakes = z.array(approvalIntake);

// 答えが指す、今待っている承認か質問。reply と target は、スーパーバイザーが待つものだけが持つ
const heldApproval = z.object({ ...approvalRequest.pick({ issue: true, step: true, what: true, digest: true, material: true }).shape, pr: approvalRequest.shape.pr.optional() });
const supervisorHeld = heldApproval.extend({ pr: approvalRequest.shape.pr, reply: z.strictObject({ approved: z.string(), rejected: z.string() }), target: z.union([z.int().min(1), z.literal("release")]).nullable() });
const answerHeld = z.union([supervisorHeld, heldApproval]).nullable();
export type AnswerHeld = z.infer<typeof answerHeld>;

// 共有の場所の、コンテナの中のコマンドが依頼を書く置き場。オーガナイザーの返しの置き場は、結果を書き戻す仕事が別なので入れない
const relayDir = z.enum(["setting-plans", "secret-transfers", "session-messages", "feature-usage", "browser-connections", "storage", "local-envs"]);

// 中継（`ndf relay`）の子の会話。continues は、続きを受けた前の会話の ID（古い順）
const relayedConversation = z.strictObject({ container_id: containerId, session_id: wrapperId, started_at: z.string(), continues: z.array(wrapperId) });
// 会話の切り替えの続きの見分けが、次の回まで覚えておく並び。本体が持ち、頼むたびに渡して、見分けた後のものを受け取る。
// known の present は今もセッションファイルがあるか、closed_at は文を受けられなくなった時刻（受けられれば null）。occupied は、人が話す会話のあるコンテナ
const relayedMemory = z.strictObject({
  known: z.array(relayedConversation.extend({ present: z.boolean(), closed_at: nowMs.nullable() })),
  occupied: z.array(containerId),
});
export type RelayedMemory = z.infer<typeof relayedMemory>;

export const JOBS = {
  // 動いているセッションの、待っている承認と問い合わせ
  read_approvals: { params: z.strictObject({ session_ids: z.array(sessionId), now: nowMs }), result: z.array(placeApprovals) },
  // コンテナの中のコマンドが共有の場所に書いた依頼（置き場ごとの、依頼の ID と中身）と、待っている質問と承認の印
  read_relay: { params: z.strictObject({ session_id: sessionId }), result: z.strictObject({ requests: z.array(z.tuple([z.string(), z.array(z.tuple([z.string(), z.string()]))])), mark: z.string().nullable() }) },
  // オーガナイザーの返しの結果を、共有の場所へ書き戻す。書けなければ偽
  write_triage_outcome: { params: z.strictObject({ session_id: sessionId, request_id: z.uuid(), outcome: z.unknown() }), result: z.boolean() },
  // 承認ごとの受付の結果を、共有の場所の 1 つのファイルにまるごと書く。書けなければ偽
  write_approvals_status: { params: z.strictObject({ session_id: sessionId, approvals: approvalIntakes }), result: z.boolean() },
  // 返しでない依頼の結果を、依頼と同じ置き場へ書き戻す。書けなければ偽。くり返しても同じ結果になる
  write_relay_result: { params: z.strictObject({ session_id: sessionId, dir: relayDir, request_id: z.uuid(), outcome: z.unknown() }), result: z.boolean() },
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
  // 文を受け取れない会話を起こす。wake は起こす行を打つ、look は打たずに様子だけを見る、clear は入力欄に残った起こす行を消す。端末へ打つ文は引数に取らない。
  // woken は打った、awake は文を受け取れる、waiting は打たずに終えた（look と clear）、working は応答の途中、draft は人の書きかけがある、choice は選択の表示で止まっている、
  // unreadable は入力欄を見分けられないか行えたか分からない、gone は会話のプロセスが無い、elsewhere は役の端末の外で動いている、ended は役の端末が無い
  wake_conversation: {
    params: z.strictObject({ ...conversation, role: terminalRole, action: z.enum(["wake", "look", "clear"]) }),
    result: z.enum(["woken", "awake", "waiting", "working", "draft", "choice", "unreadable", "gone", "elsewhere", "ended"]),
  },
  interrupt_response: { params: z.strictObject({ ...conversation, starting: z.boolean() }), result: z.enum(["delivered", "failed"]).nullable() },
  // コマンドが待っている、ブラウザーでの承認
  browser_approval: { params: z.strictObject({ session_id: sessionId, now: nowMs }), result: browserApproval.nullable() },
  // 読めた会話と文の受け渡しの状態から、中継が切り替えた会話の続きを見分け、覚えている並びを新しくする。中継の子でない会話には continues が無い
  follow_switches: {
    params: z.strictObject({
      now: nowMs,
      memory: relayedMemory,
      notices: z.array(relayedConversation.partial({ continues: true }).extend({ role: localRole })),
      states: z.array(messageState.pick({ session_id: true, phase: true }).extend({ container_id: containerId })),
    }),
    result: relayedMemory,
  },
} as const;

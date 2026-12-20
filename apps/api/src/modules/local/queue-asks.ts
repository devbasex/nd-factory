import { autoAskFixText, isAskAbout, isAskFixFor, type QueueFailureFact, queueFailures, type QueueStop, queueStops } from "@nd-factory/contracts/queue-failures";
import { currentConversationOf, type InputOrigin, localInputCodec, type LocalInputRow, type LocalRole, type LocalSessionRow, type SessionContainerRow, type SessionQueue } from "@nd-factory/contracts/rows/local";
import type { Triager } from "@nd-factory/contracts/triage";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { type Id, newId } from "@nd-factory/core/ids";
import { sha256Hex } from "../machines/rows.ts";
import { INPUT_TTL_SECONDS } from "./inputs.ts";
import { isExpired } from "./rows.ts";

// キューの失敗を、人に聞かずにそのセッションのバトラー（いなければオーガナイザー）の会話へ対処を頼む（#1084・#1507。docs/nd-factory/detail/decisions.md の「キューの失敗を会話へ自動で頼む」）。
// nd ランタイムが失敗を載せたキューを送ってきたときに、会話への文（「会話に対処を頼む」と同じ文の後ろに、人へ回すコマンドを添えたもの）を作り、nd ランタイムがいつもの経路で会話へ渡す。
// 頼んだことの記録は、その会話への文の行と操作の記録の 1 行だけで、新しい欄は持たない。同じ失敗（実行と理由の組）かは、文が同じかで見分ける

/** 自動で頼むときに一緒に書く、操作の記録の 1 行を作る */
export type AskAudit = (targetIds: Readonly<Record<string, unknown>>) => TransactItem;

/** その会話への文が、この文での頼みか（失敗の対処の依頼と、オーガナイザーが先に捌く依頼） */
export const isAskFor = (input: LocalInputRow, containerId: string, text: string): boolean => input.container_id === containerId && input.origin === "ask_conversation" && input.question_id === null && input.answers[0] === text;

/**
 * 対処を頼める会話。動いているセッションのコンテナの、その役の会話（既定は人が話す会話）のうちの今の会話（決め方は currentConversationOf で、画面と同じ）。無ければ null。
 * バトラーの会話は role に butler を渡して引く
 */
export function conversationOf(container: SessionContainerRow, sessions: readonly LocalSessionRow[], nowMs: number, role: LocalRole = "organizer"): LocalSessionRow | null {
  if (container.state !== "running") return null;
  return currentConversationOf(sessions.filter((row) => row.container_id === container.session_id && row.role === role && (row.agent_id ?? null) === null && !isExpired(row.expire_at, nowMs)));
}

/**
 * 頼む先。バトラーの会話があればバトラー、無くオーガナイザーの会話があればオーガナイザー、どちらも無ければ null。
 * バトラーの端末が閉じられない選択画面（許可・信頼の確認など）で止まっている間は、バトラーがいないものとする（#1473）
 */
export function triagerOf(container: SessionContainerRow, sessions: readonly LocalSessionRow[], nowMs: number): Triager | null {
  const butler = conversationOf(container, sessions, nowMs, "butler");
  if (butler !== null && butler.state?.terminal_waiting !== true) return "butler";
  return conversationOf(container, sessions, nowMs) === null ? null : "organizer";
}

/** 失敗の要約値。頼む文に書き、捌く者が人へ回すときに失敗を指す */
export const failureDigest = ({ repo, name, reason }: Pick<QueueFailureFact, "repo" | "name" | "reason">): string => sha256Hex(JSON.stringify([repo, name, reason]));

/** 失敗への対処の依頼の文の行か。理由まで同じもの */
const isFailureAsk = (input: LocalInputRow, containerId: string, fact: QueueFailureFact): boolean => input.container_id === containerId && input.origin === "ask_conversation" && input.question_id === null && isAskFixFor(input.answers[0] ?? "", fact);

/** 会話へ渡らなかった文（取り下げた・渡せなかった）でないか */
const isDeliverable = (input: LocalInputRow): boolean => input.state !== "withdrawn" && input.state !== "failed";

/**
 * 失敗を頼む会話。同じ Issue か項目を前に頼んだ会話が残っていれば、1 つの失敗を 2 つの会話へ頼まないよう、同じ会話へ頼む。
 * 無ければ、レフェリーが直せずに上げたものはオーガナイザー（#1330）、ほかはバトラーへ頼み、その会話が無ければもう一方へ頼む
 */
function askTargetOf(fact: QueueStop, container: SessionContainerRow, sessions: readonly LocalSessionRow[], inputs: readonly LocalInputRow[], nowMs: number): { readonly conversation: LocalSessionRow; readonly triager: Triager } | null {
  const triager = triagerOf(container, sessions, nowMs);
  if (triager === null) return null;
  const organizer = conversationOf(container, sessions, nowMs);
  const butler = triager === "butler" ? conversationOf(container, sessions, nowMs, "butler") : null;
  const before = inputs.findLast((input) => input.container_id === container.session_id && input.origin === "ask_conversation" && isDeliverable(input) && isAskAbout(input.answers[0] ?? "", fact));
  const preferred = before === undefined ? (fact.gaveUp ? organizer : butler) : ([butler, organizer].find((row) => row?.session_id === before.session_id) ?? null);
  const conversation = preferred ?? butler ?? organizer;
  return conversation === null ? null : { conversation, triager: conversation === butler ? "butler" : "organizer" };
}

/** 「承認待ち・問い合わせ」から外した失敗か。外した後にもう一度動いた実行と、理由の変わった項目は外していない */
const isDismissed = (container: SessionContainerRow, { repo, name, reason, run }: QueueFailureFact): boolean =>
  run === null
    ? (container.dismissed_items ?? []).some((d) => d.repo === repo && d.name === name && d.reason === reason)
    : (container.dismissed_runs ?? []).some((d) => d.issue === run.issue && run.updated_at <= d.until);

type AskInput = {
  readonly machineId: Id<"mch">;
  readonly container: SessionContainerRow;
  readonly queue: SessionQueue;
  // このマシンの会話の行と、会話への文の行（読み終えた値）
  readonly sessions: readonly LocalSessionRow[];
  readonly inputs: readonly LocalInputRow[];
  readonly clock: Clock;
  readonly audit: AskAudit;
};

/** まだ頼んでいない失敗ごとの、会話への文の行と操作の記録の行。頼める会話が無ければ頼まない（その失敗は人に出る） */
export function autoAskWrites({ machineId, container, queue, sessions, inputs, clock, audit }: AskInput): TransactItem[] {
  const nowMs = clock.epochMs();
  const asks = new Map<string, LocalSessionRow>();
  for (const fact of queueFailures(queue, nowMs)) {
    if (isDismissed(container, fact) || inputs.some((input) => isFailureAsk(input, container.session_id, fact))) continue;
    const target = askTargetOf(fact, container, sessions, inputs, nowMs);
    if (target !== null) asks.set(autoAskFixText(fact, failureDigest(fact), target.triager), target.conversation);
  }
  return [...asks].flatMap(([text, conversation]) => askConversationWrites({ machineId, conversation, text, clock, audit }));
}

/** 会話へ仕組みが組んだ文（出所の既定は ask_conversation）を送る、会話への文の行と操作の記録の行 */
export function askConversationWrites({ machineId, conversation, text, origin = "ask_conversation", clock, audit }: { readonly machineId: Id<"mch">; readonly conversation: LocalSessionRow; readonly text: string; readonly origin?: InputOrigin; readonly clock: Clock; readonly audit: AskAudit }): TransactItem[] {
  const input_id = newId("inp", clock);
  const row = rowToCreate(localInputCodec, {
    version: 1,
    machine_id: machineId,
    input_id,
    container_id: conversation.container_id,
    session_id: conversation.session_id,
    question_id: null,
    answers: [text],
    origin,
    state: "pending",
    created_at: clock.iso(),
    expire_at: Math.floor(clock.epochMs() / 1000) + INPUT_TTL_SECONDS,
  });
  return [putIfAbsent({ table: "local", item: row, onConflict: "fail" }), audit({ session_id: conversation.container_id, input_id })];
}

/** 会話へ対処を頼んだ失敗。by は頼んだ会話の役（会話の行がもう無ければ無い） */
type AskedFailure = { repo: string; name: string; reason: string | null; at: string; by?: Triager };

/**
 * そのキューの失敗のうち、会話へ対処を頼んだものと、頼んだ時刻と会話の役。画面は、期限まで人に出さない。
 * 会話へ渡らなかった文（取り下げた・渡せなかった）は頼んだことにしない
 */
export function askedFailures(containerId: string, stops: readonly QueueStop[], inputs: readonly LocalInputRow[], sessions: readonly LocalSessionRow[]): AskedFailure[] {
  return stops.flatMap((fact) => {
    const last = inputs.filter((input) => isFailureAsk(input, containerId, fact) && isDeliverable(input)).reduce<LocalInputRow | null>((found, input) => (found === null || input.created_at > found.created_at ? input : found), null);
    if (last === null) return [];
    const role = sessions.find((row) => row.container_id === containerId && row.session_id === last.session_id && (row.agent_id ?? null) === null)?.role;
    return [{ repo: fact.repo, name: fact.name, reason: fact.reason, at: last.created_at, ...(role === "butler" || role === "organizer" ? { by: role } : {}) }];
  });
}

/** 要約値が指す、今キューにある失敗。無ければ null */
export const failureOfDigest = (queue: SessionQueue, digest: string, nowMs: number): QueueStop | null => queueStops(queue, nowMs).find((fact) => failureDigest(fact) === digest) ?? null;

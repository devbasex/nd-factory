import { againAskFixText, autoAskFixText, failureReasonText, failureStage, handOverText, isAskAbout, isAskFixFor, isEscalated, type QueueFailureFact, queueFailures, type QueueStop, queueStops, raiseAskFixText, UNHANDLED_TODO } from "@nd-factory/contracts/queue-failures";
import { currentConversationOf, type EscalatedFailure, FAILURE_TEXT_MAX, type FailureAsk, type InputOrigin, localInputCodec, type LocalInputRow, type LocalRole, type SessionContainerRow, type SessionQueue } from "@nd-factory/contracts/rows/local";
import { TRIAGE_WINDOW_MS } from "@nd-factory/contracts/rows/decisions";
import type { Triager } from "@nd-factory/contracts/triage";
import type { Disconnection } from "@nd-factory/contracts/triage-window";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { type Id, newId } from "@nd-factory/core/ids";
import { sha256Hex } from "../machines/rows.ts";
import { expiryOf } from "./held-inputs.ts";
import { isExpired, type ListedSessionRow } from "./rows.ts";

// キューの失敗を、人に聞かずにそのセッションのバトラー（いなければオーガナイザー）の会話へ対処を頼む（#1084・#1507・#1656。docs/nd-factory/detail/decisions.md の「キューの失敗を会話へ自動で頼む」）。
// nd ランタイムが失敗を載せたキューを送ってきたときと、段の期限を過ぎたときに、会話への文（「会話に対処を頼む」と同じ文の後ろに、人へ回すコマンドを添えたもの）を作り、
// nd ランタイムがいつもの経路で会話へ渡す。期限を過ぎたら同じ会話へ頼み直し、バトラーならオーガナイザーへ上げ、段を尽くしたら人へ回した印（unhandled）を書く。
// 頼んだことの記録は、その会話への文の行と操作の記録の 1 行だけ。同じ失敗（実行と理由の組）かは、文の対処の依頼の部分が同じかで見分け、その数で段を決める

/** 自動で頼むときに一緒に書く、操作の記録の 1 行を作る */
export type AskAudit = (targetIds: Readonly<Record<string, unknown>>) => TransactItem;

/** その会話への文が、この文での頼みか（失敗の対処の依頼と、オーガナイザーが先に捌く依頼） */
export const isAskFor = (input: LocalInputRow, containerId: string, text: string): boolean => input.container_id === containerId && input.origin === "ask_conversation" && input.question_id === null && input.answers[0] === text;

/**
 * 対処を頼める会話。動いているセッションのコンテナの、その役の会話（既定は人が話す会話）のうちの今の会話（決め方は currentConversationOf で、フロントと同じ）。無ければ null。
 * バトラーの会話は role に butler を渡して引く
 */
export function conversationOf(container: SessionContainerRow, sessions: readonly ListedSessionRow[], nowMs: number, role: LocalRole = "organizer"): ListedSessionRow | null {
  return container.state === "running" ? talkOf(container, sessions, nowMs, role) : null;
}

/** セッションの、その役の今の会話。止まっている間と再開の途中も引く（再開すると、同じ会話が続く） */
export function talkOf(container: Pick<SessionContainerRow, "session_id">, sessions: readonly ListedSessionRow[], nowMs: number, role: LocalRole = "organizer"): ListedSessionRow | null {
  return currentConversationOf(sessions.filter((row) => row.container_id === container.session_id && row.role === role && (row.agent_id ?? null) === null && !isExpired(row.expire_at, nowMs)));
}

/** 終わった会話を、捌く者がいないと数えるまでの長さ（ミリ秒）。中継が会話を切り替える短い間を取り違えないよう、長くて 70 秒のハートビートが 1 回は届く長さにする */
const TRIAGER_GONE_AFTER_MS = 2 * 60_000;

/**
 * 依頼と失敗を捌くよう頼める会話。終わって 2 分たった会話は、いないものとする（#3869）。
 * 再開したセッションには前の会話の行が終わったまま残るので、再開からも 2 分待ち、新しい会話が届く前にいないと数えない
 */
export function triagerConversationOf(container: SessionContainerRow, sessions: readonly ListedSessionRow[], nowMs: number, role: Triager): ListedSessionRow | null {
  const conversation = conversationOf(container, sessions, nowMs, role);
  if (conversation?.state?.kind !== "ended") return conversation;
  const goneSinceMs = Math.max(Date.parse(conversation.state.at), Date.parse(container.resumed_at ?? container.created_at));
  return nowMs - goneSinceMs < TRIAGER_GONE_AFTER_MS ? conversation : null;
}

/**
 * 頼む先。バトラーの会話があればバトラー、無くオーガナイザーの会話があればオーガナイザー、どちらも無ければ null。
 * バトラーの端末が閉じられない選択画面（許可・信頼の確認など）で止まっている間は、バトラーがいないものとする（#1473）
 */
export function triagerOf(container: SessionContainerRow, sessions: readonly ListedSessionRow[], nowMs: number): Triager | null {
  const butler = triagerConversationOf(container, sessions, nowMs, "butler");
  if (butler !== null && butler.state?.terminal_waiting !== true) return "butler";
  return triagerConversationOf(container, sessions, nowMs, "organizer") === null ? null : "organizer";
}

/** 失敗の要約値。頼む文に書き、捌く者が人へ回すときに失敗を指す */
const failureDigest = ({ repo, name, reason }: Pick<QueueFailureFact, "repo" | "name" | "reason">): string => sha256Hex(JSON.stringify([repo, name, reason]));

/** 失敗への対処の依頼の文の行か。理由まで同じもの */
const isFailureAsk = (input: LocalInputRow, containerId: string, fact: QueueFailureFact): boolean => input.container_id === containerId && input.origin === "ask_conversation" && input.question_id === null && isAskFixFor(input.answers[0] ?? "", fact);

/** 会話へ渡らなかった文（取り下げた・渡せなかった）でないか */
const isDeliverable = (input: LocalInputRow): boolean => input.state !== "withdrawn" && input.state !== "failed";

/**
 * 失敗を頼む会話。同じ Issue か項目を前に頼んだ会話が残っていれば、1 つの失敗を 2 つの会話へ頼まないよう、同じ会話へ頼む。
 * 無ければ、レフェリーが直せずに上げたものはオーガナイザー（#1330）、ほかはバトラーへ頼み、その会話が無ければもう一方へ頼む
 */
function askTargetOf(fact: QueueStop, container: SessionContainerRow, sessions: readonly ListedSessionRow[], inputs: readonly LocalInputRow[], nowMs: number): { readonly conversation: ListedSessionRow; readonly triager: Triager } | null {
  const triager = triagerOf(container, sessions, nowMs);
  if (triager === null) return null;
  const organizer = triagerConversationOf(container, sessions, nowMs, "organizer");
  const butler = triager === "butler" ? triagerConversationOf(container, sessions, nowMs, "butler") : null;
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
  readonly sessions: readonly ListedSessionRow[];
  readonly inputs: readonly LocalInputRow[];
  readonly clock: Clock;
  readonly audit: AskAudit;
  // この PC の接続が切れていた間
  readonly disconnections: readonly Disconnection[];
};

/** 早い方の時刻 */
const earlierOf = (a: string | null, b: string): string => (a === null || b < a ? b : a);

/** 頼んだ結果。writes は会話への文の行と操作の記録の行、marks は捌かれなかった失敗の、人へ回した印。due は次に段の期限を見る時刻（無ければ null） */
export type AutoAsks = { readonly writes: TransactItem[]; readonly marks: EscalatedFailure[]; readonly due: string | null };

/**
 * キューの失敗ごとに段を決め（failureStage）、今頼む段のものを会話へ頼む。期限の中のものは頼まず、その期限を due に入れる。
 * 段を尽くしたものと、PC の接続が長く切れていて捌けなかったものは、人へ回した印を作る。捌く会話が無いもの（orphan）は頼まない（フロントがセッションごとに再開を案内する）。
 * 見張りはハートビートのたびに行うが、キューの行を読むのは due を過ぎたときだけ
 */
export function autoAskWrites({ machineId, container, queue, sessions, inputs, clock, audit, disconnections }: AskInput): AutoAsks {
  const nowMs = clock.epochMs();
  const now = clock.iso();
  const triager = triagerOf(container, sessions, nowMs);
  const organizer = triagerConversationOf(container, sessions, nowMs, "organizer");
  const sends = new Map<string, ListedSessionRow>();
  const marks: EscalatedFailure[] = [];
  let due: string | null = null;
  for (const fact of queueFailures(queue, nowMs)) {
    if (isDismissed(container, fact)) continue;
    const { asks, last } = asksOf(container.session_id, fact, inputs, sessions);
    const mark = (container.escalated_failures ?? []).find((e) => e.repo === fact.repo && e.name === fact.name && e.reason === fact.reason && isEscalated(fact.since, e.at));
    const stage = failureStage({ owner: fact.owner, since: fact.since, triager, organizer: organizer !== null, asks, escalatedAt: mark?.at ?? null, disconnections }, nowMs);
    if (stage.kind === "held") due = earlierOf(due, stage.holder.until);
    // 捌く会話が無い間は、会話ができたらすぐ頼めるよう、期限を過ぎたままにしてハートビートのたびに見る（届いた時刻で止め、行を書き直さない）
    if (stage.kind === "orphan") due = earlierOf(due, fact.since ?? now);
    if (stage.kind === "unhandled" || stage.kind === "disconnected") marks.push(unhandledMark(stage.kind, fact, asks, now));
    if (stage.kind !== "ask") continue;
    const digest = failureDigest(fact);
    const target = stage.to === "organizer" ? (organizer === null ? null : { conversation: organizer, triager: "organizer" as const }) : askTargetOf(fact, container, sessions, inputs, nowMs);
    if (target === null) continue;
    const text =
      stage.to === "first" ? autoAskFixText(fact, digest, target.triager) : stage.to === "again" ? againAskFixText(fact, digest, target.triager, Math.floor((nowMs - Date.parse(asks.at(-1)?.at ?? now)) / 60_000)) : raiseAskFixText(fact, digest, asks);
    sends.set(text, target.conversation);
    // 上げたら、前に頼んだ会話（バトラー）へ手を止める知らせを送り、1 つの失敗を 2 つの会話が並んで直さないようにする
    const before = stage.to === "organizer" ? sessions.find((row) => row.session_id === last && row.session_id !== target.conversation.session_id) : undefined;
    if (before !== undefined) sends.set(handOverText(fact), before);
    due = earlierOf(due, new Date(nowMs + TRIAGE_WINDOW_MS[target.triager]).toISOString());
  }
  return { writes: [...sends].flatMap(([text, conversation]) => askConversationWrites({ machineId, conversation, text, clock, audit })), marks, due };
}

/** 捌かれなかった失敗の、人へ回した印。kind は、段を尽くしたか、PC の接続が長く切れていたか。理由は失敗の理由、人がすることは決まった文、経過は頼んだ順 */
function unhandledMark(kind: "unhandled" | "disconnected", fact: QueueStop, asks: readonly FailureAsk[], at: string): EscalatedFailure {
  return { repo: fact.repo, name: fact.name, reason: fact.reason, why: [...failureReasonText(fact.reason)].slice(0, FAILURE_TEXT_MAX).join(""), todo: UNHANDLED_TODO, at, kind, asks: [...asks] };
}

type MessageOf = { readonly machineId: Id<"mch">; readonly conversation: ListedSessionRow; readonly text: string; readonly clock: Clock; readonly audit?: AskAudit };

/** 会話へ仕組みが組んだ文（出所の既定は ask_conversation）を送る、会話への文の行と操作の記録の行 */
export const askConversationWrites = ({ origin = "ask_conversation", ...message }: MessageOf & { readonly origin?: InputOrigin }): TransactItem[] => messageWrites({ ...message, columns: { origin } });

/** 会話への文の行と操作の記録の行。audit を省くと、文の行だけを返す（呼び手の操作の記録が残る、本人の操作から送る文）。columns は、仕組みが組んだ文なら出所、別のセッションの文なら送り元、人の文なら持ち主の呼び名 */
export function messageWrites({ machineId, conversation, text, columns, clock, audit }: MessageOf & { readonly columns: Pick<LocalInputRow, "origin" | "from_session" | "owner_name"> }): TransactItem[] {
  const input_id = newId("inp", clock);
  const row = rowToCreate(localInputCodec, {
    version: 1,
    machine_id: machineId,
    input_id,
    container_id: conversation.container_id,
    session_id: conversation.session_id,
    question_id: null,
    answers: [text],
    ...columns,
    state: "pending",
    created_at: clock.iso(),
    ...expiryOf({ question_id: null, ...columns }, clock.epochMs()),
  });
  return [putIfAbsent({ table: "local", item: row, onConflict: "fail" }), ...(audit === undefined ? [] : [audit({ session_id: conversation.container_id, input_id })])];
}

/**
 * 同じ失敗へ会話へ頼んだ時刻と役の並び（頼んだ順）と、最後に頼んだ会話の ID。会話へ渡らなかった文（取り下げた・渡せなかった）は頼んだことにしない。
 * 役は、会話の行がもう無ければ無い
 */
function asksOf(containerId: string, fact: QueueFailureFact, inputs: readonly LocalInputRow[], sessions: readonly ListedSessionRow[]): { readonly asks: FailureAsk[]; readonly last: string | null } {
  const found = inputs.filter((input) => isFailureAsk(input, containerId, fact) && isDeliverable(input)).toSorted((a, b) => a.created_at.localeCompare(b.created_at));
  const asks = found.map((input): FailureAsk => {
    const role = sessions.find((row) => row.container_id === containerId && row.session_id === input.session_id && (row.agent_id ?? null) === null)?.role;
    return { at: input.created_at, ...(role === "butler" || role === "organizer" ? { by: role } : {}) };
  });
  return { asks, last: found.at(-1)?.session_id ?? null };
}

/** 会話へ対処を頼んだ失敗と、頼んだ時刻と役の並び。フロントは同じ failureStage で段を決め、受け持つ者がいる間は人に出さない */
export function askedFailures(containerId: string, stops: readonly QueueStop[], inputs: readonly LocalInputRow[], sessions: readonly ListedSessionRow[]): { repo: string; name: string; reason: string | null; asks: FailureAsk[] }[] {
  return stops.flatMap((fact) => {
    const { asks } = asksOf(containerId, fact, inputs, sessions);
    return asks.length === 0 ? [] : [{ repo: fact.repo, name: fact.name, reason: fact.reason, asks }];
  });
}

/** 要約値が指す、今キューにある失敗。無ければ null */
export const failureOfDigest = (queue: SessionQueue, digest: string, nowMs: number): QueueStop | null => queueStops(queue, nowMs).find((fact) => failureDigest(fact) === digest) ?? null;

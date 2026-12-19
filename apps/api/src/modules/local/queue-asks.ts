import { askFixText, type QueueFailureFact, queueFailures } from "@nd-factory/contracts/queue-failures";
import { localInputCodec, type LocalInputRow, type LocalRole, type LocalSessionRow, type SessionContainerRow, type SessionQueue } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { type Id, newId } from "@nd-factory/core/ids";
import { INPUT_TTL_SECONDS } from "./inputs.ts";
import { isExpired } from "./rows.ts";

// キューの失敗を、人に聞かずにそのセッションの会話へ対処を頼む（#1084。docs/nd-factory/detail/decisions.md の「キューの失敗を会話へ自動で頼む」）。
// nd ランタイムが失敗を載せたキューを送ってきたときに、会話への文（「会話に対処を頼む」と同じ文と出所）を作り、nd ランタイムがいつもの経路で会話へ渡す。
// 頼んだことの記録は、その会話への文の行と操作の記録の 1 行だけで、新しい欄は持たない。同じ失敗（実行と理由の組）かは、文が同じかで見分ける

/** 自動で頼むときに一緒に書く、操作の記録の 1 行を作る */
export type AskAudit = (targetIds: Readonly<Record<string, unknown>>) => TransactItem;

/** その会話への文が、この文での頼みか（失敗の対処の依頼と、オーガナイザーが先に捌く依頼） */
export const isAskFor = (input: LocalInputRow, containerId: string, text: string): boolean => input.container_id === containerId && input.origin === "ask_conversation" && input.question_id === null && input.answers[0] === text;

/**
 * 対処を頼める会話。動いているセッションのコンテナの、その役の会話（既定は人が話す会話）のうち最も新しく始まったもの。無ければ null。
 * セクレタリーの会話は role に secretary を渡して引く
 */
export function conversationOf(container: SessionContainerRow, sessions: readonly LocalSessionRow[], nowMs: number, role: LocalRole = "organizer"): LocalSessionRow | null {
  if (container.state !== "running") return null;
  const found = sessions.filter((row) => row.container_id === container.session_id && row.role === role && (row.agent_id ?? null) === null && !isExpired(row.expire_at, nowMs));
  return found.reduce<LocalSessionRow | null>((last, row) => (last === null || row.started_at > last.started_at ? row : last), null);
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
  const failures = queueFailures(queue).filter((fact) => !isDismissed(container, fact));
  if (failures.length === 0) return [];
  const nowMs = clock.epochMs();
  const conversation = conversationOf(container, sessions, nowMs);
  if (conversation === null) return [];
  const texts = [...new Set(failures.map(askFixText))].filter((text) => !inputs.some((input) => isAskFor(input, container.session_id, text)));
  return texts.flatMap((text) => askConversationWrites({ machineId, conversation, text, clock, audit }));
}

/** 会話へ仕組みが組んだ文（出所 ask_conversation）を送る、会話への文の行と操作の記録の行 */
export function askConversationWrites({ machineId, conversation, text, clock, audit }: { readonly machineId: Id<"mch">; readonly conversation: LocalSessionRow; readonly text: string; readonly clock: Clock; readonly audit: AskAudit }): TransactItem[] {
  const input_id = newId("inp", clock);
  const row = rowToCreate(localInputCodec, {
    version: 1,
    machine_id: machineId,
    input_id,
    container_id: conversation.container_id,
    session_id: conversation.session_id,
    question_id: null,
    answers: [text],
    origin: "ask_conversation",
    state: "pending",
    created_at: clock.iso(),
    expire_at: Math.floor(clock.epochMs() / 1000) + INPUT_TTL_SECONDS,
  });
  return [putIfAbsent({ table: "local", item: row, onConflict: "fail" }), audit({ session_id: conversation.container_id, input_id })];
}

/**
 * そのキューの失敗のうち、会話へ対処を頼んだものと頼んだ時刻。画面は、頼んだ後に同じ理由でまた止まったものだけを人に出す。
 * 会話へ渡らなかった文（取り下げた・渡せなかった）は頼んだことにしない（その失敗は人に出る）
 */
export function askedFailures(containerId: string, queue: SessionQueue, inputs: readonly LocalInputRow[]): { repo: string; name: string; reason: string | null; at: string }[] {
  return queueFailures(queue).flatMap((fact) => {
    const text = askFixText(fact);
    const asked = inputs.filter((input) => isAskFor(input, containerId, text) && input.state !== "withdrawn" && input.state !== "failed").reduce<string | null>((last, input) => (last === null || input.created_at > last ? input.created_at : last), null);
    return asked === null ? [] : [{ repo: fact.repo, name: fact.name, reason: fact.reason, at: asked }];
  });
}

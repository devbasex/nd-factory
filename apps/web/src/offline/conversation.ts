import type { CacheStore } from "./cache-store.ts";
import type { GuardedTx, Owner } from "./guarded-commit.ts";
import { prepareGuard } from "./guarded-commit.ts";
import type { DeviceDb } from "./db.ts";

// 会話の写し（organizer-messages）の行の扱い。写しの値は organizer_messages.list の行の並び（画面の読み出しが置く形）で、
// キャッシュして送る投稿は、送る列に置いた件の答えの ID（answer_tag）を持つ行として末尾に先映しする（#28 の Task 12）。
// キャッシュして送る取り下げは、取り下げる項目の行に取り下げた時刻（withdrawn_at）を付けて先映しする。
// 送る列・そろえ方・画面が同じ関数で行を読み書きし、写しの形を 1 か所にする

export const CREATE = "organizer_messages.create";
export const WITHDRAW = "organizer_messages.withdraw";

// 会話の行の項目のうち、端末が読み書きするもの。message_id はサーバーの項目の ID、answer_tag は端末の件の答えの ID
export type ConversationRow = { message_id?: string | null; answer_tag?: string; [key: string]: unknown };

/** 写しの値から会話の行を取り出す。並びでなければ null */
export function conversationRows(value: unknown): ConversationRow[] | null {
  return Array.isArray(value) ? (value as ConversationRow[]) : null;
}

// 先映しする行の元。送る列の件の入力欄の値と押した時刻と、会話とプロジェクトの ID。
// 行がプロジェクトの ID を持たないと、写しのプロジェクトのタグが空になり、見る権限を失っても写しが消えない
type Projection = {
  answerTag: string;
  organizerId: string;
  projectId: string | null;
  input: unknown;
  pressedAt: number;
  sentItemId?: string;
};

/**
 * 会話の行の並びに、送る列の投稿を重ねる。同じ答えの ID の行があればそのまま、成功が返した ID の行がサーバーの行にあれば
 * その行に答えの ID を付け、どちらも無ければ端末だけの行を末尾に足す
 * @internal
 */
export function overlayConversation(rows: readonly ConversationRow[], p: Projection): ConversationRow[] {
  if (rows.some((r) => r.answer_tag === p.answerTag)) return [...rows];
  if (p.sentItemId !== undefined && rows.some((r) => r.message_id === p.sentItemId)) {
    return rows.map((r) => (r.message_id === p.sentItemId ? { ...r, answer_tag: p.answerTag } : r));
  }
  const input = (p.input ?? {}) as { kind?: unknown; body?: unknown };
  return [
    ...rows,
    {
      message_id: p.sentItemId ?? null,
      answer_tag: p.answerTag,
      organizer_id: p.organizerId,
      ...(p.projectId === null ? {} : { project_id: p.projectId }),
      kind: typeof input.kind === "string" ? input.kind : "instruction",
      body: typeof input.body === "string" ? input.body : "",
      created_at: new Date(p.pressedAt).toISOString(),
      delivered_at: null,
      withdrawn_at: null,
    },
  ];
}

/** 取り下げる項目の行に、取り下げた時刻を付ける */
export function overlayWithdrawal(rows: readonly ConversationRow[], messageId: string, pressedAt: number): ConversationRow[] {
  const at = new Date(pressedAt).toISOString();
  return rows.map((r) => (r.message_id === messageId && (r["withdrawn_at"] ?? null) === null ? { ...r, withdrawn_at: at } : r));
}

/** 会話の行の並びで、その項目が取り下げ済みか */
export function withdrawnRow(value: unknown, messageId: string): boolean {
  const row = conversationRows(value)?.find((r) => r.message_id === messageId);
  return (row?.["withdrawn_at"] ?? null) !== null;
}

// 送る列の件のうち、会話の写しへの先映しに使う項目
type QueuedItem = {
  operation: string;
  targetId: string;
  projectId: string | null;
  input: unknown;
  item?: Record<string, unknown>;
  sentItemId?: string;
};

/** 件が重なる会話の ID。投稿は件の対象、取り下げはアイテムの organizer_id。会話の項目の件でなければ null */
export function conversationIdOf(q: QueuedItem): string | null {
  if (q.operation === CREATE) return q.targetId;
  const id = q.operation === WITHDRAW ? q.item?.["organizer_id"] : undefined;
  return typeof id === "string" ? id : null;
}

/** 会話の行の並びに、送る列の件（投稿か取り下げ）を 1 つ重ねる。取り下げの件の対象は、取り下げる項目の ID */
export function overlayQueuedItem(
  rows: readonly ConversationRow[],
  q: QueuedItem & { answerTag: string; pressedAt: number },
): ConversationRow[] {
  if (q.operation === WITHDRAW) return overlayWithdrawal(rows, q.targetId, q.pressedAt);
  return overlayConversation(rows, {
    answerTag: q.answerTag,
    organizerId: q.targetId,
    projectId: q.projectId,
    input: q.input,
    pressedAt: q.pressedAt,
    ...(q.sentItemId === undefined ? {} : { sentItemId: q.sentItemId }),
  });
}

/** 端末だけの行（送る列から取り下げて消した件）を、写しの並びから外す */
export function withoutAnswer(rows: readonly ConversationRow[], answerTag: string): ConversationRow[] {
  return rows.filter((r) => r.answer_tag !== answerTag || (typeof r.message_id === "string" && r.message_id !== ""));
}

type Write = (tx: GuardedTx) => Promise<boolean>;

/**
 * 会話の写しを読み、change で変えた並びを書く書き込みを返す。端末で書き換えただけで受け取っていないので、受け取った時刻と
 * 番号は変えない（変えると、受け取ってから 14 日の期限が操作のたびに延びる）。写しが無いか、変えた並びが同じなら、読んだときのままかだけを
 * 確かめる書き込みを返す。持ち主の照合が外れたか、復号できない写しなら null（呼び出し元は写しに触れずに続ける）
 */
export async function prepareConversationWrite(
  d: { db: DeviceDb; cache: CacheStore },
  owner: Owner,
  organizerId: string,
  change: (rows: ConversationRow[]) => ConversationRow[],
): Promise<Write | null> {
  const guard = await prepareGuard(d.db, owner);
  if (guard === null) return null;
  const { found, unreadable, unchanged } = await d.cache.readGuarded(guard, "organizer-messages", organizerId);
  if (unreadable) return null;
  const rows = found === null ? null : conversationRows(found.value);
  if (found === null || rows === null) return unchanged;
  const { fetchSeq, receivedAt } = found;
  const replace = await d.cache.prepareReplace(guard, "organizer-messages", organizerId, change(rows), fetchSeq, receivedAt);
  if (replace === null) return unchanged;
  return async (tx) => (await unchanged(tx)) && (await replace(tx));
}

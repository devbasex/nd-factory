import type { CacheStore } from "./cache-store.ts";
import type { GuardedTx, Owner } from "./guarded-commit.ts";
import { prepareGuard } from "./guarded-commit.ts";
import type { DeviceDb } from "./db.ts";

// 会話の写し（organizer-messages）の行の扱い。写しの値は organizer_messages.list の行の並び（画面の読み出しが置く形）で、
// キャッシュして送る投稿は、送る列に置いた件の答えの ID（answer_tag）を持つ行として末尾に先映しする（#28 の Task 12）。
// 送る列・そろえ方・画面が同じ関数で行を読み書きし、写しの形を 1 か所にする

export const CREATE = "organizer_messages.create";
export const WITHDRAW = "organizer_messages.withdraw";

// 会話の行の項目のうち、端末が読み書きするもの。message_id はサーバーの項目の ID、answer_tag は端末の件の答えの ID
export type ConversationRow = { message_id?: string | null; answer_tag?: string; [key: string]: unknown };

/** 写しの値から会話の行を取り出す。並びでなければ null */
export function conversationRows(value: unknown): ConversationRow[] | null {
  return Array.isArray(value) ? (value as ConversationRow[]) : null;
}

// 先映しする行の元。送る列の件の入力欄の値と押した時刻
export type Projection = { answerTag: string; input: unknown; pressedAt: number; sentItemId?: string };

/**
 * 会話の行の並びに、送る列の投稿を重ねる。同じ答えの ID の行があればそのまま、成功が返した ID の行がサーバーの行にあれば
 * その行に答えの ID を付け、どちらも無ければ端末だけの行を末尾に足す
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
      kind: typeof input.kind === "string" ? input.kind : "instruction",
      body: typeof input.body === "string" ? input.body : "",
      created_at: new Date(p.pressedAt).toISOString(),
      delivered_at: null,
      withdrawn_at: null,
    },
  ];
}

/** 端末だけの行（送る列から取り下げて消した件）を、写しの並びから外す */
export function withoutAnswer(rows: readonly ConversationRow[], answerTag: string): ConversationRow[] {
  return rows.filter((r) => r.answer_tag !== answerTag || (typeof r.message_id === "string" && r.message_id !== ""));
}

type Write = (tx: GuardedTx) => Promise<boolean>;

/**
 * 会話の写しを読み、change で変えた並びを書く書き込みを返す。写しが無いか、変えた並びが同じなら、読んだときのままかだけを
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
  const replace = await d.cache.prepareReplace(guard, "organizer-messages", organizerId, change(rows), found.fetchSeq);
  if (replace === null) return unchanged;
  return async (tx) => (await unchanged(tx)) && (await replace(tx));
}

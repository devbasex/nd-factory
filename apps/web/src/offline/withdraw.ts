import { conversationRows, overlayWithdrawal, prepareConversationWrite, WITHDRAW } from "./conversation.ts";
import { type Owner, sameRow } from "./guarded-commit.ts";
import { buildItem } from "./item-build.ts";
import type { OutboxItem } from "./outbox.ts";
import type { SendDeps } from "./send-round.ts";

// 送る列の件と、会話へ投稿した項目の取り下げ（#12 の設計書の「確定待ちの取り下げ」）

export type Conversation = { organizerId: string; projectId: string };

export type WithdrawResult = "removed" | "held" | "enqueued" | "unconfirmed";

// 会話の項目の取り下げのアイテムを、共通の組み立てで組む。組めなければ null
export function withdrawDraft(d: SendDeps, itemId: string, organizerId: string, projectId: string | null, reason?: string) {
  const built = buildItem(
    {
      operation: WITHDRAW,
      fields: reason === undefined ? {} : { reason },
      ids: { message_id: itemId, organizer_id: organizerId },
    },
    { clock: d.clock, ops: d.ops },
  );
  if (!built.ok) {
    d.log.warn("取り下げのアイテムを組めなかった", { operation: WITHDRAW });
    return null;
  }
  const { item, localId, idempotencyKey } = built;
  return { operation: WITHDRAW, targetId: itemId, projectId, input: reason === undefined ? {} : { reason }, item, localId, idempotencyKey };
}

async function sentId(d: SendDeps, answerTag: string, conversation: Conversation): Promise<string | null> {
  const found = await d.cache.read("organizer-messages", conversation.organizerId);
  const id = conversationRows(found?.value)?.find((r) => r.answer_tag === answerTag)?.message_id;
  return typeof id === "string" ? id : null;
}

// 成功を受けたが写しへ反映できていない件。受けた項目の ID で取り下げを足し、同じトランザクションで件を消す。
// 件が読んだ後に変わっていれば retry を返す
async function withdrawSent(
  d: SendDeps,
  owner: Owner,
  { item, held }: { item: OutboxItem; held: boolean },
  sentItemId: string,
  reason: string | undefined,
): Promise<WithdrawResult | "retry"> {
  const draft = withdrawDraft(d, sentItemId, item.targetId, item.projectId, reason ?? item.withdrawReason);
  if (draft === null) {
    // 取り下げのアイテムを組めなければ、元の件を保留の件にして利用者に出す
    const kept = held || (await d.outbox.takeBack(item, { kind: "hold", reason: "unknown-result" }));
    return kept ? "held" : "retry";
  }
  const store = held ? "held" : "outbox";
  const changed = new Error("取り下げる件が読んだ後に変わった");
  try {
    await d.outbox.enqueue(owner, draft, async (tx) => {
      const row = await tx.objectStore(store).get(item.answerTag);
      if (!sameRow(row, item.iv)) throw changed;
      await tx.objectStore(store).delete(item.answerTag);
      return true;
    });
  } catch (error) {
    if (error === changed) return "retry";
    throw error;
  }
  return "enqueued";
}

// 成功を受けていない送る列の件を、消すか保留へ移す。件が読んだ後に変わっていれば retry を返す
async function takeBackQueued(d: SendDeps, item: OutboxItem, reason: string | undefined): Promise<WithdrawResult | "retry"> {
  const outcome = item.sendStarted
    ? { kind: "hold" as const, reason: "unknown-result" as const }
    : { kind: "remove" as const };
  // 送信中の件は、取り下げの求めと理由を元の件に保存する。投稿の成功の後に、この理由で取り下げの件を組む
  const change = item.sendStarted && reason !== undefined ? { withdrawReason: reason } : undefined;
  if (!(await d.outbox.takeBack(item, outcome, change))) return "retry";
  return item.sendStarted ? "held" : "removed";
}

// 送る列にも保留にも無い件。会話の写しから項目の ID を引いて、取り下げを足す
async function withdrawPosted(
  d: SendDeps,
  owner: Owner,
  answerTag: string,
  conversation: Conversation,
  reason: string | undefined,
): Promise<WithdrawResult> {
  const { organizerId, projectId } = conversation;
  const itemId = await sentId(d, answerTag, conversation);
  if (itemId === null) return "unconfirmed";
  const draft = withdrawDraft(d, itemId, organizerId, projectId, reason);
  if (draft === null) return "unconfirmed";
  // 件を足すのと同じトランザクションで、会話の写しの項目に取り下げを先映しする
  const write = await prepareConversationWrite(d, owner, organizerId, (rows) => overlayWithdrawal(rows, itemId, d.clock.epochMs()));
  await d.outbox.enqueue(
    owner,
    draft,
    write === null
      ? undefined
      : async (tx) => {
          await write(tx);
          return true;
        },
  );
  return "enqueued";
}

export async function withdraw(
  d: SendDeps,
  owner: Owner,
  answerTag: string,
  conversation: Conversation | undefined,
  reason: string | undefined,
): Promise<WithdrawResult> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const found = await d.outbox.find(answerTag);
    if (found === null) break;
    const { item, held } = found;
    if (item.sentItemId === undefined && held) return "held";
    const result =
      item.sentItemId === undefined
        ? await takeBackQueued(d, item, reason)
        : await withdrawSent(d, owner, found, item.sentItemId, reason);
    if (result !== "retry") return result;
  }
  return conversation === undefined ? "unconfirmed" : withdrawPosted(d, owner, answerTag, conversation, reason);
}

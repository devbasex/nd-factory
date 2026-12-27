import { conversationRows } from "./conversation.ts";
import { commitGuarded, type GuardedTx, type Owner, prepareGuard, sameRow } from "./guarded-commit.ts";
import { type OutboxItem, SessionChangedError } from "./outbox.ts";
import type { Round, SendDeps } from "./send-round.ts";
import { withdrawDraft } from "./withdraw.ts";

// 送信の成功を、送る列の件と会話の写しと待機の期限へ反映する（#12 の設計書の「段 2 の結果ごとの扱い」）

type Write = (tx: GuardedTx) => Promise<boolean>;

// 投稿の成功。itemId は成功が返した項目の ID、waitSeen は送る前に見た待機の行
type Sent = { round: Round; item: OutboxItem; itemId: string; waitSeen: Uint8Array | null };

// 会話の写しの先映しした項目に、成功の項目の ID を書く。写しか先映しした項目が無くても、写しが読んだときのままかを
// 書き込みの中で確かめる。読んだ後に別のタブの読み直しが先映しを書いていれば、照合が外れて読み直す。
// 写しの行を確かめられなかった（復号できない行を消せなかった・消した後も復号できない）ときは "unconfirmed" を返す。
// 呼び出し元は件を消さずに読み直し、最後まで確かめられなければ返った ID を件に書いて送る列に残す
async function sentIdWrite(d: SendDeps, owner: Owner, item: OutboxItem, itemId: string): Promise<Write | "unconfirmed"> {
  const guard = await prepareGuard(d.db, owner);
  if (guard === null) return "unconfirmed";
  let { found, unreadable, unchanged } = await d.cache.readGuarded(guard, "organizer-messages", item.targetId);
  if (unreadable) {
    // 復号できない写しは、設計文書の「暗号化」のとおり写しをすべて消す。フロントは写しが無いので読み直す。
    // 消した後の行（無いこと）か、別のタブが置き換えた行を読み直し、その照合を書き込みに使う。
    // stale（同じセッションで見られる対象の記録が替わったときも含む）なら、写しに触れずに読んだ結果を捨てる
    if ((await d.cache.dropAll(guard, unchanged)) === "stale") return "unconfirmed";
    ({ found, unreadable, unchanged } = await d.cache.readGuarded(guard, "organizer-messages", item.targetId));
    if (unreadable) return "unconfirmed";
  }
  const rows = found === null ? null : conversationRows(found.value);
  if (found === null || rows === null || !rows.some((r) => r.answer_tag === item.answerTag)) return unchanged;
  const next = rows.map((r) => (r.answer_tag === item.answerTag ? { ...r, message_id: itemId } : r));
  // 端末で項目の ID を書くだけなので、受け取った時刻は変えない
  const { fetchSeq, receivedAt } = found;
  const replace = await d.cache.prepareReplace(guard, "organizer-messages", item.targetId, next, fetchSeq, receivedAt);
  if (replace === null) return unchanged;
  return async (tx: GuardedTx) => (await unchanged(tx)) && (await replace(tx));
}

// 取り下げで保留へ移った成功の件を消し、同じトランザクションで返った項目の取り下げを足す。
// item は送ったときに読んだ件で、保留の件がその取り下げで移った件（Outbox.withdrawnOf）のときだけ当てる。
// 保留の件が無いか別の件なら、何も変えずに changed を返す。取り下げのアイテムを組めないときも changed を返し、元の件は保留に残す
async function withdrawHeld(d: SendDeps, sent: Sent, conversation: Write | null): Promise<"done" | "stale" | "changed" | "session"> {
  const { round, item, itemId, waitSeen } = sent;
  // 取り下げは暗号文のまま移すので iv は送ったときのまま。理由を添えた取り下げは暗号化し直すので、その保留の行の iv を見る
  const withdrawn = await d.outbox.withdrawnOf(item);
  if (withdrawn === null) return "changed";
  const draft = withdrawDraft(d, itemId, item.targetId, item.projectId, withdrawn.reason);
  // 取り下げのアイテムを組めなければ、取り下げの件を置かずに元の件を保留の件のまま利用者に出す
  if (draft === null) return "changed";
  // 写しの照合が外れたら、enqueue の中で同じ写しのまま試し直さないよう、投げて抜ける
  const stale = new Error("会話の写しが読んだ後に変わった");
  const changed = new Error("保留の件が送ったときの件と違う");
  try {
    await d.outbox.enqueue(round.owner, draft, async (tx) => {
      const held = await tx.objectStore("held").get(item.answerTag);
      if (!sameRow(held, withdrawn.iv)) throw changed;
      if (conversation !== null && !(await conversation(tx))) throw stale;
      await tx.objectStore("held").delete(item.answerTag);
      await d.wait.clearIn(tx, waitSeen);
      return true;
    });
  } catch (error) {
    if (error === stale) return "stale";
    if (error === changed) return "changed";
    // セッションが替わったときは、何も変えずに回を止める。それ以外（保存の失敗）はそのまま投げる
    if (error instanceof SessionChangedError) return "session";
    throw error;
  }
  return "done";
}

// 保留の件の取り下げの結果を、回を続けてよいかに直す。保留の件が送ったときの件と違えば、送る列にも保留の件にも
// 無いときと同じに、待機だけを解く
async function heldSettled(d: SendDeps, sent: Sent, held: "done" | "changed" | "session" | "stale"): Promise<boolean> {
  if (held === "changed") return d.wait.clear(sent.round.owner, sent.waitSeen);
  return held === "done";
}

// 送る列の件を消すのと会話の写しと待機の解除を 1 度に書く。読んだ後に件が動いたか写しが変わっていれば retry を返す
async function removeCreated(d: SendDeps, sent: Sent, conversation: Write): Promise<boolean | "retry"> {
  const { round, item, waitSeen } = sent;
  const guard = await prepareGuard(d.db, round.owner);
  if (guard === null) return false;
  let retry = false;
  const result = await commitGuarded(guard, async (tx) => {
    const moved = (await tx.objectStore("outbox").get(item.answerTag)) === undefined;
    retry = moved || !(await conversation(tx));
    if (retry) return false;
    await tx.objectStore("outbox").delete(item.answerTag);
    await d.wait.clearIn(tx, waitSeen);
    return true;
  });
  if (result === "committed") return true;
  return retry ? "retry" : false;
}

// 件と写しを読み直して、投稿の成功を 1 回反映する。last はやり直しの最後の回
async function reflectCreated(d: SendDeps, sent: Sent, last: boolean): Promise<boolean | "retry"> {
  const { round, item, itemId, waitSeen } = sent;
  const found = await d.outbox.find(item.answerTag);
  if (found === null) return d.wait.clear(round.owner, waitSeen);
  // 保留の件は取り下げを ID で足すので、最後の回は写しへの ID の書き込みを諦めて取り下げの登録を優先する。
  // 送る列の件は、写しに先映しした項目が残る限り、最後の回も ID の書き込みと同じトランザクションでだけ消す
  const conversation = found.held && last ? null : await sentIdWrite(d, round.owner, item, itemId);
  // 写しを確かめられなければ件を消さずに読み直す。最後の回でもだめなら、noteSent が返った ID を件に書いて残す
  if (conversation === "unconfirmed") return "retry";
  // 送る列の件の conversation は null にならない
  if (!found.held && conversation !== null) return removeCreated(d, sent, conversation);
  // 保留から先へは移らないので、取り下げを足すのと同じトランザクションで保留の件を消す
  const held = await withdrawHeld(d, sent, conversation);
  return held === "stale" ? "retry" : heldSettled(d, sent, held);
}

// 写しの照合が外れ続けるか写しを確かめられなかったら、返った項目の ID を件に書いて送る列に残し、後続の件へ進む。
// 取り下げはこの ID で登録し、次の回は送り直さずにこの ID で写しへの反映だけをやり直す
async function noteSent(d: SendDeps, sent: Sent): Promise<boolean> {
  const { round, item, itemId, waitSeen } = sent;
  const clearWait = async (tx: GuardedTx) => {
    await d.wait.clearIn(tx, waitSeen);
    return true;
  };
  let seenIv = item.iv;
  // 送る列の件の iv が読んだときと違えば、同じ答えの ID で読み直して分け直す。読み直しは 1 回まで
  for (let pass = 0; pass < 2; pass += 1) {
    const noted = await d.outbox.noteSentItem(round.owner, item.answerTag, seenIv, itemId, clearWait);
    if (noted === "noted") return true;
    if (noted === "stale") return false;
    // missing は書く前に取り下げが保留へ移したか、別のタブが消した。changed は送る列の件が書き換わった
    const found = await d.outbox.find(item.answerTag);
    if (found === null) return d.wait.clear(round.owner, waitSeen);
    if (found.held) return heldSettled(d, sent, await withdrawHeld(d, sent, null));
    if (noted === "missing") return false;
    seenIv = found.item.iv;
  }
  // 読み直した後も書き換わっていたら、件も待機の行も変えずに段 2 を止める。次の回が送り直しか結果未確認を決める
  return false;
}

// 件を消すのと会話の写しと待機の解除を 1 度に書く。取り下げた後の成功なら、返った項目の取り下げを足す
export async function created(d: SendDeps, sent: Sent): Promise<boolean> {
  // 読んだ後に取り下げが保留へ移すことや、別のタブの読み直しで会話の写しが変わることがあるので、
  // 所属と写しは書き込みの中で確かめ、変わっていれば件と写しを読み直す
  const attempts = 3;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const settled = await reflectCreated(d, sent, attempt === attempts - 1);
    if (settled !== "retry") return settled;
  }
  return noteSent(d, sent);
}

// 成功した件を送る列（取り下げで移っていれば保留）から消すのと待機の解除を、セッションの照合と同じトランザクションで行う。
// 偽なら照合が外れたので、件も待機の行も変えていない
export async function removeSent(d: SendDeps, round: Round, item: OutboxItem, waitSeen: Uint8Array | null): Promise<boolean> {
  const guard = await prepareGuard(d.db, round.owner);
  if (guard === null) return false;
  const result = await commitGuarded(guard, async (tx) => {
    await d.outbox.removeIn(tx, item.answerTag);
    await d.wait.clearIn(tx, waitSeen);
    return true;
  });
  return result === "committed";
}

import { keepsAccessReason, type OperationDef } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import type { Clock } from "@nd-factory/core/clock";
import type { Logger } from "@nd-factory/core/log";
import type { ApiReply, ApiSender, SessionOwner } from "./api-transport.ts";
import type { CacheStore } from "./cache-store.ts";
import type { DeviceDb, HoldReason } from "./db.ts";
import { commitGuarded, type GuardedTx, type Owner, prepareGuard, sameRow } from "./guarded-commit.ts";
import { buildItem, rebuildLegacy } from "./item-build.ts";
import { CREATE, conversationRows, overlayWithdrawal, prepareConversationWrite, WITHDRAW, withdrawnRow } from "./conversation.ts";
import { missingChecks, type OperationClass, operationClassOf } from "./operation-classes.ts";
import { type Outbox, type OutboxItem, SessionChangedError } from "./outbox.ts";
import { checkDeadline, dateOf, readApiTime } from "./resend-time.ts";
import { holdDenied } from "./revocation.ts";
import { retryUntilFrom, type SendWait } from "./send-wait.ts";
import { withSigninLock } from "./quarantine.ts";

// そろえ方の段 2（送る列を送る）と取り下げ（#12 の設計書の「段 2 の結果ごとの扱い」「確定待ちの取り下げ」）

type Result = { status: number; reason: string };

type SendDecision =
  | { kind: "done" }
  | { kind: "reject"; hold: boolean; deny: boolean; result: Result }
  | { kind: "unknown"; deny: boolean; stop: boolean; result?: Result }
  | { kind: "retry"; rateLimited: boolean; unsent: boolean }
  | { kind: "auth" };

type Answered = Exclude<ApiReply, { kind: "aborted" }>;

type AbortReason = Extract<ApiReply, { kind: "aborted" }>["reason"];

type Refused = Extract<SendDecision, { kind: "reject" | "unknown" }>;

// 拒否か結果未確認の件を、保留へ移すか消すか
function refusedOutcome(decision: Refused) {
  if (decision.kind === "unknown") return { kind: "hold" as const, reason: "unknown-result" as const, result: decision.result };
  if (decision.hold) return { kind: "hold" as const, reason: "rejected" as const, result: decision.result };
  return { kind: "remove" as const };
}

/** @internal */
export function classifyResult(input: {
  cls: OperationClass;
  resent: boolean;
  idempotent: boolean;
  hasInput: boolean;
  reply: Answered;
  // 権限の喪失を示さない理由か（操作の定義の keepsAccess の印）。省けば、どの 403 も権限の喪失を示し得るとする
  keepsAccess?: (reason: string) => boolean;
}): SendDecision {
  const { cls, resent, idempotent, hasInput, reply, keepsAccess } = input;
  // 同じキーで 1 回目の結果を引けない操作は、2 回実行しても変わらないものだけを送り直す
  const resendable = idempotent || (cls.class === "queued" && cls.resendableWithoutKey);
  const temporary: SendDecision = resendable
    ? { kind: "retry", rateLimited: false, unsent: false }
    : { kind: "unknown", deny: false, stop: true };
  const rejected = (result: Result, deny: boolean): SendDecision => ({
    kind: "reject",
    hold: cls.class === "confirm" || hasInput,
    deny,
    result,
  });
  const forbidden = (result: Result) => result.status === 403 || result.status === 404;
  const byStatus = (result: Result): SendDecision => {
    if (!forbidden(result)) return rejected(result, false);
    // 印のある 403 は、対象の表示を保留しない（直の送信の deniedProjectOf と同じ）
    const deny = !(result.status === 403 && keepsAccess?.(result.reason) === true);
    return resent ? { kind: "unknown", deny, stop: false, result } : rejected(result, deny);
  };

  if (reply.kind === "network") return temporary;
  if (reply.status === 401) return { kind: "auth" };
  if (reply.status === 429) return { kind: "retry", rateLimited: true, unsent: true };
  if (reply.status === 503) return temporary;
  if (reply.status !== 200) {
    // 本文が API の形でなければ、API の答えと確かめられない
    const answer = reply.result;
    if (answer.ok || answer.status === 0 || answer.status >= 500) return temporary;
    return byStatus(answer);
  }
  if (!reply.result.ok) return temporary;
  const item = reply.result.results[0] as { ok: boolean; status?: number; reason?: string } | undefined;
  if (item === undefined) return temporary;
  if (item.ok) return { kind: "done" };
  const result = { status: item.status ?? 0, reason: item.reason ?? "" };
  if (result.reason === "in_progress") return { kind: "retry", rateLimited: false, unsent: false };
  if (result.status === 422) return { kind: "unknown", deny: false, stop: false, result };
  if (result.status === 429 || result.status >= 500) return temporary;
  return byStatus(result);
}

export type SendEvent = {
  kind: "confirmed" | "rejected" | "unknown" | "expired";
  answerTag: string;
  operation: string;
  reason?: string;
};

export type Round = {
  owner: Owner;
  mismatchProjectIds: ReadonlySet<string>;
  // この回で最後に受けた応答の Date
  apiNow: number | null;
  // 拒まれた「キャッシュして送る」の対象を読み直し、先映しを取り消す。読み直した値を返す（読めなければ null）
  revert(item: OutboxItem): Promise<unknown>;
  // 403・404 の後に projects.list と teams.list を読み直して確かめる
  reconfirm(): Promise<void>;
  onAuth(owner: SessionOwner): void;
  report(event: SendEvent): void;
};

type Conversation = { organizerId: string; projectId: string };

export type SendDeps = {
  db: DeviceDb;
  outbox: Outbox;
  wait: SendWait;
  cache: CacheStore;
  send: ApiSender;
  // 取り下げのアイテムを組むときに、件の識別子を作る
  clock: Clock;
  ops?: readonly OperationDef[];
  perfNow: () => number;
  wallNow: () => number;
  log: Pick<Logger, "info" | "warn">;
  notify: () => void;
};

export type QueueSender = {
  sendQueue(round: Round, batch: OutboxItem[]): Promise<"done" | "stopped">;
  // reason は利用者が取り下げに添えた理由。取り下げのアイテムの入力欄の値に入れる
  withdraw(
    owner: Owner,
    answerTag: string,
    conversation?: Conversation,
    reason?: string,
  ): Promise<"removed" | "held" | "enqueued" | "unconfirmed">;
};

type TimeRead = { apiNow: number | null; since: { perf: number; wall: number } };
type Next = "next" | "stop";
type Write = (tx: GuardedTx) => Promise<boolean>;

// アカウントの設定は、表示の保留の対象にしない
const OWN_SETTINGS = new Set(["users.update", "notices.mark_read"]);

export function createSender(d: SendDeps): QueueSender {
  const defOf = (operation: string) => (d.ops ?? (OPERATIONS as readonly OperationDef[])).find((op) => op.name === operation);
  const idempotentOf = (operation: string) => defOf(operation)?.idempotencyKey === true;

  // 送るアイテム。共通の組み立てが検査したアイテムを持つ件はそのまま送り、何も足さない。
  // item を持たない旧形式の件は、まだ送っていなければ組み直し、組めないか送り始めた件は保留にする
  // （送った件を組み直すと、同じキーで 1 回目と違う本文を送り得る）
  const bodyOf = (item: OutboxItem): { kind: "send"; item: Record<string, unknown> } | { kind: "hold" } => {
    if (item.item !== undefined) return { kind: "send", item: item.item };
    const rebuilt = item.sendStarted ? null : rebuildLegacy(item, { ops: d.ops });
    const kind = rebuilt?.ok === true ? "rebuilt" : "held";
    d.log.info("旧形式の送る列の件を扱った", { operation: item.operation, result: kind });
    return rebuilt?.ok === true ? { kind: "send", item: rebuilt.item } : { kind: "hold" };
  };

  // 会話の項目の取り下げのアイテムを、共通の組み立てで組む。組めなければ null
  const withdrawDraft = (itemId: string, organizerId: string, projectId: string | null, reason?: string) => {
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
  };

  function report(round: Round, item: OutboxItem, kind: SendEvent["kind"], reason?: string): void {
    round.report({ kind, answerTag: item.answerTag, operation: item.operation, reason });
    d.log.info("送る列の件を扱った", { operation: item.operation, result: kind, reason });
  }

  // 偽なら、応答を待つ間に別のタブでセッションが替わったので書いていない。その応答は反映しない
  async function note(round: Round, date: string | null): Promise<boolean> {
    const ms = dateOf(date);
    if (ms === null) return true;
    if (!(await d.wait.writeApiTime(round.owner, ms))) return false;
    round.apiNow = ms;
    return true;
  }

  // 待機の期限は、その 429 を受けたセッションの照合と同じトランザクションで書く
  async function rateLimit(round: Round, retryAfter: string | null, date: string | null): Promise<void> {
    const current = await d.wait.read();
    await d.wait.write(round.owner, retryUntilFrom(retryAfter, date, d.wallNow(), current?.backoffMs ?? 0));
  }

  // 件ごとに送る直前に API の今の時刻を読む。この回で前に受けた Date は使わない
  async function readTime(round: Round): Promise<TimeRead | null> {
    const { reply, apiNow, since } = await readApiTime(d.send, { round: round.owner, perfNow: d.perfNow, wallNow: d.wallNow });
    if (reply.kind !== "response") return null;
    if (reply.status === 401) round.onAuth(reply.owner);
    if (reply.status === 429) await rateLimit(round, reply.retryAfter, reply.date);
    if (reply.status !== 200 || !reply.result.ok) return null;
    if (!(await note(round, reply.date))) return null;
    return { apiNow, since };
  }

  async function giveUp(round: Round, item: OutboxItem, why: "expired" | "unknown"): Promise<void> {
    const reason: HoldReason = why === "expired" ? "expired" : "unknown-result";
    await d.outbox.settle(item, { kind: "hold", reason });
    report(round, item, why);
    if (why === "unknown" && item.kind === "queued") await round.revert(item);
  }

  // 会話の写しの先映しした項目に、成功の項目の ID を書く。写しか先映しした項目が無くても、写しが読んだときのままかを
  // 書き込みの中で確かめる。読んだ後に別のタブの読み直しが先映しを書いていれば、照合が外れて読み直す。
  // 写しの行を確かめられなかった（復号できない行を消せなかった・消した後も復号できない）ときは "unconfirmed" を返す。
  // 呼び出し元は件を消さずに読み直し、最後まで確かめられなければ返った ID を件に書いて送る列に残す
  async function sentIdWrite(owner: Owner, item: OutboxItem, itemId: string): Promise<Write | "unconfirmed"> {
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
  async function withdrawHeld(
    round: Round,
    item: OutboxItem,
    itemId: string,
    waitSeen: Uint8Array | null,
    conversation: ((tx: GuardedTx) => Promise<boolean>) | null,
  ): Promise<"done" | "stale" | "changed" | "session"> {
    // 取り下げは暗号文のまま移すので iv は送ったときのまま。理由を添えた取り下げは暗号化し直すので、その保留の行の iv を見る
    const withdrawn = await d.outbox.withdrawnOf(item);
    if (withdrawn === null) return "changed";
    const draft = withdrawDraft(itemId, item.targetId, item.projectId, withdrawn.reason);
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

  // 件を消すのと会話の写しと待機の解除を 1 度に書く。取り下げた後の成功なら、返った項目の取り下げを足す
  async function created(round: Round, item: OutboxItem, itemId: string, waitSeen: Uint8Array | null): Promise<boolean> {
    // 読んだ後に取り下げが保留へ移すことや、別のタブの読み直しで会話の写しが変わることがあるので、
    // 所属と写しは書き込みの中で確かめ、変わっていれば件と写しを読み直す
    const attempts = 3;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const last = attempt === attempts - 1;
      const found = await d.outbox.find(item.answerTag);
      if (found === null) return d.wait.clear(round.owner, waitSeen);
      // 保留の件は取り下げを ID で足すので、最後の回は写しへの ID の書き込みを諦めて取り下げの登録を優先する。
      // 送る列の件は、写しに先映しした項目が残る限り、最後の回も ID の書き込みと同じトランザクションでだけ消す
      const conversation = found.held && last ? null : await sentIdWrite(round.owner, item, itemId);
      // 写しを確かめられなければ件を消さずに読み直す。最後の回でもだめなら、下で返った ID を件に書いて残す
      if (conversation === "unconfirmed") continue;
      const writeConversation = async (tx: GuardedTx) => conversation === null || (await conversation(tx));
      if (found.held) {
        // 保留から先へは移らないので、取り下げを足すのと同じトランザクションで保留の件を消す
        const held = await withdrawHeld(round, item, itemId, waitSeen, conversation);
        if (held === "stale") continue;
        // 保留の件が送ったときの件と違えば、送る列にも保留の件にも無いときと同じに、待機だけを解く
        if (held === "changed") return d.wait.clear(round.owner, waitSeen);
        return held === "done";
      }
      const guard = await prepareGuard(d.db, round.owner);
      if (guard === null) return false;
      let moved = false;
      let stale = false;
      const result = await commitGuarded(guard, async (tx) => {
        moved = (await tx.objectStore("outbox").get(item.answerTag)) === undefined;
        if (moved) return false;
        if (!(await writeConversation(tx))) {
          stale = true;
          return false;
        }
        await tx.objectStore("outbox").delete(item.answerTag);
        await d.wait.clearIn(tx, waitSeen);
        return true;
      });
      if (result === "committed") return true;
      if (!moved && !stale) return false;
    }
    // 写しの照合が外れ続けるか写しを確かめられなかったら、返った項目の ID を件に書いて送る列に残し、後続の件へ進む。
    // 取り下げはこの ID で登録し、次の回は送り直さずにこの ID で写しへの反映だけをやり直す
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
      if (found.held) {
        const held = await withdrawHeld(round, item, itemId, waitSeen, null);
        if (held === "changed") return d.wait.clear(round.owner, waitSeen);
        return held === "done";
      }
      if (noted === "missing") return false;
      seenIv = found.item.iv;
    }
    // 読み直した後も書き換わっていたら、件も待機の行も変えずに段 2 を止める。次の回が送り直しか結果未確認を決める
    return false;
  }

  // 成功した件を送る列（取り下げで移っていれば保留）から消すのと待機の解除を、セッションの照合と同じトランザクションで行う。
  // 偽なら照合が外れたので、件も待機の行も変えていない
  async function removeSent(round: Round, item: OutboxItem, waitSeen: Uint8Array | null): Promise<boolean> {
    const guard = await prepareGuard(d.db, round.owner);
    if (guard === null) return false;
    const result = await commitGuarded(guard, async (tx) => {
      await d.outbox.removeIn(tx, item.answerTag);
      await d.wait.clearIn(tx, waitSeen);
      return true;
    });
    return result === "committed";
  }

  // 処理の前の拒否（401・429・一時の失敗）。件を残して回を止める
  async function stopUnsettled(round: Round, item: OutboxItem, decision: Extract<SendDecision, { kind: "auth" | "retry" }>, reply: Answered): Promise<Next> {
    // 処理の前の拒否は実行していないと分かるので、キーの無い操作は印を戻す
    const refused = decision.kind === "auth" || decision.unsent;
    if (refused && !idempotentOf(item.operation) && !item.sendStarted) {
      const found = await d.outbox.find(item.answerTag);
      if (found !== null && !found.held) await d.outbox.unmarkSendStarted(found.item);
    }
    if (decision.kind === "auth") round.onAuth(reply.owner);
    else if (decision.rateLimited && reply.kind === "response") await rateLimit(round, reply.retryAfter, reply.date);
    return "stop";
  }

  async function settleDone(round: Round, item: OutboxItem, reply: Answered, waitSeen: Uint8Array | null): Promise<Next> {
    const result = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    const itemId = (result as { item?: { message_id?: string } } | undefined)?.item?.message_id;
    // 件の反映と待機の解除は、この応答を受けたセッションの照合と同じトランザクションで行う。
    // 照合が外れたら、どちらも変えずに回を止める
    const settled =
      item.operation === CREATE && itemId !== undefined
        ? await created(round, item, itemId, waitSeen)
        : await removeSent(round, item, waitSeen);
    if (!settled) return "stop";
    if (item.kind === "confirm") report(round, item, "confirmed");
    return "next";
  }

  // 拒否か結果未確認。件を保留へ移すか消し、対象の表示の保留と知らせを行う
  async function settleRefused(round: Round, item: OutboxItem, decision: Refused): Promise<Next> {
    const outcome = refusedOutcome(decision);
    const denied = item.transfer?.teamId ?? item.projectId;
    const deny = decision.deny && denied !== null && !OWN_SETTINGS.has(item.operation);
    if (deny) {
      const guard = await prepareGuard(d.db, round.owner);
      if (guard === null) return "stop";
      await holdDenied(guard, { id: denied, item: { answerTag: item.answerTag, outcome }, notify: d.notify });
    } else await d.outbox.settle(item, outcome);
    const reason = decision.result?.reason;
    if (item.operation === WITHDRAW && reason === "already_delivered") {
      // API は渡した後と取り下げ済みを同じ理由で拒む。読み直した行で分け、読めなければ受けた理由のまま知らせる
      let told: string = reason;
      try {
        if (withdrawnRow(await round.revert(item), item.targetId)) told = "already_withdrawn";
      } finally {
        report(round, item, "rejected", told);
      }
    } else {
      report(round, item, decision.kind === "unknown" ? "unknown" : "rejected", reason);
      if (item.kind === "queued") await round.revert(item);
    }
    if (deny) await round.reconfirm();
    return decision.kind === "unknown" && decision.stop ? "stop" : "next";
  }

  function apply(round: Round, item: OutboxItem, decision: SendDecision, reply: Answered, waitSeen: Uint8Array | null): Promise<Next> {
    if (decision.kind === "auth" || decision.kind === "retry") return stopUnsettled(round, item, decision, reply);
    if (decision.kind === "done") return settleDone(round, item, reply, waitSeen);
    return settleRefused(round, item, decision);
  }

  // 入力を残した保留の件にし、自動で送らない。送り始めた件は結果の分からない件にする
  async function holdUnsent(item: OutboxItem): Promise<void> {
    await d.outbox.settle(item, { kind: "hold", reason: item.sendStarted ? "unknown-result" : "unmigrated" });
    d.notify();
  }

  // 送る前に決まる件の扱い。送らないなら回の続け方を、送るなら送るアイテムを返す
  async function prepareSend(round: Round, item: OutboxItem, cls: OperationClass, idempotent: boolean): Promise<Next | { body: Record<string, unknown> }> {
    if (item.operation === CREATE && item.sentItemId !== undefined) {
      // 前の回で成功を受けた件。送り直さず、受けた項目の ID で写しへの反映だけをやり直す
      return (await created(round, item, item.sentItemId, null)) ? "next" : "stop";
    }
    // 照合の値がそろわない確定待ちは送らない。読んだときの値が無ければ、サーバーは古い判断を拒めない
    if (missingChecks(item.operation, item.check).length > 0) {
      d.log.warn("照合の値の無い確定待ちを送らなかった", { operation: item.operation });
      await holdUnsent(item);
      return "next";
    }
    if (item.sendStarted && !idempotent && !(cls.class === "queued" && cls.resendableWithoutKey)) {
      await giveUp(round, item, "unknown");
      return "next";
    }
    const body = bodyOf(item);
    if (body.kind === "send") return { body: body.item };
    await holdUnsent(item);
    return "next";
  }

  // 時刻を確かめて送る件は、送る直前に API の時刻を読む。期限を過ぎていれば送らずに諦める
  async function checkTime(round: Round, item: OutboxItem): Promise<Next | TimeRead> {
    const time = await readTime(round);
    if (time === null) return "stop";
    const verdict = checkDeadline(item, time.apiNow, d.wallNow());
    if (verdict === "send") return time;
    await giveUp(round, item, verdict);
    return "next";
  }

  // 送信の照合で送らずに中止した。回の続け方か、送り直す件を返す
  async function settleAborted(round: Round, item: OutboxItem, reason: AbortReason, markedNow: boolean): Promise<Next | { retry: OutboxItem }> {
    if (reason === "gone") {
      // 照合は送信の開始の前に行うので、送っていない。この回で印を付けた件が取り下げで保留へ移っていれば消す
      if (markedNow && (await d.outbox.dropWithdrawnUnsent(item))) d.notify();
      return "next";
    }
    const restored = markedNow ? await d.outbox.unmarkSendStarted(item) : item;
    if (restored === null) return "next";
    if (reason === "session") return "stop";
    if (reason === "deadline") {
      await giveUp(round, restored, restored.sendStarted ? "unknown" : "expired");
      return "next";
    }
    return { retry: restored };
  }

  // 受けた応答を件に反映する。resent は送る前の印で、印を戻す判断に使う
  async function settleAnswered(round: Round, item: OutboxItem, resent: boolean, reply: Answered, waitSeen: Uint8Array | null): Promise<Next> {
    // レスポンスを反映する前に持ち主を照合し直す
    // 時刻の保存がセッションの変更で中止されたときも、旧い応答を反映しない
    if ((await prepareGuard(d.db, round.owner)) === null) return "stop";
    if (reply.kind === "response" && !(await note(round, reply.date))) return "stop";
    const cls = operationClassOf(item.operation);
    const decision = classifyResult({
      cls,
      resent,
      idempotent: idempotentOf(item.operation),
      hasInput: cls.class === "queued" && cls.keepsInput,
      reply,
      keepsAccess: (reason) => {
        const def = defOf(item.operation);
        return def !== undefined && keepsAccessReason(def, reason);
      },
    });
    // 印を戻す判断は、送る前の印で行う
    return apply(round, { ...item, sendStarted: resent }, decision, reply, waitSeen);
  }

  async function sendOne(round: Round, original: OutboxItem): Promise<Next> {
    const cls = operationClassOf(original.operation);
    const idempotent = idempotentOf(original.operation);
    const resent = original.sendStarted;
    const prepared = await prepareSend(round, original, cls, idempotent);
    if (typeof prepared === "string") return prepared;
    let item = original;
    const timedSend = item.kind === "confirm" || (resent && idempotent);

    // 時刻の読み直しは 1 件につき 1 回まで
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let time: TimeRead | null = null;
      if (timedSend) {
        const checked = await checkTime(round, item);
        if (typeof checked === "string") return checked;
        time = checked;
      }
      let markedNow = false;
      if (!resent) {
        const marked = await d.outbox.markSendStarted(item, round.apiNow);
        // 取り下げで消えたか置き換わった
        if (marked === null) return "next";
        item = marked;
        markedNow = true;
      }
      // 解除してよいのは、送る前に見た待機の行だけ。応答を待つ間に別のタブが書いた期限は残す
      const waitSeen = await d.wait.seen();
      const reply = await d.send({
        name: item.operation,
        items: [prepared.body],
        round: round.owner,
        answerTag: item.answerTag,
        timed: time === null ? undefined : { since: time.since },
        pressedAt: item.kind === "confirm" ? item.pressedAt : undefined,
      });

      if (reply.kind === "aborted") {
        const settled = await settleAborted(round, item, reply.reason, markedNow);
        if (typeof settled === "string") return settled;
        item = settled.retry;
        continue;
      }
      return settleAnswered(round, item, resent, reply, waitSeen);
    }
    return "stop";
  }

  async function sentId(answerTag: string, conversation: Conversation): Promise<string | null> {
    const found = await d.cache.read("organizer-messages", conversation.organizerId);
    const id = conversationRows(found?.value)?.find((r) => r.answer_tag === answerTag)?.message_id;
    return typeof id === "string" ? id : null;
  }

  return {
    async sendQueue(round, batch) {
      for (const item of [...batch].sort((a, b) => a.seq - b.seq)) {
        if (item.projectId !== null && round.mismatchProjectIds.has(item.projectId)) return "stopped";
        const found = await d.outbox.find(item.answerTag);
        if (found === null || found.held) continue;
        if ((await sendOne(round, found.item)) === "stop") return "stopped";
      }
      return "done";
    },

    // 送信の開始と同じ錠で、1 つずつ行う
    withdraw: (owner, answerTag, conversation, reason) =>
      withSigninLock(async () => {
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const found = await d.outbox.find(answerTag);
          if (found === null) break;
          const { item } = found;
          if (item.sentItemId !== undefined) {
            // 成功を受けたが写しへ反映できていない件。受けた項目の ID で取り下げを足し、同じトランザクションで件を消す
            const store = found.held ? "held" : "outbox";
            const draft = withdrawDraft(item.sentItemId, item.targetId, item.projectId, reason ?? item.withdrawReason);
            if (draft === null) {
              // 取り下げのアイテムを組めなければ、元の件を保留の件にして利用者に出す
              if (found.held || (await d.outbox.takeBack(item, { kind: "hold", reason: "unknown-result" }))) return "held";
              continue;
            }
            const changed = new Error("取り下げる件が読んだ後に変わった");
            try {
              await d.outbox.enqueue(
                owner,
                draft,
                async (tx) => {
                  const row = await tx.objectStore(store).get(answerTag);
                  if (!sameRow(row, item.iv)) throw changed;
                  await tx.objectStore(store).delete(answerTag);
                  return true;
                },
              );
            } catch (error) {
              if (error === changed) continue;
              throw error;
            }
            return "enqueued";
          }
          if (found.held) return "held";
          const outcome = item.sendStarted
            ? { kind: "hold" as const, reason: "unknown-result" as const }
            : { kind: "remove" as const };
          // 送信中の件は、取り下げの求めと理由を元の件に保存する。投稿の成功の後に、この理由で取り下げの件を組む
          const change = item.sendStarted && reason !== undefined ? { withdrawReason: reason } : undefined;
          if (await d.outbox.takeBack(item, outcome, change)) return item.sendStarted ? "held" : "removed";
        }
        const itemId = conversation === undefined ? null : await sentId(answerTag, conversation);
        if (itemId === null) return "unconfirmed";
        const draft = withdrawDraft(itemId, conversation!.organizerId, conversation!.projectId, reason);
        if (draft === null) return "unconfirmed";
        // 件を足すのと同じトランザクションで、会話の写しの項目に取り下げを先映しする
        const write = await prepareConversationWrite(d, owner, conversation!.organizerId, (rows) =>
          overlayWithdrawal(rows, itemId, d.clock.epochMs()),
        );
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
      }),
  };
}

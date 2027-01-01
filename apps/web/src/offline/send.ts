import { keepsAccessReason } from "@nd-factory/contracts/operation";
import { MAX_ITEMS } from "@nd-factory/contracts/values";
import type { ApiReply } from "./api-transport.ts";
import { CREATE, WITHDRAW, withdrawnRow } from "./conversation.ts";
import { type Owner, prepareGuard } from "./guarded-commit.ts";
import { rebuildLegacy } from "./item-build.ts";
import { missingChecks, type OperationClass, operationClassOf } from "./operation-classes.ts";
import type { OutboxItem } from "./outbox.ts";
import { withSigninLock } from "./quarantine.ts";
import { replyAt } from "./reply-at.ts";
import { checkDeadline } from "./resend-time.ts";
import { holdDenied } from "./revocation.ts";
import { defOf, giveUp, idempotentOf, type Next, note, rateLimit, readTime, report, type Round, type SendDeps, type TimeRead } from "./send-round.ts";
import { created, removeSent } from "./sent-item.ts";
import { type Conversation, withdraw, type WithdrawResult } from "./withdraw.ts";

// そろえ方の段 2（送る列を送る。#12 の設計書の「段 2 の結果ごとの扱い」）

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

type Judged = {
  cls: OperationClass;
  resent: boolean;
  idempotent: boolean;
  hasInput: boolean;
  reply: Answered;
  // 権限の喪失を示さない理由か（操作の定義の keepsAccess の印）。省けば、どの 403 も権限の喪失を示し得るとする
  keepsAccess?: (reason: string) => boolean;
};

// 時を置けば通り得る失敗。同じキーで 1 回目の結果を引けない操作は、2 回実行しても変わらないものだけを送り直す
function temporaryDecision({ cls, idempotent }: Judged): SendDecision {
  const resendable = idempotent || (cls.class === "queued" && cls.resendableWithoutKey);
  return resendable ? { kind: "retry", rateLimited: false, unsent: false } : { kind: "unknown", deny: false, stop: true };
}

// API が断った件。送り直した件の 403・404 は、結果未確認にする
function refusedDecision({ cls, resent, hasInput, keepsAccess }: Judged, result: Result): SendDecision {
  const forbidden = result.status === 403 || result.status === 404;
  // 印のある 403 は、対象の表示を保留しない（直の送信の deniedProjectOf と同じ）
  const deny = forbidden && !(result.status === 403 && keepsAccess?.(result.reason) === true);
  if (forbidden && resent) return { kind: "unknown", deny, stop: false, result };
  return { kind: "reject", hold: cls.class === "confirm" || hasInput, deny, result };
}

// 200 の中の、アイテムの結果
function itemDecision(input: Judged, item: { ok: boolean; status?: number; reason?: string } | undefined): SendDecision {
  if (item === undefined) return temporaryDecision(input);
  if (item.ok) return { kind: "done" };
  const result = { status: item.status ?? 0, reason: item.reason ?? "" };
  if (result.reason === "in_progress") return { kind: "retry", rateLimited: false, unsent: false };
  if (result.status === 422) return { kind: "unknown", deny: false, stop: false, result };
  if (result.status === 429 || result.status >= 500) return temporaryDecision(input);
  return refusedDecision(input, result);
}

/** @internal */
export function classifyResult(input: Judged): SendDecision {
  const { reply } = input;
  if (reply.kind === "network") return temporaryDecision(input);
  if (reply.status === 401) return { kind: "auth" };
  if (reply.status === 429) return { kind: "retry", rateLimited: true, unsent: true };
  if (reply.status === 503) return temporaryDecision(input);
  const answer = reply.result;
  if (reply.status !== 200) {
    // 本文が API の形でなければ、API の答えと確かめられない
    return answer.ok || answer.status === 0 || answer.status >= 500 ? temporaryDecision(input) : refusedDecision(input, answer);
  }
  return answer.ok ? itemDecision(input, answer.results[0] as Parameters<typeof itemDecision>[1]) : temporaryDecision(input);
}

export type QueueSender = {
  sendQueue(round: Round, batch: OutboxItem[]): Promise<"done" | "stopped">;
  // reason は利用者が取り下げに添えた理由。取り下げのアイテムの入力欄の値に入れる
  withdraw(
    owner: Owner,
    answerTag: string,
    conversation?: Conversation,
    reason?: string,
  ): Promise<WithdrawResult>;
};

// アカウントの設定は、表示の保留の対象にしない
const OWN_SETTINGS = new Set(["users.update", "notices.mark_read"]);

// 続けて並んだ件を 1 つの要求で送る操作。件どうしの順に意味が無く、2 回送っても結果が変わらず、取り下げと期限を持たないものだけを入れる
const SENT_TOGETHER = new Set(["notices.mark_read"]);

// 送るアイテム。共通の組み立てが検査したアイテムを持つ件はそのまま送り、何も足さない。
// item を持たない旧形式の件は、まだ送っていなければ組み直し、組めないか送り始めた件は保留にする
// （送った件を組み直すと、同じキーで 1 回目と違う本文を送り得る）
function bodyOf(d: SendDeps, item: OutboxItem): { kind: "send"; item: Record<string, unknown> } | { kind: "hold" } {
  if (item.item !== undefined) return { kind: "send", item: item.item };
  const rebuilt = item.sendStarted ? null : rebuildLegacy(item, { ops: d.ops });
  const kind = rebuilt?.ok === true ? "rebuilt" : "held";
  d.log.info("旧形式の送る列の件を扱った", { operation: item.operation, result: kind });
  return rebuilt?.ok === true ? { kind: "send", item: rebuilt.item } : { kind: "hold" };
}

// 処理の前の拒否（401・429・一時の失敗）。件を残して回を止める
async function stopUnsettled(d: SendDeps, round: Round, item: OutboxItem, decision: Extract<SendDecision, { kind: "auth" | "retry" }>, reply: Answered): Promise<Next> {
  // 処理の前の拒否は実行していないと分かるので、キーの無い操作は印を戻す
  const refused = decision.kind === "auth" || decision.unsent;
  if (refused && !idempotentOf(d, item.operation) && !item.sendStarted) {
    const found = await d.outbox.find(item.answerTag);
    if (found !== null && !found.held) await d.outbox.unmarkSendStarted(found.item);
  }
  if (decision.kind === "auth") round.onAuth(reply.owner);
  else if (decision.rateLimited && reply.kind === "response") await rateLimit(d, round, reply.retryAfter, reply.date);
  return "stop";
}

async function settleDone(d: SendDeps, round: Round, item: OutboxItem, reply: Answered, waitSeen: Uint8Array | null): Promise<Next> {
  const result = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
  const itemId = (result as { item?: { message_id?: string } } | undefined)?.item?.message_id;
  // 件の反映と待機の解除は、この応答を受けたセッションの照合と同じトランザクションで行う。
  // 照合が外れたら、どちらも変えずに回を止める
  const settled =
    item.operation === CREATE && itemId !== undefined
      ? await created(d, { round, item, itemId, waitSeen })
      : await removeSent(d, round, item, waitSeen);
  if (!settled) return "stop";
  if (item.kind === "confirm") report(d, round, item, "confirmed");
  return "next";
}

// 拒否か結果未確認。件を保留へ移すか消し、対象の表示の保留と知らせを行う
async function settleRefused(d: SendDeps, round: Round, item: OutboxItem, decision: Refused): Promise<Next> {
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
      report(d, round, item, "rejected", told);
    }
  } else {
    report(d, round, item, decision.kind === "unknown" ? "unknown" : "rejected", reason);
    if (item.kind === "queued") await round.revert(item);
  }
  if (deny) await round.reconfirm();
  return decision.kind === "unknown" && decision.stop ? "stop" : "next";
}

function apply(d: SendDeps, round: Round, item: OutboxItem, decision: SendDecision, reply: Answered, waitSeen: Uint8Array | null): Promise<Next> {
  if (decision.kind === "auth" || decision.kind === "retry") return stopUnsettled(d, round, item, decision, reply);
  if (decision.kind === "done") return settleDone(d, round, item, reply, waitSeen);
  return settleRefused(d, round, item, decision);
}

// 入力を残した保留の件にし、自動で送らない。送り始めた件は結果の分からない件にする
async function holdUnsent(d: SendDeps, item: OutboxItem): Promise<void> {
  await d.outbox.settle(item, { kind: "hold", reason: item.sendStarted ? "unknown-result" : "unmigrated" });
  d.notify();
}

// 送る前に決まる件の扱い。送らないなら回の続け方を、送るなら送るアイテムを返す
async function prepareSend(d: SendDeps, round: Round, item: OutboxItem, cls: OperationClass, idempotent: boolean): Promise<Next | { body: Record<string, unknown> }> {
  if (item.operation === CREATE && item.sentItemId !== undefined) {
    // 前の回で成功を受けた件。送り直さず、受けた項目の ID で写しへの反映だけをやり直す
    return (await created(d, { round, item, itemId: item.sentItemId, waitSeen: null })) ? "next" : "stop";
  }
  // 照合の値がそろわない確定待ちは送らない。読んだときの値が無ければ、サーバーは古い判断を拒めない
  if (missingChecks(item.operation, item.check).length > 0) {
    d.log.warn("照合の値の無い確定待ちを送らなかった", { operation: item.operation });
    await holdUnsent(d, item);
    return "next";
  }
  if (item.sendStarted && !idempotent && !(cls.class === "queued" && cls.resendableWithoutKey)) {
    await giveUp(d, round, item, "unknown");
    return "next";
  }
  const body = bodyOf(d, item);
  if (body.kind === "send") return { body: body.item };
  await holdUnsent(d, item);
  return "next";
}

// 時刻を確かめて送る件は、送る直前に API の時刻を読む。期限を過ぎていれば送らずに諦める
async function checkTime(d: SendDeps, round: Round, item: OutboxItem): Promise<Next | TimeRead> {
  const time = await readTime(d, round);
  if (time === null) return "stop";
  const verdict = checkDeadline(item, time.apiNow, d.wallNow());
  if (verdict === "send") return time;
  await giveUp(d, round, item, verdict);
  return "next";
}

// 送信の照合で送らずに中止した。回の続け方か、送り直す件を返す
async function settleAborted(d: SendDeps, round: Round, item: OutboxItem, reason: AbortReason, markedNow: boolean): Promise<Next | { retry: OutboxItem }> {
  if (reason === "gone") {
    // 照合は送信の開始の前に行うので、送っていない。この回で印を付けた件が取り下げで保留へ移っていれば消す
    if (markedNow && (await d.outbox.dropWithdrawnUnsent(item))) d.notify();
    return "next";
  }
  const restored = markedNow ? await d.outbox.unmarkSendStarted(item) : item;
  if (restored === null) return "next";
  if (reason === "session") return "stop";
  if (reason === "deadline") {
    await giveUp(d, round, restored, restored.sendStarted ? "unknown" : "expired");
    return "next";
  }
  return { retry: restored };
}

// 受けた応答を件に反映する。resent は送る前の印で、印を戻す判断に使う
async function settleAnswered(d: SendDeps, round: Round, item: OutboxItem, resent: boolean, reply: Answered, waitSeen: Uint8Array | null): Promise<Next> {
  // レスポンスを反映する前に持ち主を照合し直す
  // 時刻の保存がセッションの変更で中止されたときも、旧い応答を反映しない
  if ((await prepareGuard(d.db, round.owner)) === null) return "stop";
  if (reply.kind === "response" && !(await note(d, round, reply.date))) return "stop";
  const cls = operationClassOf(item.operation);
  const decision = classifyResult({
    cls,
    resent,
    idempotent: idempotentOf(d, item.operation),
    hasInput: cls.class === "queued" && cls.keepsInput,
    reply,
    keepsAccess: (reason) => {
      const def = defOf(d, item.operation);
      return def !== undefined && keepsAccessReason(def, reason);
    },
  });
  // 印を戻す判断は、送る前の印で行う
  return apply(d, round, { ...item, sendStarted: resent }, decision, reply, waitSeen);
}

async function sendOne(d: SendDeps, round: Round, original: OutboxItem): Promise<Next> {
  const cls = operationClassOf(original.operation);
  const idempotent = idempotentOf(d, original.operation);
  const resent = original.sendStarted;
  const prepared = await prepareSend(d, round, original, cls, idempotent);
  if (typeof prepared === "string") return prepared;
  let item = original;
  const timedSend = item.kind === "confirm" || (resent && idempotent);

  // 時刻の読み直しは 1 件につき 1 回まで
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let time: TimeRead | null = null;
    if (timedSend) {
      const checked = await checkTime(d, round, item);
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
      const settled = await settleAborted(d, round, item, reply.reason, markedNow);
      if (typeof settled === "string") return settled;
      item = settled.retry;
      continue;
    }
    return settleAnswered(d, round, item, resent, reply, waitSeen);
  }
  return "stop";
}

// 同じ操作の件を 1 つの要求で送り、応答を件ごとに反映する。取り下げも期限も持たない件だけなので、送る直前の照合はセッションだけになる
async function sendTogether(d: SendDeps, round: Round, originals: readonly OutboxItem[]): Promise<Next> {
  const { operation } = originals[0]!;
  const sending: { item: OutboxItem; resent: boolean; body: Record<string, unknown> }[] = [];
  for (const original of originals) {
    const prepared = await prepareSend(d, round, original, operationClassOf(operation), idempotentOf(d, operation));
    if (typeof prepared === "string") continue;
    const resent = original.sendStarted;
    const item = resent ? original : await d.outbox.markSendStarted(original, round.apiNow);
    if (item !== null) sending.push({ item, resent, body: prepared.body });
  }
  if (sending.length === 0) return "next";
  const unmark = async (some: typeof sending) => {
    for (const { item, resent } of some) if (!resent) await d.outbox.unmarkSendStarted(item);
  };

  const waitSeen = await d.wait.seen();
  const reply = await d.send({ name: operation, items: sending.map(({ body }) => body), round: round.owner });
  if (reply.kind === "aborted") {
    await unmark(sending);
    return "stop";
  }
  const whole = reply.kind === "network" || !reply.result.ok;
  let next: Next = "next";
  for (const [index, { item, resent }] of sending.entries()) {
    if ((await settleAnswered(d, round, item, resent, replyAt(reply, index), waitSeen)) === "next") continue;
    next = "stop";
    if (!whole) continue;
    // 要求全体の失敗は 1 回だけ扱い、待機の期限を件の数だけ延ばさない。実行していないと分かる 401 と 429 は、残りの件の印も戻す
    if (reply.kind === "response" && (reply.status === 401 || reply.status === 429)) await unmark(sending.slice(index + 1));
    break;
  }
  return next;
}

// 送る順の件を、1 つの要求で送るまとまりに分ける。API は同じ対象を 2 つ持つ要求を断るので、同じ対象は次のまとまりに入れる
function groupsOf(items: readonly OutboxItem[]): OutboxItem[][] {
  const groups: OutboxItem[][] = [];
  for (const item of items) {
    const last = groups.at(-1);
    const joins =
      last !== undefined &&
      last.length < MAX_ITEMS &&
      SENT_TOGETHER.has(item.operation) &&
      last[0]!.operation === item.operation &&
      last[0]!.projectId === item.projectId &&
      last.every((other) => other.targetId !== item.targetId);
    if (joins) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

async function sendQueue(d: SendDeps, round: Round, batch: OutboxItem[]): Promise<"done" | "stopped"> {
  for (const group of groupsOf([...batch].sort((a, b) => a.seq - b.seq))) {
    const { projectId } = group[0]!;
    if (projectId !== null && round.mismatchProjectIds.has(projectId)) return "stopped";
    const left: OutboxItem[] = [];
    for (const { answerTag } of group) {
      const found = await d.outbox.find(answerTag);
      if (found !== null && !found.held) left.push(found.item);
    }
    if (left.length === 0) continue;
    const next = left.length === 1 ? await sendOne(d, round, left[0]!) : await sendTogether(d, round, left);
    if (next === "stop") return "stopped";
  }
  return "done";
}

export function createSender(d: SendDeps): QueueSender {
  return {
    sendQueue: (round, batch) => sendQueue(d, round, batch),
    // 送信の開始と同じ錠で、1 つずつ行う
    withdraw: (owner, answerTag, conversation, reason) => withSigninLock(() => withdraw(d, owner, answerTag, conversation, reason)),
  };
}

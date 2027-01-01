import type { Clock } from "@nd-factory/core/clock";
import { errorNameOf, type Logger } from "@nd-factory/core/log";
import type { ApiSender } from "../offline/api-transport.ts";
import type { CacheStore } from "../offline/cache-store.ts";
import { CREATE, conversationIdOf, overlayQueuedItem, prepareConversationWrite, withoutAnswer } from "../offline/conversation.ts";
import { tagOf } from "../offline/crypto.ts";
import { type DeviceDb, readOwner } from "../offline/db.ts";
import { commitGuarded, type GuardedTx, type Owner, prepareGuard, sessionMatches } from "../offline/guarded-commit.ts";
import { MissingCheckError } from "../offline/operation-classes.ts";
import type { Draft, Outbox } from "../offline/outbox.ts";
import type { QueueSender } from "../offline/send.ts";
import type { SendWait } from "../offline/send-wait.ts";
import type { Sync } from "../offline/sync.ts";
import type { DeviceReading } from "./device-reading.ts";
import { deadlineOf, type DeviceState } from "./device-state.ts";

// フロントの操作を送る列へ置き、取り下げ、送り終わりを待つ

// 会話の項目の取り下げで、端末の写しから項目の ID を引く会話
export type Conversation = { organizerId: string; projectId: string };

// removed: 送る前の件を消した。held: 送信が始まっていた件を保留の件にした（保留の一覧で確かめる）。
// enqueued: 取り下げの件を送る列に置いた。unconfirmed: 送り終えたが、写しに項目の ID がまだ無く取り下げられない
export type WithdrawResult = Awaited<ReturnType<QueueSender["withdraw"]>>;

type ConversationDeps = { db: DeviceDb; cache: CacheStore; owner: Owner; clock: Clock; log: Pick<Logger, "info" | "warn"> };

type QueueDeps = ConversationDeps & {
  outbox: Outbox;
  sender: QueueSender;
  sync: Pick<Sync, "runOnce" | "runAfter">;
  state: DeviceState;
  reading: DeviceReading;
  pressedFloor: () => Promise<number | null>;
  online: () => boolean;
  // ほかのタブへの知らせ
  post: () => void;
};

/** 送り方を包み、受けた API の Date から、押した時刻の下限を出す */
export function trackApiTime(d: { send: ApiSender; perfNow: () => number; wait: SendWait }) {
  // このタブが最後に受けた API の Date と、受けた時点
  let lastDate: { ms: number; since: number } | null = null;
  const send: ApiSender = async (call) => {
    const reply = await d.send(call);
    const ms = reply.kind === "response" && reply.date !== null ? Date.parse(reply.date) : Number.NaN;
    if (!Number.isNaN(ms)) lastDate = { ms, since: d.perfNow() };
    return reply;
  };

  // 実際に押した時刻より後にならない API の時刻。どちらも無ければ空で、確定待ちは送らない
  async function pressedFloor(): Promise<number | null> {
    const stored = await d.wait.readApiTime();
    const inTab = lastDate === null ? null : lastDate.ms + (d.perfNow() - lastDate.since);
    const known = [stored, inTab].filter((ms) => ms !== null);
    return known.length === 0 ? null : Math.floor(Math.max(...known));
  }

  return { send, pressedFloor };
}

// 会話の投稿と取り下げは、件を足すのと同じトランザクションで会話の写しに先映しする（#28 の Task 12）。投稿は末尾に
// 答えの ID つきの行を足し、取り下げは項目の行に取り下げた時刻を付ける。
// 写しが無いか、読んだ後に変わっていれば先映しせずに件だけを足す（読み直しのたびに、そろえ方が送る列の件を重ねる）
async function projectionOf({ db, cache, owner, clock }: ConversationDeps, draft: Draft): Promise<((tx: GuardedTx) => Promise<boolean>) | undefined> {
  const organizerId = conversationIdOf(draft);
  if (organizerId === null) return undefined;
  const keys = await readOwner(db);
  if (keys === null) return undefined;
  const answerTag = await tagOf(keys.tagKey, draft.localId);
  const pressedAt = clock.epochMs();
  const write = await prepareConversationWrite({ db, cache }, owner, organizerId, (rows) =>
    overlayQueuedItem(rows, { ...draft, answerTag, pressedAt }),
  );
  if (write === null) return undefined;
  return async (tx) => {
    await write(tx);
    return true;
  };
}

// 先映しした会話の投稿の行を、会話の写しから外す
async function dropProjected({ db, cache, owner, log }: ConversationDeps, organizerId: string, answerTag: string): Promise<void> {
  const write = await prepareConversationWrite({ db, cache }, owner, organizerId, (rows) => withoutAnswer(rows, answerTag));
  const guard = write === null ? null : await prepareGuard(db, owner);
  // 外せなかった行は、次の読み直しの置き換えで消える（送る列に件が無いので重ね直さない）
  if (write !== null && guard !== null && (await commitGuarded(guard, write)) !== "committed") {
    log.info("先映しした行を写しから外せなかった", { operation: CREATE });
  }
}

export function createDeviceQueue(d: QueueDeps) {
  const { db, owner, outbox, state, log } = d;

  let sending: Promise<void> = Promise.resolve();
  // つながっている間に押した件は、次の起動の元を待たずに送る。ほかの回が通していれば、その回は送る件を始めに決めていて
  // 今の件を送らないので、終わった後にもう 1 回通す
  const sendNow = () => {
    sending = d.sync
      .runOnce()
      .then((report) => (report.kind === "busy" ? d.sync.runAfter() : report))
      .then(
        () => {},
        (error: unknown) => log.warn("そろえ方の回が失敗した", { error: errorNameOf(error) }),
      );
  };

  async function press(draft: Draft, more = false): Promise<string | null> {
    let answerTag: string;
    try {
      const item = await outbox.enqueue(owner, { ...draft, pressedFloor: await d.pressedFloor() }, await projectionOf(d, draft));
      state.targets.set(item.answerTag, item.targetId);
      answerTag = item.answerTag;
    } catch (error) {
      log.warn("操作を保存できない", { operation: draft.operation, error: errorNameOf(error) });
      const kind = error instanceof MissingCheckError ? "check-missing" : "save-failed";
      state.addResult({ kind, operation: draft.operation, targetId: draft.targetId });
      return null;
    }
    if (more) return answerTag;
    await d.reading.refresh();
    d.post();
    if (d.online()) sendNow();
    return answerTag;
  }

  // 送る列の件を取り下げる。端末だけにあった会話の投稿なら、先映しした行も会話の写しから外す
  async function withdraw(answerTag: string, conversation?: Conversation, reason?: string): Promise<WithdrawResult> {
    const organizerId = conversation?.organizerId ?? state.targets.get(answerTag);
    const result = await d.sender.withdraw(owner, answerTag, conversation, reason);
    if (result === "removed" && organizerId !== undefined) await dropProjected(d, organizerId, answerTag);
    await d.reading.refresh();
    d.post();
    // 取り下げの件を置いた。次の定期の回を待つと、その間に指示が渡って取り下げられなくなる
    if (result === "enqueued" && d.online()) sendNow();
    return result;
  }

  // 送信の回がほかで動いていると、後から足した件はその回の後も送る列に残る。件が無くなったことを送る列で確かめる
  const sent = (organizerId: string) =>
    new Promise<void>((resolve) => {
      const check = () =>
        void (async () => {
          // 読めない行を保留へ移す読み出しなので、持ち主の照合が外れたタブでは読まない
          if (!(await sessionMatches(db, owner))) return;
          const { items } = await outbox.readBatch();
          if (items.some((item) => item.kind === "queued" && conversationIdOf(item) === organizerId)) return;
          stop();
          resolve();
        })().catch((error: unknown) => log.warn("送る列を読めない", { error: errorNameOf(error) }));
      const stop = d.reading.afterRead(check);
      void sending.then(check);
    });

  return {
    press,
    withdraw,
    sent,
    pending: async () => (await outbox.readBatch()).items.filter((item) => item.kind === "confirm").map((item) => item.targetId),
    async pendingOf(targetId: string) {
      // 読めない行を保留へ移す読み出しなので、持ち主の照合が外れたタブでは読まない
      if (!(await sessionMatches(db, owner))) return null;
      const found = (await outbox.readBatch()).items.find((item) => item.kind === "confirm" && item.targetId === targetId);
      if (found === undefined) return null;
      return { answerTag: found.answerTag, deadline: deadlineOf(found.pressedAt), ...(found.together === undefined ? {} : { together: found.together }) };
    },
    settled: () => sending,
  };
}

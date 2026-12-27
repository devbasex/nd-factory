import type { OperationDef } from "@nd-factory/contracts/operation";
import type { Clock } from "@nd-factory/core/clock";
import type { Logger } from "@nd-factory/core/log";
import type { ApiSender, SessionOwner } from "../offline/api-transport.ts";
import { DEADLINE_MS } from "../offline/api-transport.ts";
import { judgeVisibility, withAuthzLock } from "../offline/authz.ts";
import { type GenerationStore, localGeneration } from "../offline/authz-generation.ts";
import { createCacheStore } from "../offline/cache-store.ts";
import type { Connectivity } from "../offline/connectivity.ts";
import { CREATE, conversationIdOf, overlayQueuedItem, prepareConversationWrite, withoutAnswer } from "../offline/conversation.ts";
import { tagOf } from "../offline/crypto.ts";
import { createDirectRecords, type DirectRecordStore, withoutSending } from "../offline/direct-records.ts";
import { type DeviceDb, nextSeq, readOwner } from "../offline/db.ts";
import { commitGuarded, type GuardedTx, type Owner, prepareGuard, sameBytes, sessionMatches } from "../offline/guarded-commit.ts";
import { createHeldStore, type HeldItem, type HeldStore, type HeldView, readHeldAuthz, visibleFieldsOf } from "../offline/held-store.ts";
import { MissingCheckError } from "../offline/operation-classes.ts";
import { createOutbox, type Draft } from "../offline/outbox.ts";
import { unreadableQuarantine } from "../offline/quarantine.ts";
import { createSender, type QueueSender } from "../offline/send.ts";
import type { SendEvent } from "../offline/send-round.ts";
import { createSendWait } from "../offline/send-wait.ts";
import { projectIdsOf, type SnapshotKind } from "../offline/snapshot-kinds.ts";
import { createSync, type Sync, type SyncDeps, type SyncReaders } from "../offline/sync.ts";

// フロントと端末のデータをつなぐ。送る列・そろえ方を組み、フロントが出す確定待ち・保留の件数・操作の結果を 1 つの値にする

type Quarantined = Extract<Awaited<ReturnType<typeof unreadableQuarantine>>, object>;

type PendingEntry = { answerTag: string; operation: string; targetId: string; deadline: string };

type ResultEntry = {
  // フロントの並びの鍵
  key: number;
  kind: SendEvent["kind"] | "save-failed" | "check-missing";
  operation: string;
  targetId: string;
  reason?: string;
};

export type DeviceSnapshot = {
  pending: readonly PendingEntry[];
  // 送る列にあるキャッシュして送るの件の数
  queued: number;
  // 保留の件と、持ち主の読めない隔離の件の数
  held: number;
  quarantined: Quarantined | null;
  results: readonly ResultEntry[];
  // 見られる対象の記録が書き換わるたびに増える。保留の一覧は、増えたら表示済みの中身を先に隠す
  authzMark: number;
};

export const EMPTY_DEVICE: DeviceSnapshot = { pending: [], queued: 0, held: 0, quarantined: null, results: [], authzMark: 0 };

export type DeviceViewDeps = {
  db: DeviceDb;
  clock: Clock;
  // 送り方と同じ単調な時計を渡す
  perfNow: () => number;
  owner: Owner;
  send: ApiSender;
  ops?: readonly OperationDef[];
  readers: SyncReaders;
  connectivity: Connectivity;
  document: SyncDeps["document"];
  timers: SyncDeps["timers"];
  // タブをまたぐ知らせ。中身は載せない
  channel: { post(): void; subscribe(listener: () => void): () => void };
  log: Pick<Logger, "info" | "warn">;
  onAuth: (owner: SessionOwner) => void;
  // このタブの利用者かセッションが替わっていた。起動の照合からやり直す
  onStale: () => void;
  // 失効の世代。無ければフロントの localStorage
  generation?: GenerationStore;
  // 保留を端末のデータベースへ保存できないときの、メモリの保留と合図（SyncDeps.holdInMemory）
  holdInMemory?: SyncDeps["holdInMemory"];
  // 直の送信の記録のロックを引く口。ほかのタブを含め、送っている最中の記録を保留の件数と一覧から除く。無ければ除かない
  locks?: Pick<LockManager, "query">;
};

// 写しの読み出しの結果。value は判定を通った写しと、判定に使った失効の世代。held は保留中のプロジェクトの写しか、
// 記録に入っていない失効があるか世代を読めないとき。none は写しが無いか見られない対象、session はセッションの替わり
type SnapshotRead =
  | { kind: "value"; value: unknown; receivedAt: number; generation: number }
  | { kind: "none" | "held" | "session" };

// フロントの読み書きが使う端末のデータの入口（#28 の詳細設計の「そろえ方」）
// 会話の項目の取り下げで、端末の写しから項目の ID を引く会話
type Conversation = { organizerId: string; projectId: string };

// removed: 送る前の件を消した。held: 送信が始まっていた件を保留の件にした（保留の一覧で確かめる）。
// enqueued: 取り下げの件を送る列に置いた。unconfirmed: 送り終えたが、写しに項目の ID がまだ無く取り下げられない
// フロントの状態の写しの種類と、その対象の ID（利用者ごとの鍵で分かれるので、対象は 1 つだけ。セッションごとに持つものは、対象を分ける）
type ScreenStateKind = "last-conversation" | "selected-team" | "team-places" | "setup-done" | "session-marks" | "system-messages" | "past-sessions" | "feature-flags" | "acceptance-tests";
export const STATE_TARGET = "self";

type WithdrawResult = Awaited<ReturnType<QueueSender["withdraw"]>>;

export type ScreenDevice = {
  begin: Sync["begin"];
  apply: Sync["apply"];
  deny: Sync["deny"];
  readSnapshot(kind: SnapshotKind, targetId: string): Promise<SnapshotRead>;
  // 送る列に置いた件の答えの ID を返す。保存できなければ null
  press(draft: Draft): Promise<string | null>;
  // 送る列の件を取り下げる。会話の投稿の先映しした行も写しから外す。
  // 結果は送り手の取り下げの結果（QueueSender.withdraw）のままで、フロントは "removed" のときだけ項目を消す
  // reason は利用者が取り下げに添えた理由。送信が始まっていた件では、投稿の成功の後の取り下げに載る
  withdraw(answerTag: string, conversation?: Conversation, reason?: string): Promise<WithdrawResult>;
  // フロントの状態（最後に開いた会話など）を端末のキャッシュ（暗号化）に置く。読むときは readSnapshot(kind, STATE_TARGET)。
  // 見られないプロジェクトの値と、セッションが替わった後の値は置かない。置けなくてもフロントは続ける
  remember(kind: ScreenStateKind, value: unknown, targetId?: string): Promise<void>;
  // この会話の投稿と取り下げの件が、送る列から無くなるのを待つ。つながっていなければ、つながって送るまで終わらない
  sent(organizerId: string): Promise<void>;
  // 直に送る書き込みの「送信中」の記録の置き場（保留の件として暗号化して置く）。書き込みの部品（write.ts の createUnconfirmedStore）へ渡す
  records: DirectRecordStore;
  // 確定待ちの件の対象の ID（一覧の行の確定待ちのバッジ）。読めなければ空
  pending(): Promise<readonly string[]>;
  // この対象の確定待ちの件（承認の詳細と問いの、バッジ・期限・取り下げ）。無ければ null
  pendingOf(targetId: string): Promise<{ answerTag: string; deadline: string } | null>;
  // この対象の件を後の送信でサーバーが拒んでいれば、その理由のコードを返し、拒否の知らせを外す。
  // この対象の最後の結果が拒否でなければ null
  takeRejection(targetId: string): string | null;
  // 送る列を読み直すたびと、操作の結果が増えるたびに呼ぶ。pendingOf を引き直す契機
  watch(listener: () => void): () => void;
  // 見られる対象の記録か保留の件数が変わったときだけ呼ぶ。保留の表示にしたフロントは、これを受けて読み直す
  subscribe(listener: () => void): () => void;
};

/**
 * 今ある写しを使わない口。描けない中身の写しが残っていても読み直せるように、この口で結果を置こうとした対象だけ、
 * 写しを読ませる
 */
export function withoutStored(device: ScreenDevice): ScreenDevice {
  const renewed = new Set<string>();
  const keyOf = (s: { kind: SnapshotKind; targetId: string }) => `${s.kind}/${s.targetId}`;
  return {
    ...device,
    async apply(ticket, read, targets, show) {
      for (const target of [...read.snapshots, ...read.missing]) renewed.add(keyOf(target));
      return device.apply(ticket, read, targets, show);
    },
    readSnapshot: async (kind, targetId) => (renewed.has(keyOf({ kind, targetId })) ? device.readSnapshot(kind, targetId) : { kind: "none" }),
  };
}

export type DeviceView = {
  snapshot(): DeviceSnapshot;
  subscribe(listener: () => void): () => void;
  start(): () => void;
  refresh(): Promise<void>;
  press(draft: Draft): Promise<string | null>;
  withdraw(answerTag: string, conversation?: Conversation, reason?: string): Promise<WithdrawResult>;
  // 利用者が読んだ結果の知らせを外す
  dismiss(key: number): void;
  heldStore: HeldStore;
  // 保留の一覧に出す項目。読む前と後にセッションを照合し、外れたら stale
  readHeld(): Promise<HeldView[] | "stale">;
  // 保留の件の中身。送っている最中の記録を除く。セッションが端末の持ち主に合わなければ空。
  // 結果の分からない直の送信の確かめ直し（held-recheck.ts）が読み、中身はフロントに出さない
  heldItems(): Promise<HeldItem[]>;
  stale(): void;
  screen: ScreenDevice;
  /** @internal 起こした回と読み直しが終わるのを待つ */
  idle(): Promise<void>;
};

const RESULT_LIMIT = 5;

// 確定待ちを送る期限
const deadlineOf = (pressedAt: number) => new Date(pressedAt + DEADLINE_MS).toISOString();

export function createDeviceView(d: DeviceViewDeps): DeviceView {
  const { db, log, owner } = d;
  const wallNow = () => d.clock.epochMs();
  const generation = d.generation ?? localGeneration();
  const listeners = new Set<() => void>();
  let state = EMPTY_DEVICE;
  let sequence = 0;
  // 送った件の対象。結果の知らせは対象の ID を持たないので、読んだ件から引く
  const targets = new Map<string, string>();

  // 保留の表示のフロントへ、見られる対象の記録か保留の件数が変わったことを知らせる
  const screenListeners = new Set<() => void>();
  const publish = (next: Partial<DeviceSnapshot>) => {
    const prev = state;
    state = { ...state, ...next };
    for (const listener of listeners) listener();
    if (prev.authzMark !== state.authzMark || prev.held !== state.held) for (const listener of [...screenListeners]) listener();
  };
  const addResult = (entry: Omit<ResultEntry, "key">) =>
    publish({ results: [{ key: ++sequence, ...entry }, ...state.results].slice(0, RESULT_LIMIT) });

  const outbox = createOutbox({ db, clock: d.clock });
  const wait = createSendWait({ db });
  const cache = createCacheStore({ db, wallNow, log, notify: () => d.channel.post() });
  const heldStore = createHeldStore({ db, owner });
  // 送れなかったか結果が分からないままになった保留の件。送っている最中の直の送信の記録は数えず、一覧にも出さない
  const settledHeld = () => withoutSending(() => heldStore.list(), d.locks);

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
    const stored = await wait.readApiTime();
    const inTab = lastDate === null ? null : lastDate.ms + (d.perfNow() - lastDate.since);
    const known = [stored, inTab].filter((ms) => ms !== null);
    return known.length === 0 ? null : Math.floor(Math.max(...known));
  }

  // 別のタブで利用者かセッションが替わっていた。表示済みの件と件数を消してから、起動の照合へ戻す
  const dropStale = () => {
    targets.clear();
    publish({ ...EMPTY_DEVICE, authzMark: state.authzMark + 1 });
    d.onStale();
  };

  let authzIv: Uint8Array | null = null;
  async function reread(): Promise<void> {
    // 復号と、読めない行を保留へ移す処理は、このタブのセッションが端末の持ち主に合うときだけ行う
    if (!(await sessionMatches(db, owner))) return dropStale();
    const { items } = await outbox.readBatch();
    const found = await unreadableQuarantine(db, owner.userId, () => owner.fingerprint, owner.flagged);
    const quarantined = typeof found === "string" ? null : found;
    const held = (await settledHeld()).length + (quarantined?.items.length ?? 0);
    const iv = (await db.get("authz", "authz"))?.iv ?? null;
    // 読んでいる間に替わっていれば、読んだ件を出さない
    if (found === "stale" || !(await sessionMatches(db, owner))) return dropStale();
    for (const item of items) targets.set(item.answerTag, item.targetId);
    const authzChanged = !sameBytes(iv, authzIv);
    authzIv = iv;
    publish({
      authzMark: authzChanged ? state.authzMark + 1 : state.authzMark,
      pending: items
        .filter((item) => item.kind === "confirm")
        .map(({ answerTag, operation, targetId, pressedAt }) => ({
          answerTag,
          operation,
          targetId,
          deadline: deadlineOf(pressedAt),
        })),
      queued: items.filter((item) => item.kind === "queued").length,
      held,
      quarantined,
    });
  }

  // 送る列が変わったかもしれないとき（読み直しの後）に確かめる、送り終わりの待ち
  const sendWaiters = new Set<() => void>();

  // 読み直しは 1 つずつ行う。後に始めた読み直しが、先の古い結果で上書きされないようにする
  let reading: Promise<void> = Promise.resolve();
  const refresh = (): Promise<void> => {
    reading = reading
      .then(reread)
      .catch((error: unknown) => {
        log.warn("端末のデータを読めない", { error: error instanceof Error ? error.name : "unknown" });
      })
      .then(() => {
        for (const check of [...sendWaiters]) check();
      });
    return reading;
  };

  const notify = () => {
    d.channel.post();
    void refresh();
  };

  const sender = createSender({
    db,
    outbox,
    wait,
    cache,
    send,
    clock: d.clock,
    ops: d.ops,
    perfNow: d.perfNow,
    wallNow,
    log,
    notify,
  });
  const sync = createSync({
    db,
    outbox,
    wait,
    cache,
    sender,
    readers: d.readers,
    ops: d.ops,
    owner: () => owner,
    connectivity: d.connectivity,
    document: d.document,
    timers: d.timers,
    wallNow,
    log,
    notify,
    onAuth: d.onAuth,
    onEvent: ({ kind, answerTag, operation, reason }) =>
      addResult({ kind, operation, targetId: targets.get(answerTag) ?? "", reason }),
    onRound: () => void refresh(),
    generation,
    holdInMemory: d.holdInMemory,
  });

  // 写しを出す前の判定は、apply と同じく共有ロックの内側で行う。失効の書き込みはその間に挟まらない
  const readSnapshot = (kind: SnapshotKind, targetId: string): Promise<SnapshotRead> =>
    withAuthzLock("shared", async (): Promise<SnapshotRead> => {
      const guard = await prepareGuard(db, owner);
      if (guard === null) return { kind: "session" };
      const found = await cache.read(kind, targetId);
      if (found === null) return { kind: "none" };
      const current = generation.read();
      if (current === null || (guard.authz?.generation ?? 0) < current) return { kind: "held" };
      const verdicts = projectIdsOf(kind, found.value).map((project) => judgeVisibility(guard.authz, { project }, found.fetchSeq));
      if (verdicts.includes("hold")) return { kind: "held" };
      if (verdicts.includes("drop")) return { kind: "none" };
      // 読んでいる間に替わっていれば、読んだ写しを出さない
      if (!(await sessionMatches(db, owner))) return { kind: "session" };
      return { kind: "value", value: found.value, receivedAt: found.receivedAt, generation: current };
    });

  // 記録を書いたら、保留の件数を読み直し、ほかのタブにも読み直させる
  const records = createDirectRecords({ db, owner, clock: d.clock, notify });

  let sending: Promise<void> = Promise.resolve();
  // つながっている間に押した件は、次の起動の元を待たずに送る。ほかの回が通していれば何もしない
  const sendNow = () => {
    sending = sync.runOnce().then(
      () => {},
      (error: unknown) => log.warn("そろえ方の回が失敗した", { error: error instanceof Error ? error.name : "unknown" }),
    );
  };

  // 会話の投稿と取り下げは、件を足すのと同じトランザクションで会話の写しに先映しする（#28 の Task 12）。投稿は末尾に
  // 答えの ID つきの行を足し、取り下げは項目の行に取り下げた時刻を付ける。
  // 写しが無いか、読んだ後に変わっていれば先映しせずに件だけを足す（読み直しのたびに、そろえ方が送る列の件を重ねる）
  async function projectionOf(draft: Draft): Promise<((tx: GuardedTx) => Promise<boolean>) | undefined> {
    const organizerId = conversationIdOf(draft);
    if (organizerId === null) return undefined;
    const keys = await readOwner(db);
    if (keys === null) return undefined;
    const answerTag = await tagOf(keys.tagKey, draft.localId);
    const pressedAt = d.clock.epochMs();
    const write = await prepareConversationWrite({ db, cache }, owner, organizerId, (rows) =>
      overlayQueuedItem(rows, { ...draft, answerTag, pressedAt }),
    );
    if (write === null) return undefined;
    return async (tx) => {
      await write(tx);
      return true;
    };
  }

  async function press(draft: Draft): Promise<string | null> {
    let answerTag: string;
    try {
      const item = await outbox.enqueue(owner, { ...draft, pressedFloor: await pressedFloor() }, await projectionOf(draft));
      targets.set(item.answerTag, item.targetId);
      answerTag = item.answerTag;
    } catch (error) {
      log.warn("操作を保存できない", { operation: draft.operation, error: error instanceof Error ? error.name : "unknown" });
      const kind = error instanceof MissingCheckError ? "check-missing" : "save-failed";
      addResult({ kind, operation: draft.operation, targetId: draft.targetId });
      return null;
    }
    await refresh();
    d.channel.post();
    if (d.connectivity.online()) sendNow();
    return answerTag;
  }

  // 送る列の件を取り下げる。端末だけにあった会話の投稿なら、先映しした行も会話の写しから外す
  async function withdraw(answerTag: string, conversation?: Conversation, reason?: string): Promise<WithdrawResult> {
    const organizerId = conversation?.organizerId ?? targets.get(answerTag);
    const result = await sender.withdraw(owner, answerTag, conversation, reason);
    if (result === "removed" && organizerId !== undefined) {
      const write = await prepareConversationWrite({ db, cache }, owner, organizerId, (rows) => withoutAnswer(rows, answerTag));
      const guard = write === null ? null : await prepareGuard(db, owner);
      // 外せなかった行は、次の読み直しの置き換えで消える（送る列に件が無いので重ね直さない）
      if (write !== null && guard !== null && (await commitGuarded(guard, write)) !== "committed") {
        log.info("先映しした行を写しから外せなかった", { operation: CREATE });
      }
    }
    await refresh();
    d.channel.post();
    // 取り下げの件を置いた。次の定期の回を待つと、その間に指示が渡って取り下げられなくなる
    if (result === "enqueued" && d.connectivity.online()) sendNow();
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
          sendWaiters.delete(check);
          resolve();
        })().catch((error: unknown) => log.warn("送る列を読めない", { error: error instanceof Error ? error.name : "unknown" }));
      sendWaiters.add(check);
      void sending.then(check);
    });

  async function remember(kind: ScreenStateKind, value: unknown, targetId = STATE_TARGET): Promise<void> {
    try {
      await withAuthzLock("shared", async () => {
        const guard = await prepareGuard(db, owner);
        if (guard === null) return;
        const write = await cache.prepareReplace(guard, kind, targetId, value, await nextSeq(db));
        if (write !== null) await commitGuarded(guard, write);
      });
    } catch (error) {
      log.warn("フロントの状態を保存できない", { kind, error: error instanceof Error ? error.name : "unknown" });
    }
  }

  return {
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    start() {
      const unsubscribe = d.channel.subscribe(() => void refresh());
      const stop = sync.start();
      void refresh();
      return () => {
        unsubscribe();
        stop();
      };
    },
    refresh,
    press,
    withdraw,
    dismiss: (key) => publish({ results: state.results.filter((result) => result.key !== key) }),
    heldStore,
    // フロントへ反映する側は shared の錠で読む。記録はこの錠の間は書き換わらない
    readHeld: () =>
      withAuthzLock("shared", async () => {
        if (!(await sessionMatches(db, owner))) return "stale";
        const keys = await readOwner(db);
        const record = keys === null ? null : await readHeldAuthz(db, keys);
        const items = await settledHeld();
        if (!(await sessionMatches(db, owner))) return "stale";
        return items.map((item) => visibleFieldsOf(item, record));
      }),
    heldItems: async () => ((await sessionMatches(db, owner)) ? settledHeld() : []),
    stale: () => d.onStale(),
    screen: {
      begin: sync.begin,
      apply: sync.apply,
      deny: sync.deny,
      readSnapshot,
      press,
      withdraw,
      remember,
      sent,
      records,
      pending: async () => (await outbox.readBatch()).items.filter((item) => item.kind === "confirm").map((item) => item.targetId),
      async pendingOf(targetId) {
        // 読めない行を保留へ移す読み出しなので、持ち主の照合が外れたタブでは読まない
        if (!(await sessionMatches(db, owner))) return null;
        const found = (await outbox.readBatch()).items.find((item) => item.kind === "confirm" && item.targetId === targetId);
        return found === undefined ? null : { answerTag: found.answerTag, deadline: deadlineOf(found.pressedAt) };
      },
      takeRejection(targetId) {
        // 結果は新しい順に並ぶ
        const latest = state.results.find((result) => result.targetId === targetId);
        if (latest === undefined) return null;
        const rest = state.results.filter((result) => result.targetId !== targetId || result.kind !== "rejected");
        if (rest.length !== state.results.length) publish({ results: rest });
        return latest.kind === "rejected" ? (latest.reason ?? "") : null;
      },
      watch(listener) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      subscribe(listener) {
        screenListeners.add(listener);
        return () => void screenListeners.delete(listener);
      },
    },
    async idle() {
      await sending;
      await sync.idle();
      await reading;
    },
  };
}

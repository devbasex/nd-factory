import type { OperationDef } from "@nd-factory/contracts/operation";
import type { Clock } from "@nd-factory/core/clock";
import type { Logger } from "@nd-factory/core/log";
import type { ApiSender, SessionOwner } from "../offline/api-transport.ts";
import { type GenerationStore, localGeneration } from "../offline/authz-generation.ts";
import { createCacheStore } from "../offline/cache-store.ts";
import type { Connectivity } from "../offline/connectivity.ts";
import { createDirectRecords, type DirectRecordStore } from "../offline/direct-records.ts";
import type { DeviceDb } from "../offline/db.ts";
import type { Owner } from "../offline/guarded-commit.ts";
import { createHeldStore, type HeldItem, type HeldStore, type HeldView } from "../offline/held-store.ts";
import { createOutbox, type Draft, type Together } from "../offline/outbox.ts";
import { createSender } from "../offline/send.ts";
import { createSendWait } from "../offline/send-wait.ts";
import type { SnapshotKind } from "../offline/snapshot-kinds.ts";
import { createSync, type Sync, type SyncDeps, type SyncReaders } from "../offline/sync.ts";
import { createDeviceCopies, type ScreenStateKind, type SnapshotRead } from "./device-copies.ts";
import { type Conversation, createDeviceQueue, trackApiTime, type WithdrawResult } from "./device-queue.ts";
import { createDeviceReading } from "./device-reading.ts";
import { createDeviceState, type DeviceSnapshot, type DeviceState } from "./device-state.ts";

// フロントと端末のデータをつなぐ。送る列・そろえ方を組み、フロントが出す確定待ち・保留の件数・操作の結果を 1 つの値にする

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

// フロントの読み書きが使う端末のデータの入口（#28 の詳細設計の「そろえ方」）
export type ScreenDevice = {
  begin: Sync["begin"];
  apply: Sync["apply"];
  deny: Sync["deny"];
  readSnapshot(kind: SnapshotKind, targetId: string): Promise<SnapshotRead>;
  // 送る列に置いた件の答えの ID を返す。保存できなければ null。
  // more は、まとめて送る件がこの後に続くこと。置くだけにし、続きの最後の件を置いたときに 1 つの回で送る
  press(draft: Draft, more?: boolean): Promise<string | null>;
  // 送る列の件を取り下げる。会話の投稿の先映しした行も写しから外す。
  // 結果は送り手の取り下げの結果（QueueSender.withdraw）のままで、フロントは "removed" のときだけ項目を消す
  // reason は利用者が取り下げに添えた理由。送信が始まっていた件では、投稿の成功の後の取り下げに載る
  withdraw(answerTag: string, conversation?: Conversation, reason?: string): Promise<WithdrawResult>;
  // フロントの状態（最後に開いた会話など）を端末のキャッシュ（暗号化）に置く。読むときは readSnapshot(kind, STATE_TARGET)。
  // 見られないプロジェクトの値と、セッションが替わった後の値は置かない。置けなくてもフロントは続ける
  remember(kind: ScreenStateKind, value: unknown, targetId?: string): Promise<void>;
  // 対象ごとに置いたフロントの状態のうち、対象が targetIds に無いものを消す
  forgetOthers(kind: ScreenStateKind, targetIds: readonly string[]): Promise<void>;
  // この会話の投稿と取り下げの件が、送る列から無くなるのを待つ。つながっていなければ、つながって送るまで終わらない
  sent(organizerId: string): Promise<void>;
  // 直に送る書き込みの「送信中」の記録の置き場（保留の件として暗号化して置く）。書き込みの部品（write.ts の createUnconfirmedStore）へ渡す
  records: DirectRecordStore;
  // 確定待ちの件の対象の ID（一覧の行の確定待ちのバッジ）。読めなければ空
  pending(): Promise<readonly string[]>;
  // この対象の確定待ちの件（承認の詳細と問いの、バッジ・期限・取り下げ）。無ければ null。together は、まとめて押した件だけが持つ
  pendingOf(targetId: string): Promise<{ answerTag: string; deadline: string; together?: Together } | null>;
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

type ScreenParts = {
  sync: Sync;
  copies: ReturnType<typeof createDeviceCopies>;
  queue: ReturnType<typeof createDeviceQueue>;
  records: DirectRecordStore;
  state: DeviceState;
};

// フロントの読み書きの入口を、端末のデータの部品から組む
const screenOf = ({ sync, copies, queue, records, state }: ScreenParts): ScreenDevice => ({
  begin: sync.begin,
  apply: sync.apply,
  deny: sync.deny,
  readSnapshot: copies.readSnapshot,
  press: queue.press,
  withdraw: queue.withdraw,
  remember: copies.remember,
  forgetOthers: copies.forgetOthers,
  sent: queue.sent,
  records,
  pending: queue.pending,
  pendingOf: queue.pendingOf,
  takeRejection: state.takeRejection,
  watch: state.subscribe,
  subscribe: state.subscribeScreen,
});

export function createDeviceView(d: DeviceViewDeps): DeviceView {
  const { db, log, owner } = d;
  const wallNow = () => d.clock.epochMs();
  const generation = d.generation ?? localGeneration();
  const post = () => d.channel.post();
  const state = createDeviceState();

  const outbox = createOutbox({ db, clock: d.clock });
  const wait = createSendWait({ db });
  const cache = createCacheStore({ db, wallNow, log, notify: post });
  const heldStore = createHeldStore({ db, owner });
  const { send, pressedFloor } = trackApiTime({ send: d.send, perfNow: d.perfNow, wait });
  const reading = createDeviceReading({ db, owner, outbox, heldStore, locks: d.locks, state, log, onStale: () => d.onStale() });

  const notify = () => {
    post();
    void reading.refresh();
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
      state.addResult({ kind, operation, targetId: state.targets.get(answerTag) ?? "", reason }),
    onRound: () => void reading.refresh(),
    generation,
    holdInMemory: d.holdInMemory,
  });

  const copies = createDeviceCopies({ db, owner, cache, generation, log });
  // 記録を書いたら、保留の件数を読み直し、ほかのタブにも読み直させる
  const records = createDirectRecords({ db, owner, clock: d.clock, notify });
  const online = () => d.connectivity.online();
  const queue = createDeviceQueue({ db, cache, owner, clock: d.clock, log, outbox, sender, sync, state, reading, pressedFloor, online, post });

  return {
    snapshot: state.snapshot,
    subscribe: state.subscribe,
    start() {
      const unsubscribe = d.channel.subscribe(() => void reading.refresh());
      const stop = sync.start();
      void reading.refresh();
      return () => {
        unsubscribe();
        stop();
      };
    },
    refresh: reading.refresh,
    press: queue.press,
    withdraw: queue.withdraw,
    dismiss: state.dismiss,
    heldStore,
    readHeld: reading.readHeld,
    heldItems: reading.heldItems,
    stale: () => d.onStale(),
    screen: screenOf({ sync, copies, queue, records, state }),
    async idle() {
      await queue.settled();
      await sync.idle();
      await reading.settled();
    },
  };
}

import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import type { ListRow } from "../../app/operations.ts";
import type { ScreenDevice } from "../../app/device-view.ts";
import { limited } from "../../offline/cache-store.ts";

// 手元の会話 1 つの、端末のキャッシュの読み書き（docs/nd-factory/detail/web-data.md の「端末に保存するもの」）。
// 置くのは受けた行とチャンクのままで、解析した表示単位は置かない。書き込みは、そろえ方の入口（begin・apply）を通して暗号化する

type MessageRow = ListRow<"local_messages.list">;
type SessionRow = ListRow<"local_sessions.list">;

/** 見出しと左の一覧を描く行 */
export type SessionRows = {
  machine: ListRow<"machines.list"> | null;
  session: SessionRow;
  agents: readonly SessionRow[];
  siblings: readonly SessionRow[];
};

type Tail = { items: readonly MessageRow[]; older: boolean };

const MESSAGES = "local-messages";
const SESSIONS = "local-sessions";
// 会話が伸び続ける間も、最大 4 MB の写しを読み出しのたびに暗号化し直さない
const SAVE_INTERVAL_MS = 10_000;
const EMPTY: Tail = { items: [], older: false };

export type SessionCache = {
  // 持っている新しい方のチャンク（連番の古い順で、間が抜けない）。older は、これより前がサーバーにあるか
  tail(): Tail;
  replace(items: readonly MessageRow[], older: boolean): void;
  newer(items: readonly MessageRow[]): void;
  // cursor は、items を読んだときの連番（この連番より前を読んだ）
  older(items: readonly MessageRow[], cursor: number, older: boolean): void;
  load(device: ScreenDevice): Promise<{ rows: SessionRows; receivedAt: number } | null>;
  // 書く時期なら、読み出しを送る前の番号を取る
  prepare(device: ScreenDevice | null): Promise<void>;
  commit(rows: SessionRows): void;
  // 間隔を待たずに、まだ書いていない分を書く
  flush(): void;
  // サーバーに会話が無くなった。写しの中身も消す
  clear(device: ScreenDevice | null): void;
};

export function createSessionCache(targetId: string): SessionCache {
  const clock = createClock();
  const log = createLogger({ request_id: "-", fn: "web", endpoint: "web" });
  let tail = EMPTY;
  let savedTail: Tail | null = null;
  let rows: SessionRows | null = null;
  let held: { device: ScreenDevice; ticket: NonNullable<Awaited<ReturnType<ScreenDevice["begin"]>>> } | null = null;
  let due = false;
  let savedAt = 0;
  let chain: Promise<void> = Promise.resolve();

  const setTail = (items: readonly MessageRow[], older: boolean) => {
    const kept = (limited(MESSAGES, { items }) as { items: readonly MessageRow[] }).items;
    tail = { items: kept, older: older || kept.length < items.length };
  };

  // 書けなくても会話は読めるので、失敗は記録だけにする
  const enqueue = (task: () => Promise<void>) => {
    chain = chain.then(task).catch((error: unknown) => {
      log.warn("手元の会話を端末のキャッシュへ置けない", { error: error instanceof Error ? error.name : "unknown" });
    });
  };

  const write = () => {
    if (held === null || rows === null) return;
    const { device, ticket } = held;
    const current = tail;
    const snapshots: Parameters<ScreenDevice["apply"]>[1]["snapshots"] = [{ kind: SESSIONS, targetId, value: rows }];
    if (savedTail !== current) snapshots.push({ kind: MESSAGES, targetId, value: current });
    savedAt = clock.epochMs();
    enqueue(async () => {
      const result = await device.apply(ticket, { kind: "ok", snapshots, lists: [], missing: [] }, [], () => {});
      if (result === "shown" || result === "held") savedTail = current;
    });
  };

  return {
    tail: () => tail,
    replace: setTail,
    newer(items) {
      const last = tail.items.at(-1)?.seq ?? -1;
      const fresh = items.filter((row) => row.seq > last);
      if (fresh.length > 0) setTail([...tail.items, ...fresh], tail.older);
    },
    older(items, cursor, older) {
      const first = tail.items[0]?.seq;
      // 持っている範囲と続かないページは足さない（間の抜けた写しを作らない）
      if (first === undefined || cursor < first) return;
      setTail([...items.filter((row) => row.seq < first), ...tail.items], older);
    },
    async load(device) {
      const sessions = await device.readSnapshot(SESSIONS, targetId);
      const messages = await device.readSnapshot(MESSAGES, targetId);
      if (sessions.kind !== "value" || messages.kind !== "value") return null;
      const found = sessions.value as SessionRows | { session: null };
      if (found.session === null) return null;
      tail = messages.value as Tail;
      return { rows: found, receivedAt: sessions.receivedAt };
    },
    async prepare(device) {
      if (device === null || (held?.device === device && clock.epochMs() - savedAt < SAVE_INTERVAL_MS)) return;
      if (held?.device !== device) savedTail = null;
      const ticket = await device.begin().catch(() => null);
      held = ticket === null ? null : { device, ticket };
      due = held !== null;
    },
    commit(next) {
      rows = next;
      if (!due) return;
      due = false;
      write();
    },
    flush: write,
    clear(device) {
      rows = null;
      tail = EMPTY;
      if (device === null) return;
      enqueue(async () => {
        const ticket = await device.begin();
        if (ticket === null) return;
        const snapshots = [
          { kind: SESSIONS, targetId, value: { session: null } },
          { kind: MESSAGES, targetId, value: EMPTY },
        ] as const;
        await device.apply(ticket, { kind: "ok", snapshots: [...snapshots], lists: [], missing: [] }, [], () => {});
      });
    },
  };
}

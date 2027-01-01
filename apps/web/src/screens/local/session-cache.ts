import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { useEffect, useRef } from "react";
import type { ListRow } from "../../app/operations.ts";
import type { ScreenDevice } from "../../app/device-view.ts";
import { limited } from "../../offline/cache-store.ts";
import { sessionKey } from "./group-sessions.ts";

// 手元の会話 1 つの、端末のキャッシュの読み書き（docs/nd-factory/detail/web-data.md の「端末に保存するもの」）。
// 置くのは受けた行とチャンクのままで、解析した表示単位は置かない。書き込みは、そろえ方の入口（begin・apply）を通して暗号化する

type MessageRow = ListRow<"local_messages.list">;
type SessionRow = ListRow<"local_sessions.list">;

/** 見出しを描く行 */
export type SessionRows = {
  machine: ListRow<"machines.list"> | null;
  session: SessionRow;
  agents: readonly SessionRow[];
};

type Tail = { items: readonly MessageRow[]; older: boolean };

const MESSAGES = "local-messages";
const SESSIONS = "local-sessions";
// 会話が伸び続ける間も、最大 4 MB の写しを読み出しのたびに暗号化し直さない
const SAVE_INTERVAL_MS = 10_000;
/** 端末のキャッシュを待つ上限。過ぎたら、キャッシュ無しで会話を読む @internal */
export const CACHE_WAIT_MS = 5_000;
const EMPTY: Tail = { items: [], older: false };

/** work を CACHE_WAIT_MS まで待つ。過ぎたら null を返し、後から届いた結果は使わない */
async function withinWait<T>(work: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CACHE_WAIT_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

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
  // 番号を頼んで、まだ返っていない相手。返らないままなら、読み直しのたびに待ち直さない
  let asking: ScreenDevice | null = null;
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
      const result = await device.apply(ticket, { kind: "ok", snapshots, missing: [] }, [], () => {});
      if (result === "shown" || result === "held") savedTail = current;
    });
  };

  return {
    tail: () => tail,
    replace: setTail,
    newer(items) {
      const last = tail.items.at(-1)?.seq ?? Number.NEGATIVE_INFINITY;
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
      const read = async () => ({ sessions: await device.readSnapshot(SESSIONS, targetId), messages: await device.readSnapshot(MESSAGES, targetId) });
      const snapshots = await withinWait(read());
      if (snapshots === null) return null;
      const { sessions, messages } = snapshots;
      if (sessions.kind !== "value" || messages.kind !== "value") return null;
      const found = sessions.value as SessionRows | { session: null };
      if (found.session === null) return null;
      tail = messages.value as Tail;
      return { rows: found, receivedAt: sessions.receivedAt };
    },
    async prepare(device) {
      if (device === null || asking === device || (held?.device === device && clock.epochMs() - savedAt < SAVE_INTERVAL_MS)) return;
      if (held?.device !== device) savedTail = null;
      asking = device;
      const begun = device
        .begin()
        .catch(() => null)
        .finally(() => {
          if (asking === device) asking = null;
        });
      const ticket = await withinWait(begun);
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
        await device.apply(ticket, { kind: "ok", snapshots: [...snapshots], missing: [] }, [], () => {});
      });
    },
  };
}

type Listed = { machines: readonly ListRow<"machines.list">[]; sessions: readonly SessionRow[] };

/** 読み直した一覧からマシンが消えたら（登録を解除したら）、そのマシンの会話の写しを消す。つながらない間も読めなくする */
export function useForgetRemovedMachines(device: ScreenDevice | null, listed: Listed | null): void {
  const last = useRef(listed);
  useEffect(() => {
    if (listed === null) return;
    const before = last.current;
    last.current = listed;
    if (before === null || before === listed || device === null) return;
    const kept = new Set(listed.machines.map((machine) => machine.machine_id));
    const removed = new Set(before.machines.map((machine) => machine.machine_id).filter((id) => !kept.has(id)));
    for (const row of before.sessions) {
      if (removed.has(row.machine_id) && row.agent_id === null) createSessionCache(sessionKey(row)).clear(device);
    }
  }, [device, listed]);
}

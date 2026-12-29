import { createClock } from "@nd-factory/core/clock";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScreenDevice } from "../../app/device-view.ts";
import { STATE_TARGET } from "../../app/device-copies.ts";
import type { ListRow, RouteClient } from "../../app/operations.ts";
import { startForegroundPolling } from "../shared/foreground-polling.ts";
import { onStaleReads } from "../shared/stale-reads.ts";
import { untilCleanup } from "../shared/until-cleanup.ts";

// 止まった置き場の会話（過去のセッション）の読み出し（#1267）。枠の一覧の最初の描画と 5 秒ごとの読み直しは動いている置き場の会話だけを読み、
// こちらは、過去のセッション（R25）を開いている間・左の列を下端まで読み進めている間・一覧に無い会話を開いている間だけ読む

type SessionRow = ListRow<"local_sessions.list">;

/**
 * 止まった置き場の会話を読み直す間隔。1 回で 30 日分の会話を全部読み、DynamoDB の読み取りの費用の多くを占めるので、長くする（docs/nd-factory/detail/cost.md の「読み取りの多い操作」）。
 * 会話が増えるのは置き場が止まったときなので、そのときは間隔を待たずに読み直す
 */
/** @internal */
export const PAST_POLL_MS = 600_000;

/** まだ 1 度も読めていない間の間隔。1 回の失敗で、一覧に無い会話のつながりが長く引けないままにならないよう、短くする（#1901） */
const PAST_RETRY_MS = 5_000;

/** idle は読んでいない（求められていないか、つながらない）、loading は最初の読み出しの途中、error は読めなかった */
export type PastKind = "idle" | "loading" | "ready" | "error";

export type PastFeed = {
  // 止まった置き場の会話。読めたものも端末の写しも無ければ null
  rows: readonly SessionRow[] | null;
  kind: PastKind;
  // 読みたい間だけ呼び、返す関数で止める。呼ぶ側が 1 つでもある間、すぐ 1 回読み、その後は PAST_POLL_MS（1 度も読めていない間は PAST_RETRY_MS）ごとに読み直す
  watch: () => () => void;
};

type Stored = { items: SessionRow[] };

/** active は、サーバーから読めた動いている置き場の会話。読めていないか、端末の写しを出している間は null */
export function usePastSessions(client: RouteClient<"R2">, device: ScreenDevice | null, online: boolean, active: readonly SessionRow[] | null): PastFeed {
  const [watchers, setWatchers] = useState(0);
  const [read, setRead] = useState<{ rows: readonly SessionRow[] | null; kind: PastKind }>({ rows: null, kind: "idle" });
  // 書く操作が済んで一覧が古くなったか、置き場が止まったら、読み直しを始め直す
  const [round, setRound] = useState(0);
  useEffect(() => onStaleReads(["local_sessions.list"], () => setRound((n) => n + 1)), []);
  // 動いている方から消えた置き場は、止まったか削除された。次の間隔まで、どちらの一覧にも出ないままにしない
  const activePlaces = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    if (active === null) return;
    const places = new Set(active.map(placeOf));
    const before = activePlaces.current;
    activePlaces.current = places;
    if (before !== null && [...before].some((place) => !places.has(place))) setRound((n) => n + 1);
  }, [active]);
  // 前に読めた写しは、通信を待たずに端末から出す
  useEffect(() => {
    if (device === null) return;
    return untilCleanup(device.readSnapshot("past-sessions", STATE_TARGET), (found) => {
      if (found.kind === "value") setRead((prev) => (prev.rows === null ? { ...prev, rows: (found.value as Stored).items } : prev));
    });
  }, [device]);
  const wanted = watchers > 0;
  const intervalMs = read.kind === "ready" ? PAST_POLL_MS : PAST_RETRY_MS;
  // 端末のデータは開くのが読み出しより遅れることがある。開いたときに読み直さないよう、置くときに今のものを使う
  const deviceRef = useRef(device);
  deviceRef.current = device;
  // 最後に読めた時刻と、そのときの round。求める側が入れ替わっても、ページへ戻っても、間隔の内で round が変わっていなければ読み直さない
  const lastRead = useRef<{ at: number; round: number } | null>(null);
  useEffect(() => {
    if (!wanted || !online) return;
    let alive = true;
    const clock = createClock();
    let starting = true;
    const load = async (resumed: boolean, signal: AbortSignal) => {
      // すぐ読む 1 回と、ページへ戻ったときの 1 回だけを飛ばす。間隔ごとの読み直しは飛ばさない
      const last = lastRead.current;
      const recent = (starting || resumed) && last !== null && last.round === round && clock.epochMs() - last.at < PAST_POLL_MS;
      starting = false;
      if (recent) return;
      if (alive) setRead((prev) => (prev.kind === "ready" ? prev : { ...prev, kind: "loading" }));
      const reply = await client.call("local_sessions.list", [{ state: "ended" }]);
      signal.throwIfAborted();
      const first = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
      if (first === undefined || !first.ok) {
        // 読めた値があれば残す
        if (alive) setRead((prev) => (prev.kind === "ready" ? prev : { ...prev, kind: "error" }));
        throw new Error("read");
      }
      if (!alive) return;
      lastRead.current = { at: clock.epochMs(), round };
      setRead({ rows: first.items, kind: "ready" });
      void deviceRef.current?.remember("past-sessions", { items: first.items } satisfies Stored);
    };
    const stop = startForegroundPolling(load, intervalMs);
    return () => {
      alive = false;
      stop();
    };
  }, [client, online, wanted, round, intervalMs]);
  const watch = useCallback(() => {
    setWatchers((n) => n + 1);
    return () => setWatchers((n) => n - 1);
  }, []);
  return useMemo(() => ({ ...read, watch }), [read, watch]);
}

const placeOf = (row: Pick<SessionRow, "machine_id" | "container_id">): string => `${row.machine_id}/${row.container_id}`;

/** 動いている置き場の会話に、止まった置き場の会話を足す。読んだ時刻の違いで同じ置き場が両方にあれば、5 秒ごとに読む動いている方を採る */
export function withPast(active: readonly SessionRow[], past: readonly SessionRow[] | null): readonly SessionRow[] {
  if (past === null || past.length === 0) return active;
  const places = new Set(active.map(placeOf));
  return [...active, ...past.filter((row) => !places.has(placeOf(row)))];
}

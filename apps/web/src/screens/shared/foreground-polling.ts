import { createClock } from "@nd-factory/core/clock";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { RESPONSE_TIMEOUT_MS } from "../../offline/deadline.ts";

// ページが見えている間だけ、間隔ごとに読む（#399 の設計書の決定 11）。
// `visibilitychange` で hidden になったらタイマーを止め、visible に戻ったらすぐ 1 回読んでから間隔の読み出しを再開する。
// ウィンドウのフォーカス（focus・blur）は見ない（別のウィンドウを前に出しても、ページが見えていれば読み続ける）。
// 前の読み出しが終わるまで次を始めない。読み出しの途中で visible に戻ったら、終わった後にもう 1 回読む
// （途中の読み出しは戻る前の値を持ち帰りうるので、捨てると次の間隔まで古い値が残る）。読み出しの失敗（reject）では止めず、次の間隔で読み直す。
// visible に戻ったとき、前の読み出しが RESPONSE_TIMEOUT_MS より長く終わっていなければ、失敗として見切り、待たずに読む

/**
 * 1 回の読み出し。resumed は、間隔の読み出しではなく、ページが見える状態へ戻ったための読み出しか。
 * signal は、この読み出しが見切られたら中断になる。応答を受けたら、値を表示へ反映する前に確かめる（後から届いた古い応答で、新しい表示を上書きしない）
 */
export type ForegroundRead = (resumed: boolean, signal: AbortSignal) => Promise<void>;

/**
 * React の外（開いたサブエージェントの会話の読み出しなど）から使う入口。止める関数を返す。
 * onResult は、読み出しの成功（true）と失敗（false）のたびに呼ばれる
 */
export function startForegroundPolling(read: ForegroundRead, intervalMs: number, onResult: (ok: boolean) => void = () => {}): () => void {
  let alive = true;
  const clock = createClock();
  // 途中の読み出し
  let running: { since: number; canceller: AbortController } | null = null;
  // 読み出しの途中で visible に戻った。終わったらもう 1 回読む
  let again = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = async (resumed: boolean) => {
    if (running !== null) {
      if (!resumed || clock.epochMs() - running.since < RESPONSE_TIMEOUT_MS) {
        again ||= resumed;
        return;
      }
      running.canceller.abort();
      onResult(false);
    }
    const mine = { since: clock.epochMs(), canceller: new AbortController() };
    running = mine;
    // 見切られた読み出しの結果は、後から届いても使わない
    const report = (ok: boolean) => {
      if (alive && running === mine) onResult(ok);
    };
    try {
      await read(resumed, mine.canceller.signal);
      report(true);
    } catch {
      report(false);
    } finally {
      if (running === mine) running = null;
      if (running === null && again) {
        again = false;
        void tick(true);
      }
    }
  };
  const stop = () => {
    again = false;
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };
  const start = (resumed: boolean) => {
    stop();
    void tick(resumed);
    timer = setInterval(() => void tick(false), intervalMs);
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") start(true);
    else stop();
  };

  if (document.visibilityState === "visible") start(false);
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    alive = false;
    stop();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

/**
 * 読み直しを置いた欄が見えているか。パネルの配置で選んでいないタブ（docs/nd-factory/panel-layout.md の「見えないパネル」）は偽にし、
 * その中の読み直しを止める。見えるようになったら、ページが見えるようになったときと同じく、すぐ 1 回読んでから続ける
 */
export const PollingShownContext = createContext(true);

export type ForegroundPolling = {
  // 最後に読み出しに成功した時刻（端末の時計。ミリ秒）。まだ読めていなければ null
  lastReadAt: number | null;
  // 直近の読み出しが成功したか（失敗したら偽。次の成功で真に戻る）
  online: boolean;
};

/** hiddenToo は、置いた欄が見えていなくても読み続けるか（中身をほかの見えているパネルに出しているとき） */
export function useForegroundPolling(read: ForegroundRead, intervalMs: number, hiddenToo = false): ForegroundPolling {
  const [state, setState] = useState<ForegroundPolling>({ lastReadAt: null, online: true });
  const shown = useContext(PollingShownContext) || hiddenToo;
  // 読み出しの関数が替わっても、タイマーを作り直さない
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  }, [read]);

  useEffect(
    () =>
      shown
        ? startForegroundPolling(
            (resumed, signal) => readRef.current(resumed, signal),
            intervalMs,
            (ok) => setState((prev) => (ok ? { lastReadAt: createClock().epochMs(), online: true } : { ...prev, online: false })),
          )
        : undefined,
    [intervalMs, shown],
  );

  return state;
}

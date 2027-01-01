import { createClock } from "@nd-factory/core/clock";
import { createContext, type RefObject, useContext, useEffect, useRef, useState } from "react";
import { RESPONSE_TIMEOUT_MS } from "../../offline/deadline.ts";

// ページが見えている間だけ、間隔ごとに読む（#399 の設計書の決定 11）。
// `visibilitychange` で hidden になったらタイマーを止め、visible に戻ったらすぐ 1 回読んでから間隔の読み出しを再開する。
// ウィンドウのフォーカス（focus・blur）は見ない（別のウィンドウを前に出しても、ページが見えていれば読み続ける）。
// 前の読み出しが終わるまで次を始めない。読み出しの途中で visible に戻ったら、終わった後にもう 1 回読む
// （途中の読み出しは戻る前の値を持ち帰りうるので、捨てると次の間隔まで古い値が残る）。読み出しの失敗（reject）では止めず、次の間隔で読み直す。
// 前の読み出しが RESPONSE_TIMEOUT_MS を過ぎても終わらなければ、失敗として見切り、次を始める。間隔の読み出しで続けて見切るときは、
// 待つ長さを MAX_PATIENCE 倍まで延ばす（要求を何本も続ける遅い読み出しが、見切りの繰り返しで終わらなくなるのを防ぐ）

const MAX_PATIENCE = 4;

/**
 * 1 回の読み出し。resumed は、間隔の読み出しではなく、ページが見える状態へ戻ったための読み出しか。
 * signal は、この読み出しが見切られたら中断になる。応答を受けたら、値を表示へ反映する前に確かめる（後から届いた古い応答で、新しい表示を上書きしない）
 */
export type ForegroundRead = (resumed: boolean, signal: AbortSignal) => Promise<void>;

/** 止める関数。now は、間隔を待たずに 1 回読む。読み出しの途中なら、終わった後にもう 1 回読む。見えていない間は何もしない */
export type ForegroundStop = (() => void) & { readonly now: () => void };

/**
 * React の外（開いたサブエージェントの会話の読み出しなど）から使う入口。止める関数を返す。
 * onResult は、読み出しの成功（true）と失敗（false）のたびに呼ばれる
 */
export function startForegroundPolling(read: ForegroundRead, intervalMs: number, onResult: (ok: boolean) => void = () => {}): ForegroundStop {
  let alive = true;
  const clock = createClock();
  // 途中の読み出し
  let running: { since: number; canceller: AbortController } | null = null;
  // 読み出しの途中で visible に戻った。終わったらもう 1 回読む
  let again = false;
  // 間隔の読み出しで、RESPONSE_TIMEOUT_MS の何倍まで待つか。見切るたびに延ばし、読み出しが終わったら戻す
  let patience = 1;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = async (resumed: boolean) => {
    if (running !== null) {
      if (clock.epochMs() - running.since < RESPONSE_TIMEOUT_MS * (resumed ? 1 : patience)) {
        again ||= resumed;
        return;
      }
      patience = Math.min(patience * 2, MAX_PATIENCE);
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
      if (running === mine) {
        running = null;
        patience = 1;
      }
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
  const end = () => {
    alive = false;
    stop();
    document.removeEventListener("visibilitychange", onVisibility);
  };
  return Object.assign(end, { now: () => void (timer !== null && tick(true)) });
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

/** hiddenToo は、置いた欄が見えていなくても読み続けるか（中身をほかの見えているパネルに出しているとき）。now には、間隔を待たずに 1 回読む口を入れる */
export function useForegroundPolling(read: ForegroundRead, intervalMs: number, hiddenToo = false, now?: RefObject<() => void>): ForegroundPolling {
  const [state, setState] = useState<ForegroundPolling>({ lastReadAt: null, online: true });
  const shown = useContext(PollingShownContext) || hiddenToo;
  // 読み出しの関数が替わっても、タイマーを作り直さない
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  }, [read]);

  useEffect(() => {
    if (!shown) return;
    const stop = startForegroundPolling(
      (resumed, signal) => readRef.current(resumed, signal),
      intervalMs,
      (ok) => setState((prev) => (ok ? { lastReadAt: createClock().epochMs(), online: true } : { ...prev, online: false })),
    );
    if (now !== undefined) now.current = stop.now;
    return () => {
      if (now !== undefined) now.current = () => {};
      stop();
    };
  }, [intervalMs, shown, now]);

  return state;
}

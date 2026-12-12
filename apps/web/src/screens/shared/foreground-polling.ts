import { createClock } from "@nd-factory/core/clock";
import { useEffect, useRef, useState } from "react";

// 画面が見えている間だけ、間隔ごとに読む（#399 の設計書の決定 11）。
// `visibilitychange` で hidden になったらタイマーを止め、visible に戻ったらすぐ 1 回読んでから間隔の読み出しを再開する。
// ウィンドウのフォーカス（focus・blur）は見ない（別のウィンドウを前に出しても、画面が見えていれば読み続ける）。
// 前の読み出しが終わるまで次を始めない。読み出しの失敗（reject）では止めず、次の間隔で読み直す

/**
 * React の外（開いたサブエージェントの会話の読み出しなど）から使う入口。止める関数を返す。
 * onResult は、読み出しの成功（true）と失敗（false）のたびに呼ばれる
 */
export function startForegroundPolling(read: () => Promise<void>, intervalMs: number, onResult: (ok: boolean) => void = () => {}): () => void {
  let alive = true;
  let running = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await read();
      if (alive) onResult(true);
    } catch {
      if (alive) onResult(false);
    } finally {
      running = false;
    }
  };
  const stop = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };
  const start = () => {
    stop();
    void tick();
    timer = setInterval(() => void tick(), intervalMs);
  };
  const onVisibility = () => {
    if (document.visibilityState === "visible") start();
    else stop();
  };

  if (document.visibilityState === "visible") start();
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    alive = false;
    stop();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

export type ForegroundPolling = {
  // 最後に読み出しに成功した時刻（端末の時計。ミリ秒）。まだ読めていなければ null
  lastReadAt: number | null;
  // 直近の読み出しが成功したか（失敗したら偽。次の成功で真に戻る）
  online: boolean;
};

export function useForegroundPolling(read: () => Promise<void>, intervalMs: number): ForegroundPolling {
  const [state, setState] = useState<ForegroundPolling>({ lastReadAt: null, online: true });
  // 読み出しの関数が替わっても、タイマーを作り直さない
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  }, [read]);

  useEffect(
    () =>
      startForegroundPolling(
        () => readRef.current(),
        intervalMs,
        (ok) => setState((prev) => (ok ? { lastReadAt: createClock().epochMs(), online: true } : { ...prev, online: false })),
      ),
    [intervalMs],
  );

  return state;
}

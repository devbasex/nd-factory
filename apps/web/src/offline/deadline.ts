import { createClock } from "@nd-factory/core/clock";

// 返事の来ない要求を終える期限（docs/nd-factory/detail/web-data.md の「返事の来ない読み出し」）。
// API の要求・会話の Worker への要求・見える状態へ戻ったときの読み直しが、同じ長さを使う

/** 返事か続きが来ないまま待つ上限。API の関数のタイムアウト（10 秒）と、書き込みの冪等キーのリース（20 秒）より長くする */
export const RESPONSE_TIMEOUT_MS = 30_000;

export type Deadline = {
  /** 続きが届いた。ここから数え直す */
  extend(): void;
  stop(): void;
};

/**
 * RESPONSE_TIMEOUT_MS の間に extend も stop も呼ばれなければ、onExpire を 1 回呼ぶ。
 * スリープと裏のタブではタイマーが止まるか遅れるので、ページが見える状態へ戻ったときにも、経った時間を時計で確かめる
 */
export function startDeadline(onExpire: () => void): Deadline {
  const clock = createClock();
  // Service Worker と Node.js には document が無い
  const page = globalThis.document as Document | undefined;
  let since = clock.epochMs();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    page?.removeEventListener("visibilitychange", onVisibility);
  };
  const expire = () => {
    stop();
    onExpire();
  };
  const onVisibility = () => {
    if (page?.visibilityState === "visible" && clock.epochMs() - since >= RESPONSE_TIMEOUT_MS) expire();
  };
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, RESPONSE_TIMEOUT_MS);
  };
  arm();
  page?.addEventListener("visibilitychange", onVisibility);
  return {
    extend() {
      since = clock.epochMs();
      arm();
    },
    stop,
  };
}

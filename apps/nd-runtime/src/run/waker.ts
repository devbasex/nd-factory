// `run` の繰り返しの待ち。通知で切り上げられる

export type Waker = { wake: () => void; wait: (ms: number) => Promise<void> };

/** 待ちを、通知（ファイルの変化・`wake`・止める合図）で切り上げられるようにする */
export function createWaker(sleep: (ms: number, signal?: AbortSignal) => Promise<void>): Waker {
  let pending = false;
  let resolveWait: (() => void) | null = null;
  return {
    wake: () => {
      pending = true;
      resolveWait?.();
    },
    wait: async (ms) => {
      if (pending) {
        pending = false;
        return;
      }
      const abandoned = new AbortController();
      await Promise.race([
        sleep(ms, abandoned.signal),
        new Promise<void>((resolve) => {
          // 切り上げた待ちを残さない（残すと、処理の途中でもまだ待っているように見え、タイマーも溜まる）
          resolveWait = () => {
            abandoned.abort();
            resolve();
          };
        }),
      ]);
      resolveWait = null;
      pending = false;
    },
  };
}

/** 既定の待ち。止める合図で、タイマーを残さずに捨てる */
export function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });
}

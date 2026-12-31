import { AsyncLocalStorage } from "node:async_hooks";
import type * as React from "react";
import { afterEach, aroundEach, vi } from "vitest";

// 時間切れになったテストを、そこで終わらせる。
// Vitest は時間切れのテストの本体を止めない。React の act は、終わっていない act の深さを全体で 1 つだけ持つので、前のテストの act が
// 残ると、後のテストの act はその内側と扱われ、描画を流さなくなる。同じファイルの残りがすべて落ちる（#3752）

const caller = new AsyncLocalStorage<AbortSignal>();
let current: AbortSignal | undefined;

aroundEach((runTest, { signal }) => {
  current = signal;
  return caller.run(signal, runTest);
});

// 後片付けは逆の順に動くので、これはテストのファイルの afterEach の後になる
afterEach(() => void vi.useRealTimers());

/** 時間切れになったら、終わらない work を待たずに落とす。時間切れの後に始めたもの（後片付け）はそのまま待つ */
function orTimedOut(work: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

vi.mock("react", async (original) => {
  const react = await original<typeof React>();
  const act = (body: () => unknown) => {
    const signal = caller.getStore();
    if (signal?.aborted && signal !== current) throw new Error("時間切れで終わったテストの続きを止めた");
    return react.act(() => {
      const work = body();
      return signal !== undefined && work instanceof Promise ? orTimedOut(work, signal) : (work as Promise<unknown>);
    });
  };
  return { ...react, act };
});

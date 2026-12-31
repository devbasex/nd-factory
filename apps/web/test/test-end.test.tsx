import { act, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 時間切れのテストの後片付け（support/test-end.setup.ts。#3752）。時間切れを `it.fails` と短い期限で作り、すぐ後のテストで、残っていないことを見る。
// 前のテストからの漏れを見るので、並びに意味がある

function Counter() {
  const [count, setCount] = useState(0);
  const [seen, setSeen] = useState(-1);
  useEffect(() => setSeen(count), [count]);
  return <button onClick={() => setCount(count + 1)}>{`数 ${count} 効果 ${seen}`}</button>;
}

function expectDraws(): void {
  const { host } = render(<Counter />);
  expect(host.textContent).toBe("数 0 効果 0");
  click(buttonNamed(host, "数 0"));
  expect(host.textContent).toBe("数 1 効果 1");
}

const originalFetch = globalThis.fetch;
const originalNow = performance.now;

afterEach(unmountAll);

describe("時間切れのテストの後", () => {
  it.fails("act の中で、進まない偽のタイマーを待ったまま時間切れになる", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", () => {});
    vi.spyOn(performance, "now").mockReturnValue(0);
    render(<Counter />);
    await act(() => new Promise<void>((resolve) => void setTimeout(resolve, 1_000)));
  }, 20);

  it("描画・タイマー・差し替えが残らず、次の描画が流れる", () => {
    expect(document.body.childElementCount).toBe(0);
    expect(vi.isFakeTimers()).toBe(false);
    expect(globalThis.fetch).toBe(originalFetch);
    expect(performance.now).toBe(originalNow);
    expectDraws();
  });

  let goOn = () => {};
  const gate = new Promise<void>((resolve) => (goOn = resolve));
  let tell: (error: unknown) => void = () => {};
  const stopped = new Promise<unknown>((resolve) => (tell = resolve));
  it.fails("act の外で待ったまま時間切れになり、次のテストの間に続きが動く", async () => {
    await gate;
    try {
      unmountAll();
    } catch (error) {
      tell(error);
    }
  }, 20);

  it("続きは止まり、今のテストの描画を消さない", async () => {
    const { host } = render(<Counter />);
    goOn();
    expect(await stopped).toBeInstanceOf(Error);
    expect(host.isConnected).toBe(true);
    expect(host.textContent).toBe("数 0 効果 0");
    expectDraws();
  });
});

// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ForegroundRead, PollingShownContext, useForegroundPolling } from "../src/screens/shared/foreground-polling.ts";
import { useShownReload } from "../src/screens/shared/visible-reload.ts";
import type { ScreenIo } from "../src/app/operations.ts";
import { RESPONSE_TIMEOUT_MS } from "../src/offline/deadline.ts";
import { RELOAD_INTERVAL_MS } from "../src/offline/sync.ts";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let state: "visible" | "hidden" = "visible";
const setVisibility = (next: "visible" | "hidden") => {
  state = next;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

type Probe = { lastReadAt: number | null; online: boolean };
const probe: Probe = { lastReadAt: null, online: true };

function Harness({ read, hiddenToo }: { read: ForegroundRead; hiddenToo: boolean }) {
  const result = useForegroundPolling(read, 2000, hiddenToo);
  probe.lastReadAt = result.lastReadAt;
  probe.online = result.online;
  return null;
}

let unmount: (() => void) | null = null;
let showPanel: (shown: boolean) => void = () => {};
function mount(read: ForegroundRead, shown = true, hiddenToo = false) {
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = (value: boolean) =>
    root.render(
      <PollingShownContext value={value}>
        <Harness read={read} hiddenToo={hiddenToo} />
      </PollingShownContext>,
    );
  act(() => render(shown));
  showPanel = (value) => act(() => render(value));
  unmount = () => act(() => root.unmount());
}

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  vi.useFakeTimers();
  state = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
});
afterEach(() => {
  unmount?.();
  unmount = null;
  vi.useRealTimers();
});

describe("useForegroundPolling", () => {
  it("マウントのときに visible ならすぐ 1 回読み、その後 2 秒ごとに読む", async () => {
    const read = vi.fn(async () => {});
    mount(read);
    await advance(0);
    expect(read).toHaveBeenCalledTimes(1);
    await advance(2000);
    expect(read).toHaveBeenCalledTimes(2);
    await advance(4000);
    expect(read).toHaveBeenCalledTimes(4);
    expect(probe.lastReadAt).not.toBeNull();
  });

  it("visibilitychange で hidden にすると、その後の間隔で読まない", async () => {
    const read = vi.fn(async () => {});
    mount(read);
    await advance(0);
    setVisibility("hidden");
    read.mockClear();
    await advance(10_000);
    expect(read).toHaveBeenCalledTimes(0);
  });

  it("visible に戻すと、間隔を待たずにすぐ 1 回読み、その後 2 秒ごとに戻る", async () => {
    const read = vi.fn(async () => {});
    mount(read);
    await advance(0);
    setVisibility("hidden");
    await advance(10_000);
    read.mockClear();
    setVisibility("visible");
    await advance(0);
    expect(read).toHaveBeenCalledTimes(1);
    await advance(2000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("マウントのときに hidden なら読まない", async () => {
    state = "hidden";
    const read = vi.fn(async () => {});
    mount(read);
    await advance(10_000);
    expect(read).toHaveBeenCalledTimes(0);
  });

  it("blur だけでは止まらない", async () => {
    const read = vi.fn(async () => {});
    mount(read);
    await advance(0);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    read.mockClear();
    await advance(4000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("前の読み出しが終わるまで次を始めない", async () => {
    let finish: () => void = () => {};
    const read = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    mount(read);
    await advance(0);
    await advance(6000);
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish();
    });
    await advance(2000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("読み出しの途中で visible に戻ったら、その読み出しが終わった後に、間隔を待たずにもう 1 回だけ読む", async () => {
    const finishes: (() => void)[] = [];
    const read = vi.fn(() => new Promise<void>((resolve) => void finishes.push(resolve)));
    mount(read);
    await advance(0);
    setVisibility("visible");
    setVisibility("visible");
    await advance(0);
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => finishes[0]?.());
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => finishes[1]?.());
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("読み出しの途中で visible に戻っても、終わる前に hidden にするかアンマウントすれば、もう 1 回は読まない", async () => {
    for (const leave of [() => setVisibility("hidden"), () => unmount?.()]) {
      state = "visible";
      let finish: () => void = () => {};
      const read = vi.fn(() => new Promise<void>((resolve) => void (finish = resolve)));
      mount(read);
      await advance(0);
      setVisibility("visible");
      leave();
      await act(async () => finish());
      expect(read).toHaveBeenCalledTimes(1);
      unmount?.();
      unmount = null;
    }
  });

  it("期限より長く終わらない読み出しは、visible に戻ったときに失敗として見切り、待たずに読む。見切った読み出しの結果は、後から届いても使わない（#3469）", async () => {
    const reads: { signal: AbortSignal; resolve: () => void; reject: (error: Error) => void }[] = [];
    mount((_resumed, signal) => new Promise<void>((resolve, reject) => void reads.push({ signal, resolve, reject })));
    await advance(0);
    // スリープの間はタイマーが進まず、時計だけが進む
    vi.setSystemTime(Date.now() + RESPONSE_TIMEOUT_MS - 1);
    setVisibility("visible");
    expect(reads).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1);
    setVisibility("visible");
    expect(reads.map(({ signal }) => signal.aborted)).toEqual([true, false]);
    expect(probe.online).toBe(false);

    await act(async () => reads[0]!.resolve());
    expect(probe).toEqual({ lastReadAt: null, online: false });
    // 見切った読み出しが終わっても、途中の読み出しに重ねて始めない
    await advance(2000);
    expect(reads).toHaveLength(2);
    await act(async () => reads[1]!.resolve());
    expect(probe.online).toBe(true);
  });

  it("見えている間も、期限まで終わらない読み出しは失敗として見切り、次を始める。見切った読み出しの結果は、後から届いても使わない（#3736）", async () => {
    const reads: { signal: AbortSignal; resolve: () => void }[] = [];
    mount((_resumed, signal) => new Promise<void>((resolve) => void reads.push({ signal, resolve })));
    await advance(RESPONSE_TIMEOUT_MS - 1);
    expect(reads).toHaveLength(1);
    await advance(1);
    expect(reads.map(({ signal }) => signal.aborted)).toEqual([true, false]);
    expect(probe.online).toBe(false);

    await act(async () => reads[0]!.resolve());
    expect(probe).toEqual({ lastReadAt: null, online: false });
    await act(async () => reads[1]!.resolve());
    expect(probe.online).toBe(true);
  });

  it("期限より長くかかる読み出しも、見切るたびに待つ長さを延ばし、いつかは読み終える（#3736）", async () => {
    const read = vi.fn(() => new Promise<void>((resolve) => void setTimeout(resolve, RESPONSE_TIMEOUT_MS * 1.5)));
    mount(read);
    await advance(RESPONSE_TIMEOUT_MS * 2.5);
    expect(read).toHaveBeenCalledTimes(2);
    expect(probe.online).toBe(true);
    expect(probe.lastReadAt).not.toBeNull();
  });

  it("読み出しの失敗で止まらず、online が偽になる", async () => {
    const read = vi.fn(async () => {
      throw new Error("回線");
    });
    mount(read);
    await advance(0);
    expect(probe.online).toBe(false);
    await advance(2000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("アンマウントでタイマーとリスナーを外す", async () => {
    const read = vi.fn(async () => {});
    mount(read);
    await advance(0);
    unmount?.();
    unmount = null;
    read.mockClear();
    await advance(10_000);
    setVisibility("visible");
    await advance(0);
    expect(read).toHaveBeenCalledTimes(0);
  });

  it("置いた欄が見えない間（パネルの配置で選んでいないタブ）は読まず、見えるようになるとすぐ 1 回読んでから間隔で読む", async () => {
    const read = vi.fn(async () => {});
    mount(read, false);
    await advance(6000);
    expect(read).not.toHaveBeenCalled();
    showPanel(true);
    await advance(0);
    expect(read).toHaveBeenCalledTimes(1);
    await advance(2000);
    expect(read).toHaveBeenCalledTimes(2);
    showPanel(false);
    await advance(6000);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("中身をほかのパネルに出している読み出し（hiddenToo）は、置いた欄が見えなくても間隔で読む。ページが見えない間は止める", async () => {
    const read = vi.fn(async () => {});
    mount(read, false, true);
    await advance(2000);
    expect(read).toHaveBeenCalledTimes(2);
    setVisibility("hidden");
    await advance(6000);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe("useShownReload", () => {
  const Reloading = ({ reload }: { reload: () => void }) => {
    useShownReload(reload, { online: () => true } as ScreenIo);
    return null;
  };

  it("欄が見えていない間は読まず、見えるようになったらすぐ 1 回読んで、間隔ごとに続ける", async () => {
    const reload = vi.fn();
    const root = createRoot(document.createElement("div"));
    unmount = () => act(() => root.unmount());
    const render = (shown: boolean) =>
      act(() =>
        root.render(
          <PollingShownContext value={shown}>
            <Reloading reload={reload} />
          </PollingShownContext>,
        ),
      );
    render(true);
    await advance(RELOAD_INTERVAL_MS);
    expect(reload).toHaveBeenCalledTimes(1);
    render(false);
    await advance(RELOAD_INTERVAL_MS * 3);
    expect(reload).toHaveBeenCalledTimes(1);
    render(true);
    expect(reload).toHaveBeenCalledTimes(2);
    await advance(RELOAD_INTERVAL_MS);
    expect(reload).toHaveBeenCalledTimes(3);
  });
});

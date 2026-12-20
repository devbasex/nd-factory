import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceProblemBanner, DeviceUnavailable, keepOpening, REOPEN_DELAYS_MS, type DeviceProblem } from "../src/app/device-problem.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 端末のデータを使えないときの開き直しと帯（#688）

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

// 開く処理の作り物。答えを順に返し、尽きたら開ける
function opener(answers: (DeviceProblem | "ok")[]) {
  let n = 0;
  return vi.fn(async () => {
    const answer = answers[n++] ?? "ok";
    if (answer === "ok") return "view";
    throw new DeviceUnavailable(answer);
  });
}

describe("keepOpening", () => {
  it("持ち主が違うと間を空けて開き直し、直らなければ帯の理由を知らせ、直ったら開いた結果を渡す", async () => {
    vi.useFakeTimers();
    const tries = REOPEN_DELAYS_MS.length + 1;
    const open = opener(Array.from({ length: tries }, () => "owner" as const));
    const failed = vi.fn();
    const opened = vi.fn();
    keepOpening({ open, opened, failed, timers: globalThis as never });
    await vi.advanceTimersByTimeAsync(0);
    // 開き直しを使い切るまでは帯を出さない
    expect(failed.mock.calls.at(-1)).toEqual([null]);
    for (const delay of REOPEN_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
    expect(open).toHaveBeenCalledTimes(tries);
    expect(failed.mock.calls.at(-1)).toEqual(["owner"]);
    expect(opened).not.toHaveBeenCalled();
    // 帯を出した後も開き直し続け、直ると開いた結果を渡す
    await vi.advanceTimersByTimeAsync(REOPEN_DELAYS_MS.at(-1)!);
    expect(opened).toHaveBeenCalledWith("view");
  });

  it("帯で示す操作の無い理由は、開き直しを使い切っても帯を出さずに開き直し続ける", async () => {
    vi.useFakeTimers();
    const open = opener(Array.from({ length: 10 }, () => "other" as const));
    const failed = vi.fn();
    keepOpening({ open, opened: vi.fn(), failed, timers: globalThis as never });
    for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(REOPEN_DELAYS_MS.at(-1)!);
    expect(failed.mock.calls.every(([shown]) => shown === null)).toBe(true);
  });

  it("止めた後は開き直さない", async () => {
    vi.useFakeTimers();
    const open = opener(["other", "other"]);
    const stop = keepOpening({ open, opened: vi.fn(), failed: vi.fn(), timers: globalThis as never });
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(REOPEN_DELAYS_MS.at(-1)!);
    expect(open).toHaveBeenCalledTimes(1);
  });
});

describe("DeviceProblemBanner", () => {
  const banner = (host: HTMLElement) => host.querySelector('[data-part="device-problem"]');

  it("保存した持ち主が違うと「サインインし直す」を出し、送っていない操作が消えることを知らせてからサインアウトを始める", async () => {
    const begin = vi.fn();
    const { host } = render(<DeviceProblemBanner problem="owner" resignIn={{ discardable: async () => ["o-1", "h-1"], begin }} />);
    expect(banner(host)?.textContent).toContain("別のサインインのもの");
    click(buttonNamed(host, "サインインし直す"));
    await vi.waitFor(() => expect(host.querySelector('[role="dialog"]')?.textContent).toContain("送っていない操作 2 件が消えます"));
    click([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "サインインし直す"));
    expect(begin).toHaveBeenCalledWith(["o-1", "h-1"]);
  });

  it("送っていない操作が無ければ、確認のダイアログを出さずにすぐサインアウトを始める（#1546）", async () => {
    const begin = vi.fn();
    const { host } = render(<DeviceProblemBanner problem="owner" resignIn={{ discardable: async () => [], begin }} />);
    click(buttonNamed(host, "サインインし直す"));
    await vi.waitFor(() => expect(begin).toHaveBeenCalledWith([]));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  it("理由が無いときと、帯で示す操作の無い理由では出さない", () => {
    const { host } = render(
      <>
        <DeviceProblemBanner problem={null} resignIn={null} />
        <DeviceProblemBanner problem="other" resignIn={null} />
      </>,
    );
    expect(banner(host)).toBeNull();
  });

  it("直って開き直せると帯が消える", async () => {
    vi.useFakeTimers();
    // 1 度目から開き直しを使い切るまで持ち主が違い、帯を出した後に直る
    const open = opener(Array.from({ length: REOPEN_DELAYS_MS.length + 1 }, () => "owner" as const));
    let show!: (problem: DeviceProblem | null) => void;
    function Shell() {
      const [problem, setProblem] = useState<DeviceProblem | null>(null);
      show = setProblem;
      return <DeviceProblemBanner problem={problem} resignIn={null} />;
    }
    const { host } = render(<Shell />);
    keepOpening({ open, opened: () => act(() => show(null)), failed: (shown) => act(() => show(shown)), timers: globalThis as never });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      for (const delay of REOPEN_DELAYS_MS) await vi.advanceTimersByTimeAsync(delay);
    });
    expect(banner(host)).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REOPEN_DELAYS_MS.at(-1)!);
    });
    expect(banner(host)).toBeNull();
  });
});

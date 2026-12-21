import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { FLAG_REFRESH_MS, readFeatureFlags, useFeatureFlags } from "../src/app/feature-flags.ts";
import type { RouteClient } from "../src/app/operations.ts";
import { render, unmountAll } from "./support/render.tsx";

// 自分に効くフィーチャートグルの読み出し（#1750）。つながらないときは、端末に置いた最後の値を使う

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const ON = [
  { name: "notice.web_push", on: true },
  { name: "notice.slack", on: false },
];

// remember と readSnapshot だけを持つ端末（値は暗号化の層の手前で持つ）
function deviceOf() {
  const kept = new Map<string, unknown>();
  const device = {
    remember: async (kind: string, value: unknown) => void kept.set(kind, value),
    readSnapshot: async (kind: string) => (kept.has(kind) ? { kind: "value", value: kept.get(kind), receivedAt: 0, generation: 0 } : { kind: "none" }),
  } as unknown as ScreenDevice;
  return { device, kept };
}

type Answer = { kind: "ok"; flags: typeof ON } | { kind: "network" } | { kind: "refused" };

function clientOf(answer: () => Answer) {
  let calls = 0;
  const client = {
    call: async (name: string) => {
      calls += 1;
      expect(name).toBe("feature_flags.get");
      const now = answer();
      if (now.kind === "network") return { kind: "network" };
      const result = now.kind === "ok" ? { ok: true, item: { flags: now.flags } } : { ok: false, status: 503, reason: "unavailable" };
      return { kind: "response", status: 200, result: { ok: true, results: [result] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R2">;
  return { client, calls: () => calls };
}

describe("readFeatureFlags", () => {
  it("つながっていれば API の値を返し、端末に置く", async () => {
    const { device, kept } = deviceOf();
    expect(await readFeatureFlags(clientOf(() => ({ kind: "ok", flags: ON })).client, device, true)).toEqual(ON);
    expect(kept.get("feature-flags")).toEqual({ flags: ON });
  });

  it("つながらないときは API を呼ばず、最後に読んだ値を使う", async () => {
    const { device } = deviceOf();
    let answer: Answer = { kind: "ok", flags: ON };
    const { client, calls } = clientOf(() => answer);
    await readFeatureFlags(client, device, true);
    answer = { kind: "network" };
    expect(await readFeatureFlags(client, device, false)).toEqual(ON);
    expect(calls()).toBe(1);
  });

  it("つながっていても読めなければ、最後に読んだ値を使う", async () => {
    const { device } = deviceOf();
    let answer: Answer = { kind: "ok", flags: ON };
    const { client } = clientOf(() => answer);
    await readFeatureFlags(client, device, true);
    answer = { kind: "network" };
    expect(await readFeatureFlags(client, device, true)).toEqual(ON);
    answer = { kind: "refused" };
    expect(await readFeatureFlags(client, device, true)).toEqual(ON);
  });

  it("一度も読めておらず端末にも無ければ null（呼び手は既定値の Off のまま）", async () => {
    expect(await readFeatureFlags(clientOf(() => ({ kind: "network" })).client, deviceOf().device, true)).toBeNull();
    expect(await readFeatureFlags(clientOf(() => ({ kind: "network" })).client, null, false)).toBeNull();
  });
});

describe("useFeatureFlags", () => {
  afterEach(() => {
    unmountAll();
    vi.useRealTimers();
  });

  it("起動の時・フォーカスが戻ったとき・5 分ごとに読み、つながらない間は最後に読んだ値を出す", async () => {
    vi.useFakeTimers();
    const { device } = deviceOf();
    let answer: Answer = { kind: "ok", flags: ON };
    const { client, calls } = clientOf(() => answer);
    let online = true;
    function Flags() {
      const values = useFeatureFlags(client, device, false, online);
      return <output>{values.get("notice.web_push") === true ? "on" : "off"}</output>;
    }
    const settle = () => act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    const { host, rerender } = render(<Flags />);
    await settle();
    expect(calls()).toBe(1);
    expect(host.querySelector("output")?.textContent).toBe("on");
    await act(async () => void window.dispatchEvent(new Event("focus")));
    await settle();
    expect(calls()).toBe(2);
    await act(async () => void (await vi.advanceTimersByTimeAsync(FLAG_REFRESH_MS)));
    expect(calls()).toBe(3);
    answer = { kind: "network" };
    online = false;
    rerender(<Flags />);
    await act(async () => void (await vi.advanceTimersByTimeAsync(FLAG_REFRESH_MS)));
    expect(calls()).toBe(3);
    expect(host.querySelector("output")?.textContent).toBe("on");
  });
});

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, type AppDeps } from "../src/app/App.tsx";
import { DEVICE_PARTS } from "../src/app/device.ts";
import { type DeviceSnapshot, EMPTY_DEVICE } from "../src/app/device-state.ts";
import type { DeviceView } from "../src/app/device-view.ts";
import { createI18n } from "../src/i18n/context.ts";
import { CATALOG } from "../src/ui/catalog.ts";
import { buttonNamed, click, unmountAll } from "./support/render.tsx";

// 起動が返す API の出所の作り物。送信の口は組み立ての作り物が持つので、ここは読まれない
const API = { baseUrl: "https://api.example.com", session: async () => null, opened: { userId: "u", fingerprint: "f" }, refresh: async () => false };

// 帯の件数と保留の一覧を、端末のデータの値から描く

afterEach(unmountAll);

const settle = () => act(async () => {});

function fakeView(initial: Partial<DeviceSnapshot> = {}) {
  let state: DeviceSnapshot = { ...EMPTY_DEVICE, ...initial };
  const listeners = new Set<() => void>();
  const view: DeviceView = {
    snapshot: () => state,
    subscribe: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    start: vi.fn(() => () => {}),
    refresh: vi.fn(async () => {}),
    press: vi.fn(async () => null),
    withdraw: vi.fn(async () => "removed" as const),
    dismiss: vi.fn(),
    heldStore: { list: async () => [], discard: async () => "kept" },
    readHeld: async () => [],
    heldItems: async () => [],
    stale: vi.fn(),
    screen: {
      begin: async () => null,
      apply: async () => "session",
      deny: async () => "session",
      readSnapshot: async () => ({ kind: "none" }),
      records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
      press: vi.fn(async () => null),
      withdraw: vi.fn(async () => "removed" as const),
      remember: vi.fn(async () => {}),
      forgetOthers: async () => {},
      sent: async () => {},
      pending: async () => [],
      pendingOf: async () => null,
      takeRejection: () => null,
      watch: () => () => {},
      subscribe: () => () => {},
    },
    idle: async () => {},
  };
  const publish = (next: Partial<DeviceSnapshot>) =>
    act(() => {
      state = { ...state, ...next };
      for (const fn of listeners) fn();
    });
  return { view, publish };
}

describe("枠と端末のデータ", () => {
  it("帯の件数は端末のデータから出し、「内容を確認する」で保留の一覧を開く", async () => {
    window.history.replaceState(null, "", "/approvals");
    const fake = fakeView({
      pending: [{ answerTag: "tag", operation: "approvals.answer", targetId: "apr_1", deadline: "2026-01-02T00:00:00.000Z" }],
      held: 2,
    });
    const deps: AppDeps = {
      i18n: createI18n("ja", "UTC", () => 0),
      connectivity: { online: () => true, subscribe: () => () => {} },
      sender: () => async () => ({ kind: "aborted", reason: "session" }),
      reload: vi.fn(),
      components: CATALOG,
      device: DEVICE_PARTS,
      offlineData: { open: async () => fake.view },
    };
    const state = { kind: "ready" as const, self: { kind: "error" as const, reason: "unavailable" }, idps: ["google" as const], relogin: async () => {}, api: API };
    const outer = document.createElement("div");
    document.body.append(outer);
    const root = createRoot(outer);
    await act(async () => root.render(<App deps={deps} state={state} />));
    await vi.waitFor(async () => {
      await settle();
      expect(outer.textContent).toContain("確定待ち 1 件");
    });
    expect(fake.view.start).toHaveBeenCalled();
    expect(outer.textContent).toContain("送れなかった操作が 2 件あります");
    click(buttonNamed(outer, "内容を確認する"));
    await settle();
    expect(outer.querySelector('[role="dialog"]')?.textContent).toContain("送れなかった操作");
    act(() => root.unmount());
    outer.remove();
    window.history.replaceState(null, "", "/");
  });

  it("ページを描けない中身の写しが残っていても、枠を残して「もう一度」を出し、押すと写しを使わずに読み直す（#584）", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    window.history.replaceState(null, "", "/p/prj_1/approvals/apr_1");
    const fake = fakeView();
    const owner = { userId: "u", fingerprint: "f" };
    let reads = 0;
    const broken = fake.view.screen;
    broken.begin = async () => ({ fetchSeq: 1, generation: 0, owner });
    broken.readSnapshot = async (kind) =>
      kind === "approval" ? (reads++, { kind: "value", value: { approval_id: "apr_1" }, receivedAt: 0, generation: 0 }) : { kind: "none" };
    const reload = vi.fn();
    const deps: AppDeps = {
      i18n: createI18n("ja", "UTC", () => 0),
      connectivity: { online: () => true, subscribe: () => () => {} },
      sender: () => async () => ({ kind: "network", owner }) as never,
      reload,
      components: CATALOG,
      device: DEVICE_PARTS,
      offlineData: { open: async () => fake.view },
    };
    const state = { kind: "ready" as const, self: { kind: "error" as const, reason: "unavailable" }, idps: ["google" as const], relogin: async () => {}, api: API };
    const outer = document.createElement("div");
    document.body.append(outer);
    const root = createRoot(outer);
    await act(async () => root.render(<App deps={deps} state={state} />));
    await vi.waitFor(async () => {
      await settle();
      expect(reads).toBeGreaterThan(0);
      expect(outer.querySelector('[data-state="error"] button')).not.toBeNull();
    });
    expect(outer.textContent).not.toContain("Unexpected Application Error");
    expect(outer.querySelector("h1")).not.toBeNull();
    expect(outer.querySelector("nav")).not.toBeNull();
    expect(quiet).toHaveBeenCalled();
    const before = reads;
    quiet.mockClear();
    click(outer.querySelector('[data-state="error"] button'));
    await settle();
    await settle();
    // 写しを読まずに描き直した。落ちず、ページの読み込み直しにも頼らない
    expect(reads).toBe(before);
    expect(quiet).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    act(() => root.unmount());
    outer.remove();
    quiet.mockRestore();
    window.history.replaceState(null, "", "/");
  });
});

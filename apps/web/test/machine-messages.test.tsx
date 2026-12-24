// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import type { ListRow, RouteClient } from "../src/app/operations.ts";
import { MachineMessages, type WatchedMachines, withWatched } from "../src/screens/shared/machine-messages.tsx";
import { createSystemMessages, SystemMessagesContext } from "../src/ui/system-messages.ts";
import { ToastStack } from "../src/ui/toast-stack.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 会話を開いた PC の知らせを、システムメッセージにする（#2224）

type Machine = ListRow<"machines.list">;
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const AT = new Date(NOW).toISOString();
const machineOf = (over: Record<string, unknown> = {}) =>
  ({ machine_id: MACHINE, name: "acme-pc", state: "online", last_heartbeat_at: AT, paused: false, runtime_outdated: false, min_runtime_version: "0.5.0", runtime_version: "0.4.0", quota_state: "none", collector_state: "not_used", ...over }) as unknown as Machine;
const updateOf = (phase: string | null, problem: string | null = null, available: string | null = null, supported = true) => ({
  runtime_update: { available_version: available, supported, auto: true, state: phase === null ? null : { phase, version: "0.5.0", problem, started_at: AT, at: AT } },
});

afterEach(() => {
  unmountAll();
  window.localStorage.clear();
});

function open(first: Machine, watched: WatchedMachines = new Map([[MACHINE, false]])) {
  const store = createSystemMessages();
  const { client, calls } = clientOf({ "machine_runtime.update": () => ({ ok: true, item: { machine_id: MACHINE, version: "0.5.0" } }) });
  const node = (machine: Machine, current: boolean) => (
    <SystemMessagesContext value={store}>
      <MachineMessages machines={[machine]} current={current} watched={watched} client={client as unknown as RouteClient<"R19">} io={io} reload={() => {}} />
      <ToastStack />
    </SystemMessagesContext>
  );
  const { host, rerender } = render(node(first, true));
  const rows = () => {
    const more = buttonNamed(host, "ほか");
    if (more !== undefined) click(more);
    return [...host.querySelectorAll<HTMLElement>("[data-message]")].map((e) => [e.dataset["message"], e.dataset["style"]]);
  };
  return { host, rows, calls, read: (machine: Machine, current = true) => rerender(node(machine, current)) };
}

describe("PC のシステムメッセージ", () => {
  it("どの種類の知らせも、閉じるまで残るトーストにし、PC の名前と手順への入口を添える", () => {
    const { host, rows } = open(
      machineOf({ response_unverified_at: AT, state: "offline", paused: true, quota_state: "storage_full", collector_state: "docker_unavailable", storage_unmeasured: true, docker_settings_blocked: true, node_switch_problem: "rolled_back", runtime_outdated: true }),
    );
    expect(rows()).toEqual(["update", "unverified", "offline", "paused", "quota", "collector", "storage", "permission", "node"].map((kind) => [kind, "action"]));
    for (const toast of host.querySelectorAll("[data-message]")) {
      expect(toast.querySelector("strong")!.textContent).toBe("acme-pc");
      expect(toast.querySelector("a")!.getAttribute("href")).toBe(`/me/machines?machine=${MACHINE}&item=environment`);
    }
  });

  it("更新の途中は進み、終われば数秒で消える知らせ、失敗は対処が要る知らせになる", () => {
    const { host, rows, read } = open(machineOf(updateOf("fetching")));
    expect(rows()).toEqual([["update", "progress"]]);
    expect(host.querySelector('[role="status"]')!.textContent).toContain("0.5.0 を取得しています");
    expect(host.querySelector("progress")!.value).toBe(1);
    read(machineOf(updateOf("succeeded")));
    expect(rows()).toEqual([["update", "notice"]]);
    read(machineOf(updateOf("failed", "rolled_back", "0.5.0")));
    expect(rows()).toEqual([["update", "action"]]);
  });

  it("失敗した更新は、トーストの「更新する」でやり直せ、PC での打ち直しが要るものには手順を添える", async () => {
    Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
    const { host, calls, read } = open(machineOf(updateOf("failed", "fetch_failed", "0.5.0")));
    expect(host.querySelector("[data-message] a")).toBeNull();
    click(buttonNamed(host, "更新する"));
    await settle();
    read(machineOf(updateOf("failed", "node_missing", "0.5.0")));
    expect(host.querySelector("[data-message] a")!.textContent).toBe("更新の手順");
    expect(calls.map(({ name }) => name)).toEqual(["machine_runtime.update"]);
  });

  it("終わって 10 分を過ぎた更新と、急がない更新は出さない", () => {
    const old = updateOf("succeeded").runtime_update;
    const at = new Date(NOW - 10 * 60_000).toISOString();
    const { rows, read } = open(machineOf({ runtime_update: { ...old, state: { ...old.state, at } } }));
    expect(rows()).toEqual([]);
    read(machineOf(updateOf(null, null, "0.6.0")));
    expect(rows()).toEqual([]);
  });

  it("会話を開いていない PC の知らせは出さない", () => {
    expect(open(machineOf({ quota_state: "storage_full" }), new Map()).rows()).toEqual([]);
  });

  it("入力欄の上の 1 行がオフラインを言う会話では、オフラインだけをトーストにしない", () => {
    expect(open(machineOf({ state: "offline", paused: true }), new Map([[MACHINE, true]])).rows()).toEqual([["paused", "action"]]);
  });

  it("今の値が読めない間は、出ているものを消さず、新しく出さない", () => {
    const { rows, read } = open(machineOf({ paused: true }));
    read(machineOf({ quota_state: "storage_full" }), false);
    expect(rows()).toEqual([["paused", "action"]]);
    read(machineOf({ quota_state: "storage_full" }));
    expect(rows()).toEqual([["quota", "action"]]);
  });

  it("見ている PC の値が前と同じなら、枠を描き直さない", () => {
    const watched = withWatched(new Map(), MACHINE, true);
    expect(withWatched(watched, MACHINE, true)).toBe(watched);
    expect(withWatched(watched, MACHINE, false).get(MACHINE)).toBe(false);
  });
});

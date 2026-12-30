// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListRow, RouteClient } from "../src/app/operations.ts";
import { MachineMessages, type WatchedMachines, withWatched } from "../src/screens/shared/machine-messages.tsx";
import { createSystemMessageHistory } from "../src/ui/system-message-history.ts";
import { createSystemMessages, SystemMessagesContext } from "../src/ui/system-messages.ts";
import { NOTICE_MS, ToastStack } from "../src/ui/toast-stack.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { stopOf } from "./support/machine-stop.ts";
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
  vi.useRealTimers();
  window.localStorage.clear();
});

function open(first: Machine | readonly Machine[], watched: WatchedMachines = new Map([[MACHINE, false]])) {
  const history = createSystemMessageHistory({ epochMs: () => NOW });
  const store = createSystemMessages(undefined, history.record);
  const { client, calls } = clientOf({ "machine_starts.create": () => ({ ok: true, item: { machine_id: MACHINE } }), "machine_runtime.update": () => ({ ok: true, item: { machine_id: MACHINE, version: "0.5.0" } }) });
  const node = (machines: Machine | readonly Machine[], current: boolean) => (
    <SystemMessagesContext value={store}>
      <MachineMessages machines={[machines].flat()} current={current} watched={watched} client={client as unknown as RouteClient<"R19">} io={io} reload={() => {}} />
      <ToastStack />
    </SystemMessagesContext>
  );
  const { host, rerender } = render(node(first, true));
  const rows = () => {
    const more = buttonNamed(host, "ほか");
    if (more !== undefined) click(more);
    return [...host.querySelectorAll<HTMLElement>("[data-message]")].map((e) => [e.dataset["message"], e.dataset["style"]]);
  };
  return { host, rows, calls, history, read: (machines: Machine | readonly Machine[], current = true) => rerender(node(machines, current)) };
}

describe("PC のシステムメッセージ", () => {
  it("履歴には、文言のキー・差し込む値・PC の ID を残し、PC の名前と今の言語の文を残さない", () => {
    const { history } = open(machineOf({ state: "offline", ...updateOf("failed", "fetch_failed", "0.5.0") }));
    expect(history.snapshot().map(({ record }) => record)).toEqual([
      { lines: [{ key: "local.notices.offline", values: { at: AT } }], targets: [{ machine_id: MACHINE }] },
      { lines: [{ key: "local.runtimeUpdate.problem.fetch_failed", values: { version: "0.5.0" } }], targets: [{ machine_id: MACHINE }] },
    ]);
    expect(JSON.stringify(history.snapshot())).not.toMatch(/acme-pc|更新/u);
  });

  it("まとめて出した更新は、履歴でも 1 行にし、どの PC かを ID で残す", () => {
    const other = MACHINE.replace("e201", "e202");
    const { history } = open([machineOf(updateOf("fetching")), machineOf({ machine_id: other, ...updateOf("fetching") })], new Map([[MACHINE, false], [other, false]]));
    expect(history.snapshot().map(({ record }) => record)).toEqual([{ title: { key: "local.runtimeUpdate.group.underway", values: { count: 2 } }, lines: [], targets: [{ machine_id: MACHINE }, { machine_id: other }] }]);
  });

  it("どの種類の知らせも、閉じるまで残るトーストにし、PC の名前と手順への入口を添える", () => {
    const { host, rows } = open(
      machineOf({ response_unverified_at: AT, state: "offline", paused: true, quota_state: "storage_full", collector_state: "docker_unavailable", storage_unmeasured: true, node_switch_problem: "rolled_back", runtime_outdated: true }),
    );
    expect(rows()).toEqual(["update", "unverified", "offline", "paused", "quota", "collector", "storage", "node"].map((kind) => [kind, "action"]));
    for (const toast of host.querySelectorAll("[data-message]")) {
      expect(toast.querySelector("strong")!.textContent).toBe("acme-pc");
      expect(toast.querySelector("a")!.getAttribute("href")).toBe(`/me/machines?machine=${MACHINE}&item=environment`);
    }
  });

  it("休ませた PC は、オフラインと Docker の停止の代わりに休止中と「戻す」を出し、終了した PC には「戻す」を出さない（#1924）", async () => {
    Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
    const away = { state: "offline", collector_state: "docker_unavailable" };
    const { host, rows, read, calls } = open(machineOf({ ...away, stop: stopOf() }));
    expect(rows()).toEqual([["rest", "action"]]);
    expect(host.querySelector("[data-message]")!.textContent).toContain("休止中（");
    click(buttonNamed(host, "戻す"));
    await settle();
    expect(calls.filter(({ name }) => name === "machine_starts.create").map(({ item }) => item)).toEqual([expect.objectContaining({ machine_id: MACHINE, generation: 7 })]);
    read(machineOf({ ...away, stop: stopOf({ mark: { kind: "quit" } }) }));
    expect(rows()).toEqual([["rest", "action"]]);
    expect(host.querySelector("[data-message]")!.textContent).toMatch(/終了しました（.*node nd-runtime\.mjs start/u);
    expect(buttonNamed(host, "戻す")).toBeUndefined();
    read(machineOf());
    expect(rows()).toEqual([]);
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

  const messageText = (host: HTMLElement) => host.querySelector("[data-message]")?.textContent;

  it("つながらない PC に求めた更新は、段の数を出さず、つながったら始まることを添える（現状固定）", () => {
    const { host, rows } = open(machineOf({ ...updateOf("requested"), state: "offline" }));
    expect(rows()).toContainEqual(["update", "progress"]);
    expect(host.querySelector('[data-message="update"]')!.textContent).toContain("PC に接続");
    expect(host.querySelector('[data-message="update"] progress')).toBeNull();
  });

  it("終わった更新の文は、PC の版が分からなければ、求めた版を出す（現状固定）", () => {
    const { host, read } = open(machineOf({ ...updateOf("succeeded"), runtime_version: "0.6.0" }));
    expect(messageText(host)).toContain("0.6.0 に更新しました");
    read(machineOf({ ...updateOf("succeeded"), runtime_version: null }));
    expect(messageText(host)).toContain("0.5.0 に更新しました");
  });

  it("最小の版より古い PC は、更新できれば「更新する」を、できなければ手順だけを出す（現状固定）", () => {
    const { host, rows, read } = open(machineOf({ ...updateOf(null, null, "0.5.0"), runtime_outdated: true }));
    expect(rows()).toEqual([["update", "action"]]);
    expect(messageText(host)).toContain("0.5.0 があります");
    expect(buttonNamed(host, "更新する")).toBeDefined();
    expect(host.querySelector("[data-message] a")).toBeNull();
    read(machineOf({ ...updateOf(null, null, "0.5.0", false), runtime_outdated: true }));
    expect(messageText(host)).toContain("1 回だけ PC で更新すると");
    expect(buttonNamed(host, "更新する")).toBeUndefined();
    expect(host.querySelector("[data-message] a")!.textContent).toBe("更新の手順");
    // runtime_update の無い前の写し
    read(machineOf({ runtime_outdated: true }));
    expect(rows()).toEqual([["update", "action"]]);
    expect(host.querySelector("[data-message] a")!.textContent).toBe("更新の手順");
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

  it("「更新する」の結果を待つ間は、フォーカスを外さずに押せなくし、続けて押しても 1 回だけ送る", async () => {
    Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
    const { host, calls } = open(machineOf(updateOf("failed", "fetch_failed", "0.5.0")));
    const button = buttonNamed(host, "更新する")!;
    act(() => button.focus());
    click(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    // disabled にすると、ブラウザーがフォーカスを外す
    expect(button.disabled).toBe(false);
    expect(document.activeElement).toBe(button);
    click(button);
    await settle();
    expect(button.hasAttribute("aria-disabled")).toBe(false);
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

describe("複数の PC の更新のまとめ（#2321）", () => {
  const IDS = [MACHINE, "mch_01935b4e-7c2a-7d10-8f3e-00000000e202", "mch_01935b4e-7c2a-7d10-8f3e-00000000e203"];
  const NAMES = ["acme-pc", "beta-pc", "gamma-pc"];
  const GROUP = "update:0.5.0";
  // 並びの順に、PC 1 台ずつの更新の段階
  const pcs = (...updates: ReturnType<typeof updateOf>[]) => updates.map((update, i) => machineOf({ machine_id: IDS[i], name: NAMES[i], ...update }));
  const watching = (count: number): WatchedMachines => new Map(IDS.slice(0, count).map((id) => [id, false]));
  const toast = (host: HTMLElement, kind = GROUP) => host.querySelector<HTMLElement>(`[data-message="${kind}"]`);
  const titleOf = (host: HTMLElement, kind = GROUP) => toast(host, kind)?.querySelector("strong")?.textContent;
  const linesOf = (host: HTMLElement) => toast(host)?.querySelector("p")?.textContent?.split("\n");
  const close = (host: HTMLElement) => click(host.querySelector('[data-part="toast-close"]'));

  it("同じバージョンへの更新は 1 つにまとめ、PC の名前と段階を 1 台 1 行で並べる", () => {
    const { host, rows } = open(pcs(updateOf("fetching"), updateOf("restarting")), watching(2));
    expect(rows()).toEqual([[GROUP, "progress"]]);
    expect(titleOf(host)).toBe("PC 2 台を更新しています");
    expect(linesOf(host)).toEqual(["acme-pc: 0.5.0 を取得しています", "beta-pc: 0.5.0 で起動し直して、再接続しています"]);
  });

  it("1 台が先に終わってもまとめのままで、全部終わると「更新しました」に替わって数秒で消え、読み込み直しても出直さない", () => {
    vi.useFakeTimers();
    const finished = pcs(updateOf("succeeded"), updateOf("succeeded"));
    const { host, rows, read } = open(pcs(updateOf("fetching"), updateOf("fetching")), watching(2));
    read(pcs(updateOf("succeeded"), updateOf("fetching")));
    expect(rows()).toEqual([[GROUP, "progress"]]);
    read(finished);
    expect(rows()).toEqual([[GROUP, "notice"]]);
    expect(titleOf(host)).toBe("PC 2 台を更新しました");
    act(() => vi.advanceTimersByTime(NOTICE_MS));
    expect(rows()).toEqual([]);
    unmountAll();
    // 読み込み直した直後は、開いている会話の 1 台だけを見ている
    expect(open(finished, watching(1)).rows()).toEqual([]);
    unmountAll();
    expect(open(finished, watching(2)).rows()).toEqual([]);
  });

  it("失敗した PC だけをボタンつきの PC ごとのトーストで出し、残りはまとめのまま進む", () => {
    const { host, rows, read } = open(pcs(updateOf("fetching"), updateOf("fetching"), updateOf("fetching")), watching(3));
    expect(titleOf(host)).toBe("PC 3 台を更新しています");
    read(pcs(updateOf("verifying"), updateOf("failed", "fetch_failed", "0.5.0"), updateOf("replacing")));
    expect(rows()).toEqual([["update", "action"], [GROUP, "progress"]]);
    expect(titleOf(host, "update")).toBe("beta-pc");
    expect(buttonNamed(toast(host, "update")!, "更新する")).toBeDefined();
    expect(linesOf(host)).toEqual(["acme-pc: 0.5.0 の署名と中身を確認しています", "gamma-pc: 0.5.0 に置き換えています"]);
  });

  it("手での更新が要る PC は、まとめに入れない", () => {
    const [first, second, third] = pcs(updateOf("fetching"), updateOf("fetching"), updateOf(null, null, "0.5.0", false));
    const { host, rows } = open([first!, second!, { ...third!, runtime_outdated: true }], watching(3));
    expect(rows()).toEqual([["update", "action"], [GROUP, "progress"]]);
    expect(toast(host, "update")!.querySelector("a")!.textContent).toBe("更新の手順");
  });

  it("閉じた後は、段階が進んでも PC が加わっても残りが 1 台になっても出し直さず、失敗は出す", () => {
    const { host, rows, read } = open(pcs(updateOf("fetching"), updateOf("fetching")), watching(3));
    close(host);
    read(pcs(updateOf("replacing"), updateOf("fetching")));
    expect(rows()).toEqual([]);
    read(pcs(updateOf("replacing"), updateOf("fetching"), updateOf("requested")));
    expect(rows()).toEqual([]);
    read(pcs(updateOf("succeeded"), updateOf("failed", "fetch_failed", "0.5.0")));
    expect(rows()).toEqual([["update", "action"]]);
    expect(titleOf(host, "update")).toBe("beta-pc");
    read(pcs(updateOf("succeeded"), updateOf("succeeded")));
    expect(rows()).toEqual([]);
  });

  it("違うバージョンへの更新と、会話を開いていない PC の更新はまとめない", () => {
    const other = updateOf("fetching").runtime_update;
    const machines = pcs(updateOf("fetching"), { runtime_update: { ...other, state: { ...other.state!, version: "0.6.0" } } });
    expect(open(machines, watching(2)).rows()).toEqual([["update", "progress"], ["update", "progress"]]);
    unmountAll();
    const { host, rows } = open(pcs(updateOf("fetching"), updateOf("fetching")), watching(1));
    expect(rows()).toEqual([["update", "progress"]]);
    expect(titleOf(host, "update")).toBe("acme-pc");
  });
});

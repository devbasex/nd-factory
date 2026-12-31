// @vitest-environment node
import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { RELAY_KINDS, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RelaySocketOptions } from "../src/screens/local/relay-socket.ts";
import type { StatusClient, StatusMachineId } from "../src/screens/status/status-link.ts";
import { nextAskAt } from "../src/screens/status/status-timing.ts";
import { type StatusWatch, watchMachineStatus } from "../src/screens/status/status-watch.ts";

// 「ステータス」パネルの、測定の頼み方（docs/nd-factory/detail/machine-status.md の「頼む間隔」）。API と中継の 1 本を偽にする。暗号化した通の行き来は packages/core の editor-relay.test.ts が見る

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const START = Date.parse("2026-01-02T00:00:00.000Z");

/** 偽の nd ランタイムの答え方 */
let runtime: { nextAfterSeconds: number; answers: boolean };
let relays: Relay[] = [];

/** 偽の中継の 1 本と、その先の nd ランタイム。値の cores に、チケットの末尾の所有PC の番号を入れて返す */
class Relay {
  /** 受けた頼みの、始めからの秒 */
  readonly asked: number[] = [];
  readonly ready = Promise.resolve({ send: (item: RelayItem) => this.receive(item) } as RelayEndpoint);
  private readonly options: RelaySocketOptions;
  private readonly waiting: number[] = [];
  private isClosed = false;
  constructor(options: RelaySocketOptions) {
    this.options = options;
    relays.push(this);
  }
  closed = () => this.isClosed;
  close = () => void (this.isClosed = true);
  private receive({ channel, kind, data }: RelayItem) {
    expect([kind, JSON.parse(new TextDecoder().decode(data))]).toEqual([RELAY_KINDS.status, { op: "measure" }]);
    this.asked.push((Date.now() - START) / SECOND);
    this.waiting.push(channel);
    if (runtime.answers) this.answer();
  }
  answer() {
    const status: MachineStatus = { measured_at: new Date().toISOString(), next_after_seconds: runtime.nextAfterSeconds, cpu: { used_percent: 1, cores: Number(this.options.ticket.at(-1)) }, memory: null, swap: null, storage: null, other_containers: null, sessions: null };
    this.options.onItems([{ channel: this.waiting.shift()!, kind: RELAY_KINDS.status, data: new TextEncoder().encode(JSON.stringify(status)) }]);
  }
  /** 期限などで、中継の側から切れる */
  drop() {
    this.isClosed = true;
    this.options.onClosed();
  }
}
vi.mock("../src/screens/local/relay-socket.ts", () => ({ connectRelay: (options: RelaySocketOptions) => new Relay(options) }));

const watches: StatusWatch[] = [];
/** 所有PC 1 台。number は 1 桁で、チケットと値の両方に入る */
function machine(number = 1) {
  const got: MachineStatus[] = [];
  const refused: (string | null)[] = [];
  const calls: string[] = [];
  const at = { reason: null as string | null };
  let made = 0;
  const ok = (item: unknown) => ({ kind: "response", status: 200, result: { ok: true, results: [{ ok: true, item }] }, date: null, retryAfter: null });
  const client = {
    call: async (name: string, [item]: [{ editor_id?: string }]) => {
      calls.push(name === "machine_status.close" ? `close ${item.editor_id}` : "open");
      if (at.reason !== null) return { kind: "response", status: 200, result: { ok: true, results: [{ ok: false, status: 409, reason: at.reason }] }, date: null, retryAfter: null };
      return ok({ editor_id: `edt_${name === "machine_status.open" ? ++made : made}`, relay_url: "wss://relay.example.com/x", ticket: `EXAMPLE-${number}` });
    },
  } as unknown as StatusClient;
  const watch = watchMachineStatus({ client, machineId: `mch_${number}` as StatusMachineId, onStatus: (status) => void got.push(status), onRefused: (reason) => void refused.push(reason) });
  watches.push(watch);
  return { watch, got, refused, calls, at };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const askedAt = () => relays.flatMap(({ asked }) => asked);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: START });
  relays = [];
  runtime = { nextAfterSeconds: 10, answers: true };
});
afterEach(() => {
  for (const watch of watches.splice(0)) watch.stop();
  vi.useRealTimers();
});

describe("次に頼む時刻", () => {
  const last = (finishedSeconds: number, activeWaitMs = 10 * SECOND) => ({ askedAt: 0, finishedAt: finishedSeconds * SECOND, activeWaitMs });
  it.each([
    ["まだ頼んでいなければ、すぐ", "active", null, 0],
    ["見えているだけでも、まだ頼んでいなければ、すぐ", "visible", null, 0],
    ["アクティブなら、頼んだ時から 10 秒後", "active", last(2), 10 * SECOND],
    ["答えが間隔より遅れたら、次の区切り", "active", last(12), 20 * SECOND],
    ["次まで 30 秒と答えられたら、30 秒後", "active", last(2, 30 * SECOND), 30 * SECOND],
    ["見えているだけなら、30 分後", "visible", last(2), 30 * MINUTE],
    ["見えていなければ、頼まない", "hidden", last(2), null],
    ["見えていなければ、まだ頼んでいなくても頼まない", "hidden", null, null],
  ] as const)("%s", (_name, view, asked, expected) => {
    expect(nextAskAt(view, asked)).toBe(expected);
  });
});

describe("測定の頼み方", () => {
  it("所有PC ごとに中継を開いて頼み、その所有PC の値を受ける", async () => {
    const [one, two] = [machine(1), machine(2)];
    one.watch.setView("active");
    two.watch.setView("active");
    await pass(SECOND);
    expect([one, two].map(({ got }) => got.map(({ cpu }) => cpu?.cores))).toEqual([[1], [2]]);
  });

  it("アクティブになるとすぐ頼み、10 秒ごとに続け、見えなくなったら頼まない", async () => {
    const { watch } = machine();
    await pass(20 * SECOND);
    expect(relays).toEqual([]);
    watch.setView("active");
    await pass(25 * SECOND);
    expect(askedAt()).toEqual([20, 30, 40]);
    watch.setView("hidden");
    await pass(40 * MINUTE);
    expect(askedAt()).toEqual([20, 30, 40]);
    watch.setView("active");
    await pass(0);
    expect(askedAt()).toEqual([20, 30, 40, 45 + 40 * 60]);
  });

  it("見えているだけからアクティブになったら、30 分を待たずにすぐ頼む", async () => {
    const { watch } = machine();
    watch.setView("visible");
    await pass(5 * MINUTE);
    watch.setView("active");
    await pass(0);
    expect(askedAt()).toEqual([0, 300]);
  });

  it("答えの next_after_seconds が 30 なら 30 秒後に頼み、10 に戻れば 10 秒後に頼む", async () => {
    const { watch } = machine();
    runtime.nextAfterSeconds = 30;
    watch.setView("active");
    await pass(29 * SECOND);
    runtime.nextAfterSeconds = 10;
    await pass(12 * SECOND);
    expect(askedAt()).toEqual([0, 30, 40]);
  });

  it("答えを受けるまで次を頼まず、受けたら次の区切りで頼む", async () => {
    const { watch } = machine();
    runtime.answers = false;
    watch.setView("active");
    await pass(12 * SECOND);
    watch.setView("visible");
    watch.setView("active");
    await pass(3 * SECOND);
    expect(askedAt()).toEqual([0]);
    runtime.answers = true;
    relays[0]!.answer();
    await pass(6 * SECOND);
    expect(askedAt()).toEqual([0, 20]);
  });

  it("アクティブな間に中継が期限で切れたら、開き直して続ける。切れた中継には閉じる操作を呼ばない", async () => {
    const { watch, got, calls } = machine();
    watch.setView("active");
    await pass(5 * SECOND);
    relays[0]!.drop();
    await pass(8 * SECOND);
    expect(relays.map(({ asked }) => asked)).toEqual([[0], [10]]);
    expect(got).toHaveLength(2);
    expect(calls).toEqual(["open", "open"]);
  });

  it("見えているだけになって 1 分で中継を切り、30 分ごとに開き直して 1 回だけ受ける", async () => {
    const { watch, got, calls } = machine();
    watch.setView("active");
    await pass(5 * SECOND);
    watch.setView("visible");
    await pass(59 * SECOND);
    expect(calls).toEqual(["open"]);
    await pass(SECOND);
    expect(calls).toEqual(["open", "close edt_1"]);
    await pass(60 * MINUTE);
    expect(askedAt()).toEqual([0, 30 * 60, 60 * 60]);
    expect(calls).toEqual(["open", "close edt_1", "open", "close edt_2", "open", "close edt_3"]);
    expect(got).toHaveLength(3);
  });

  it("答えが来なければ、30 秒で諦めて中継を開き直す", async () => {
    const { watch, got, calls } = machine();
    runtime.answers = false;
    watch.setView("active");
    await pass(29 * SECOND);
    expect(calls).toEqual(["open"]);
    runtime.answers = true;
    await pass(2 * SECOND);
    expect(calls).toEqual(["open", "close edt_1", "open"]);
    expect(got).toHaveLength(1);
  });

  it("中継を開けなければ理由を知らせ、1 分空けて開き直す", async () => {
    const { watch, refused, calls, at } = machine();
    at.reason = "runtime_outdated";
    watch.setView("active");
    await pass(59 * SECOND);
    expect(refused).toEqual(["runtime_outdated"]);
    expect(calls).toEqual(["open"]);
    at.reason = null;
    await pass(SECOND);
    expect(askedAt()).toEqual([60]);
  });

  it("止めたら中継を切り、もう頼まない", async () => {
    const { watch, calls } = machine();
    watch.setView("active");
    await pass(5 * SECOND);
    watch.stop();
    await pass(MINUTE);
    expect(calls).toEqual(["open", "close edt_1"]);
    expect(askedAt()).toEqual([0]);
  });

  it.each([
    ["止めた", (watch: StatusWatch) => watch.stop()],
    ["見えなくなった", (watch: StatusWatch) => watch.setView("hidden")],
  ])("中継を開いている間に%sら、測らせずに切る", async (_name, leave) => {
    const { watch, calls } = machine();
    watch.setView("active");
    vi.advanceTimersByTime(0);
    leave(watch);
    await pass(MINUTE);
    expect(calls).toEqual(["open", "close edt_1"]);
    expect(askedAt()).toEqual([]);
  });
});

import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version as latest } from "virtual:nd-browser-extension";
import type { RouteClient, RouteScreenProps, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { BrowserBar, BrowserCard } from "../src/screens/local/browser-connection.tsx";
import { BrowserPageScreen } from "../src/screens/local/browser-page.tsx";
import { disconnectBrowser } from "../src/screens/local/browser-link.ts";
import type { RelayWorkerInput, RelayWorkerOutput } from "../src/screens/local/browser-relay.worker.ts";
import { announceWritten } from "../src/screens/shared/stale-reads.ts";
import { createSystemMessages, SystemMessagesContext } from "../src/ui/system-messages.ts";
import { ToastStack } from "../src/ui/toast-stack.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// 会話のカードと帯と、途中で切れたことのトースト（#2265・#2468。docs/nd-factory/detail/browser-card.md）。拡張機能と中継の端の Worker は作り物で、
// 本物との通しは e2e/browser-connection.spec.ts が見る

type Row = Record<string, unknown>;
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e265";
const OTHER_CONNECTION = "bcn_01935b4e-7c2a-7d10-8f3e-00000000bc02";
// 頼みごとに新しい ID になる。フロントは切れた接続を覚えているので、テストごとに替える
let CONNECTION = "";
let asked = 0;
const BROWSER = "lbr_01935b4e-7c2a-7d10-8f3e-00000000f801";
const KEY = `B${"1".repeat(86)}`;
const CHALLENGE = "c".repeat(43);
const SIGNATURE = "s".repeat(86);
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const SITE = "https://staging.example.com";
const MORE = "https://admin.example.com";
const MARK = "data-nd-browser-extension";
const SESSION_NAME = "ログインの改善";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
let PLACE = { machine_id: MACHINE, session_id: SES, connection_id: CONNECTION };
const TABS = { op: "tabs" } as const;

/** 中継の端の Worker の代わり */
class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((event: { data: RelayWorkerOutput }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly got: RelayWorkerInput[] = [];
  terminated = false;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(message: RelayWorkerInput) {
    this.got.push(message);
  }
  terminate() {
    this.terminated = true;
  }
  say(data: RelayWorkerOutput) {
    act(() => this.onmessage?.({ data }));
  }
}
const worker = () => FakeWorker.all.at(-1)!;

/** 拡張機能の代わり。公開鍵と署名には自分で答え、ほかの通はためる */
let toExtension: Row[] = [];
let signs = true;
const say = (data: Row, source: Window = window) => act(() => void window.dispatchEvent(new MessageEvent("message", { source, data })));
const extension = ({ data }: MessageEvent<Row>) => {
  const type = String(data?.["type"]);
  if (type === "nd-extension:public-key-request") say({ type: "nd-extension:public-key", public_key: KEY });
  else if (type === "nd-extension:signature-request") {
    toExtension.push(data);
    if (signs) say({ type: "nd-extension:signature", connection_id: data["connection_id"], signature: SIGNATURE });
  } else if (["nd-extension:connect", "nd-extension:command", "nd-extension:disconnect"].includes(type)) toExtension.push(data);
};
const got = (type: string) => toExtension.filter((one) => one["type"] === `nd-extension:${type}`);
const scoped = (over: Row = {}, source?: Window) => say({ type: "nd-extension:scope", connection_id: CONNECTION, origins: [SITE], tab_count: 2, ...over }, source);

beforeEach(() => {
  asked += 1;
  CONNECTION = `bcn_01935b4e-7c2a-7d10-8f3e-${String(asked).padStart(12, "0")}`;
  PLACE = { ...PLACE, connection_id: CONNECTION };
  installLocks();
  FakeWorker.all = [];
  toExtension = [];
  signs = true;
  vi.stubGlobal("Worker", FakeWorker);
  window.addEventListener("message", extension);
  document.documentElement.setAttribute(MARK, "1.0.0");
});
afterEach(() => {
  act(() => disconnectBrowser("page"));
  unmountAll();
  window.removeEventListener("message", extension);
  document.documentElement.removeAttribute(MARK);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const until = (check: () => void) =>
  vi.waitFor(async () => {
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    check();
  });

function open(over: Row = {}, { locale = "ja", registered = true, refuse = {} as Record<string, string>, page = false, asks = true }: { locale?: "ja" | "en"; registered?: boolean; refuse?: Record<string, string>; page?: boolean; asks?: boolean } = {}) {
  const row: Row = { ...PLACE, purpose: "注文の一覧の表示を確認する", origins: [SITE], state: "requested", challenge: CHALLENGE, end_reason: null, created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString(), local_browser_id: null, opened_at: null, ...over };
  const browsers: Row[] = registered ? [{ local_browser_id: BROWSER, public_key: KEY }] : [];
  const calls: { name: string; item: Row }[] = [];
  const time = { now: NOW };
  /** AI の頼みが、もう一覧にあるか */
  const request = { asked: asks };
  let opened = 0;
  const answer = (name: string, item: Row): unknown => {
    if (refuse[name] !== undefined) return { ok: false, status: ["not_found", "feature_disabled"].includes(refuse[name]) ? 404 : 409, reason: refuse[name] };
    switch (name) {
      case "browser_connections.list":
        return { ok: true, items: request.asked ? [{ ...row }] : [], next_cursor: null };
      case "browser_connections.get_session":
        return { ok: true, item: { session_id: SES, name: SESSION_NAME } };
      case "local_browsers.list":
        return { ok: true, items: browsers, next_cursor: null };
      case "local_browsers.create":
        browsers.push({ ...item, local_browser_id: BROWSER });
        return { ok: true, item: browsers[0] };
      case "browser_connections.open":
        opened += 1;
        Object.assign(row, { state: "open", challenge: String(opened).padStart(43, "d"), end_reason: null });
        return { ok: true, item: { connection_id: CONNECTION, session_id: SES, origins: row["origins"], relay_url: RELAY_URL, ticket: TICKET } };
      case "browser_connections.close":
        Object.assign(row, { state: "closed", end_reason: item["reason"] });
    }
    return { ok: true, item };
  };
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return { kind: "response", status: 200, result: { ok: true, results: [answer(name, items[0]!)] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R17">;
  const io = {
    online: () => true,
    readTime: async () => null,
    device: {
      takeRejection: () => null,
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
      apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
      deny: async () => "held",
      readSnapshot: async () => ({ kind: "none" }),
      pendingOf: async () => null,
      watch: () => () => {},
      records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    },
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => time.now },
  } as unknown as ScreenIo;
  const place = { client, io, machineId: MACHINE, sessionId: SES, returnTo: "/" };
  // 閉じた印を、テストの間で持ち越さない
  const kept = new Map<string, string>();
  const store = createSystemMessages(() => ({ getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => void kept.set(key, value) }));
  function Session() {
    const [elsewhere, setElsewhere] = useState<string | null>(null);
    return (
      <SystemMessagesContext value={store}>
        <BrowserBar {...place} elsewhere={elsewhere as never} />
        <BrowserBar {...place} sessionId="ses_01935b4e-7c2a-7d10-8f3e-00000000e266" elsewhere={null} />
        <BrowserCard {...place} onShown={() => {}} onElsewhere={setElsewhere} />
        <ToastStack />
      </SystemMessagesContext>
    );
  }
  const { host } = render(
    page ? (
      <BrowserPageScreen {...({ client, io, params: { machineId: MACHINE, containerId: SES } } as unknown as RouteScreenProps<"R29">)} />
    ) : (
      <Session />
    ),
    createI18n(locale, "UTC", () => NOW),
  );
  const sent = (name: string) => calls.filter((call) => call.name === name).map(({ item }) => item);
  const card = () => host.querySelector('[data-part="browser-card"]');
  const status = () => host.querySelector('[data-part="browser-status"]')?.textContent;
  const bars = () => host.querySelectorAll('[data-part="browser-bar"]');
  const toasts = () => [...host.querySelectorAll(".nd-toast")];
  const reads = () => sent("browser_connections.list").length;
  /** 一覧を 1 回読み直し、結果を描くまで待つ */
  const reread = async () => {
    const before = reads();
    act(() => announceWritten("browser_connections.close"));
    await until(() => expect(reads()).toBeGreaterThan(before));
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  /** 押して、拡張機能へ範囲を頼むまで進める */
  const press = async (name = "接続") => {
    await until(() => expect(buttonNamed(host, name)).toBeDefined());
    click(buttonNamed(host, name));
  };
  const connect = async () => {
    await press();
    await until(() => expect(got("connect")).toHaveLength(1));
    scoped();
    await until(() => expect(bars()).toHaveLength(1));
  };
  return { host, row, request, calls, time, refuse, sent, status, card, bars, toasts, reread, press, connect };
}

describe("カードから接続する", () => {
  it("本人が押すまで、拡張機能にも API にも接続を頼まない", async () => {
    const { card, calls } = open();
    await until(() => expect(card()?.textContent).toContain(SITE));
    expect(toExtension).toEqual([]);
    expect(FakeWorker.all).toEqual([]);
    expect(calls.every(({ name }) => name === "browser_connections.list")).toBe(true);
  });

  it("署名を添えて開き、範囲が決まるまで帯を出さず、中継から届いた頼みも拡張機能へ渡さない", async () => {
    const { sent, card, bars, press } = open();
    await press();
    await until(() => expect(got("connect")).toEqual([{ type: "nd-extension:connect", connection_id: CONNECTION, origins: [SITE] }]));
    expect(sent("browser_connections.open")).toEqual([{ ...PLACE, local_browser_id: BROWSER, challenge: CHALLENGE, signature: SIGNATURE }]);
    expect(sent("local_browsers.create")).toEqual([]);
    expect(worker().got).toEqual([{ type: "relay", relayUrl: RELAY_URL, ticket: TICKET }]);

    worker().say({ type: "request", channel: 1, request: TABS });
    await until(() => expect(card()?.textContent).toContain("拡張機能のウィンドウ"));
    expect(got("command")).toEqual([]);
    expect(bars()).toHaveLength(0);

    scoped();
    await until(() => expect(got("command")).toEqual([{ type: "nd-extension:command", connection_id: CONNECTION, channel: 1, request: TABS }]));
    expect(bars()).toHaveLength(1);
    expect(card()).toBeNull();
    say({ type: "nd-extension:reply", connection_id: CONNECTION, channel: 1, reply: { ok: true, tabs: [] } });
    expect(worker().got.at(-1)).toEqual({ type: "send", channel: 1, body: { ok: true, tabs: [] } });
  });

  it("この Chrome が未登録なら、登録してから開く", async () => {
    const { sent, press } = open({}, { registered: false });
    await press();
    await until(() => expect(sent("browser_connections.open")).toHaveLength(1));
    expect(sent("local_browsers.create")).toEqual([{ name: "Linux の Chrome", os: "linux", public_key: KEY, idempotency_key: expect.any(String) }]);
  });

  it("ほかの窓と、別の接続の署名は使わない", async () => {
    signs = false;
    const { sent, press } = open();
    await press();
    await until(() => expect(got("signature-request")).toHaveLength(1));
    const wrong = "x".repeat(86);
    say({ type: "nd-extension:signature", connection_id: CONNECTION, signature: wrong }, document.body.appendChild(document.createElement("iframe")).contentWindow!);
    say({ type: "nd-extension:signature", connection_id: OTHER_CONNECTION, signature: wrong });
    say({ type: "nd-extension:signature", connection_id: CONNECTION, signature: SIGNATURE });
    await until(() => expect(sent("browser_connections.open")).toHaveLength(1));
    expect(sent("browser_connections.open")[0]!["signature"]).toBe(SIGNATURE);
  });

  it("API が断れば、理由を出し、中継にも拡張機能にも接続しない", async () => {
    const { host, press } = open({}, { refuse: { "browser_connections.open": "browser_challenge_used" } });
    await press();
    await until(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
    expect(FakeWorker.all).toEqual([]);
    expect(got("connect")).toEqual([]);
    expect(buttonNamed(host, "接続")!.disabled).toBe(false);
  });

  it("拡張機能が配布中のものより古ければ、「接続」と一緒に「拡張機能の更新」を出し、押すと更新の手順を開く", async () => {
    const { host, card } = open();
    const guide = () => card()?.querySelector('[data-part="update-guide"]') ?? null;
    await until(() => expect(buttonNamed(host, "拡張機能の更新")).toBeTruthy());
    expect(guide()).toBeNull();
    expect(buttonNamed(host, "接続")!.disabled).toBe(false);
    click(buttonNamed(host, "拡張機能の更新"));
    expect(guide()!.textContent).toContain("chrome://extensions");
    act(() => document.documentElement.setAttribute(MARK, latest));
    await until(() => expect(guide()).toBeNull());
    expect(card()!.textContent).not.toContain("拡張機能の更新");
  });

  it("「接続しない」は、断ったことを API へ伝え、カードも帯も残さない", async () => {
    const { sent, card, bars, press } = open();
    await press("接続しない");
    await until(() => expect(card()).toBeNull());
    expect(bars()).toHaveLength(0);
    expect(sent("browser_connections.close")).toEqual([{ ...PLACE, reason: "refused" }]);
  });
});

describe("接続している間", () => {
  it("ほかの窓と、別の接続の知らせでは、範囲も接続も変えず、中継へも流さない", async () => {
    const { bars, connect } = open();
    await connect();
    const before = worker().got.length;
    const iframe = document.body.appendChild(document.createElement("iframe")).contentWindow!;
    for (const [connection_id, source] of [[CONNECTION, iframe], [OTHER_CONNECTION, window]] as const) {
      scoped({ connection_id, origins: [MORE], tab_count: 9 }, source);
      say({ type: "nd-extension:reply", connection_id, channel: 1, reply: { ok: true } }, source);
      say({ type: "nd-extension:event", connection_id, event: { event: "tab_closed", tab: 1 } }, source);
      say({ type: "nd-extension:disconnected", connection_id, reason: "icon" }, source);
    }
    await until(() => expect(bars()).toHaveLength(1));
    expect(bars()[0]!.textContent).toContain(SITE);
    expect(bars()[0]!.textContent).not.toContain(MORE);
    expect(worker().got).toHaveLength(before);
    expect(worker().terminated).toBe(false);
  });

  it("帯の「切断」の 1 回で、拡張機能・中継・API のすべてを切り、遅れて届いた頼みを渡さない", async () => {
    const { host, sent, card, bars, toasts, connect } = open();
    await connect();
    click(buttonNamed(host, "切断"));
    expect(bars()).toHaveLength(0);
    expect(got("disconnect")).toHaveLength(1);
    expect(worker().terminated).toBe(true);
    // API の一覧に理由が載る前も、途中で切れたとは出さない
    expect(card()).toBeNull();
    await until(() => expect(sent("browser_connections.list").length).toBeGreaterThan(2));
    expect(card()).toBeNull();
    expect(toasts()).toEqual([]);
    expect(sent("browser_connections.close")).toEqual([{ ...PLACE, reason: "page" }]);
    scoped();
    expect(bars()).toHaveLength(0);
  });

  it("AI が使い終わった知らせで切り、カードも帯もトーストも出さず、拡張機能へは頼みとして渡さない", async () => {
    const { sent, card, bars, toasts, connect } = open();
    await connect();
    worker().say({ type: "request", channel: 9, request: { op: "finish" } });
    expect(bars()).toHaveLength(0);
    expect(worker().terminated).toBe(true);
    await until(() => expect(got("disconnect")).toHaveLength(1));
    expect(got("command")).toEqual([]);
    await until(() => expect(sent("browser_connections.close")).toEqual([{ ...PLACE, reason: "finished" }]));
    await until(() => expect(sent("browser_connections.list").length).toBeGreaterThan(2));
    expect([card(), bars().length, toasts().length]).toEqual([null, 0, 0]);
  });

  it("途切れをまたげない前の版の nd ランタイムでは、中継が切れたら切断し、自動では接続し直さず、API の記録を書き替えない", async () => {
    const { host, row, sent, card, bars, toasts, reread, connect } = open();
    await connect();
    await reread();
    worker().say({ type: "closed" });
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0]!.querySelector("strong")!.textContent).toBe("Chrome との接続が切れました");
    expect(toasts()[0]!.textContent).not.toContain(SITE);
    expect(buttonNamed(host, "再接続")).toBeDefined();
    // API がまだ「つながっている」と返す間も、別のページの接続とは出さない
    await reread();
    expect([card(), bars().length]).toEqual([null, 0]);
    // 閉じた後に、一覧が切れたと返しても、2 度は出さない
    click(toasts()[0]!.querySelector('[data-part="toast-close"]'));
    Object.assign(row, { state: "closed", end_reason: "lost" });
    for (let i = 0; i < 3; i++) await reread();
    expect([card(), bars().length, toasts().length]).toEqual([null, 0, 0]);
    expect(got("disconnect")).toHaveLength(1);
    expect(sent("browser_connections.close")).toEqual([]);
    expect(sent("browser_connections.open")).toHaveLength(1);
  });

  /** 期限を延ばす時計だけを差し替えて、つなぐ */
  const ticking = async (options: Parameters<typeof open>[1] = {}) => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const at = open({}, options);
    await at.connect();
    return { ...at, tick: (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms))) };
  };

  it("操作が無くても 5 分ごとに期限を延ばし、切ると止める", async () => {
    try {
      const { sent, bars, tick } = await ticking();
      const before = sent("browser_connections.extend").length;
      await tick(9 * 60 * 60_000);
      expect(sent("browser_connections.extend").length - before).toBe(9 * 12);
      expect(sent("browser_connections.extend")[0]).toEqual(PLACE);
      expect(bars()).toHaveLength(1);
      act(() => disconnectBrowser("page"));
      const after = sent("browser_connections.extend").length;
      await tick(60 * 60_000);
      expect(sent("browser_connections.extend")).toHaveLength(after);
    } finally {
      vi.useRealTimers();
    }
  });

  it("操作が続いている間だけ、新しい版への切り替えを待たせる印を持ち、2 分止まるか切れると放す", async () => {
    const reading = async () => (await navigator.locks.query()).held?.filter(({ name }) => name === "nd-reading").length;
    const operate = () => worker().say({ type: "request", channel: 1, request: { op: "open", url: SITE } });
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
    const { connect } = open();
    await connect();
    worker().say({ type: "request", channel: 1, request: TABS });
    expect(await reading()).toBe(0);

    vi.useFakeTimers();
    try {
      operate();
      await pass(119_000);
      operate();
      await pass(119_000);
      expect(await reading()).toBe(1);
      await pass(1_000);
      expect(await reading()).toBe(0);
      operate();
      expect(await reading()).toBe(1);
      act(() => disconnectBrowser("page"));
      await pass(0);
      expect(await reading()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("延長を断られたら（フィーチャートグルの Off など）、操作が無くても切断する", async () => {
    try {
      const { toasts, tick } = await ticking({ refuse: { "browser_connections.extend": "feature_disabled" } });
      await tick(5 * 60_000);
      await until(() => expect(toasts()[0]?.textContent).toContain("Chrome との接続が切れました"));
      expect(worker().terminated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("サイトの無い接続では、帯にタブの数だけを出し、カードにサイトの行を出さない", async () => {
    const { card, bars, press } = open({ origins: [] });
    await until(() => expect(card()?.textContent).toContain("注文の一覧の表示を確認する"));
    expect(card()!.textContent).not.toContain("サイト:");
    await press();
    await until(() => expect(got("connect")).toHaveLength(1));
    scoped({ origins: [] });
    await until(() => expect(bars()).toHaveLength(1));
    expect(bars()[0]!.querySelector(".nd-note")!.textContent).toBe("タブ 2");
  });

  it("命令・チケット・署名・中継の URL を、ログにもページの URL にも端末にも残さない", async () => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const { host, connect } = open();
    await connect();
    const secret = "https://staging.example.com/private-page";
    worker().say({ type: "request", channel: 1, request: { op: "open", url: secret } });
    await until(() => expect(got("command")).toHaveLength(1));
    click(buttonNamed(host, "切断"));
    const left = [JSON.stringify(logs.flatMap((spy) => spy.mock.calls)), location.href, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })].join("\n");
    for (const value of [secret, TICKET, SIGNATURE, RELAY_URL]) expect(left).not.toContain(value);
  });
});

describe("中継が途切れたとき", () => {
  /** 時計を刻んで進める。拡張機能の答えは窓の通で届くので、刻むたびに届くのを待つ */
  const pass = (ms: number, step = Math.max(1_000, ms / 200)) =>
    act(async () => {
      for (let at = 0; at < ms; at += step) {
        await vi.advanceTimersByTimeAsync(Math.min(step, ms - at));
        await new Promise((resolve) => setImmediate(resolve));
      }
    });
  /** 前のテストの後始末の通が、遅れて届くことがある */
  const released = () => got("disconnect").filter((one) => one["connection_id"] === CONNECTION).length;
  const relays = () => worker().got.filter(({ type }) => type === "relay");
  /** 途切れをまたげる nd ランタイムとつなぎ、時計を差し替える */
  async function linked(options: Parameters<typeof open>[1] = {}) {
    const at = open({}, options);
    await at.connect();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    worker().say({ type: "linked" });
    return at;
  }
  const quiet = ({ card, bars, toasts }: Awaited<ReturnType<typeof linked>>) => expect([card(), bars().length, toasts().length]).toEqual([null, 1, 0]);
  afterEach(() => void vi.useRealTimers());

  it("拡張機能の接続を保ったまま、新しい署名とチケットでつなぎ直し、フロントには何も出さない", async () => {
    const at = await linked();
    worker().say({ type: "closed" });
    await pass(1_000);
    expect(relays()).toHaveLength(2);
    expect(at.sent("browser_connections.open")[1]).toEqual({ ...PLACE, local_browser_id: BROWSER, challenge: "1".padStart(43, "d"), signature: SIGNATURE, resume: true });
    worker().say({ type: "linked" });
    await pass(5 * 60_000);
    quiet(at);
    expect(relays()).toHaveLength(2);
    expect([got("connect").length, released(), FakeWorker.all.length]).toEqual([1, 0, 1]);
    // 途切れている間に出た答えも、同じ Worker に渡す
    say({ type: "nd-extension:reply", connection_id: CONNECTION, channel: 3, reply: { ok: true } });
    expect(worker().got.at(-1)).toEqual({ type: "send", channel: 3, body: { ok: true } });
  });

  it("通らない間は間隔を空けて試し、戻れば何も出さない", async () => {
    const at = await linked();
    at.refuse["browser_connections.open"] = "containers_unavailable";
    worker().say({ type: "closed" });
    await pass(60_000);
    const tries = at.sent("browser_connections.open").length - 1;
    expect(tries).toBeGreaterThan(3);
    expect(tries).toBeLessThan(10);
    delete at.refuse["browser_connections.open"];
    await pass(15_000);
    expect(relays()).toHaveLength(2);
    worker().say({ type: "linked" });
    await pass(3 * 60_000);
    quiet(at);
  });

  it("2 分のうちに戻らなければ、切れた扱いにして、トーストを 1 回だけ出す", async () => {
    const at = await linked();
    at.refuse["browser_connections.open"] = "containers_unavailable";
    worker().say({ type: "closed" });
    await pass(119_000);
    quiet(at);
    await pass(1_000);
    expect(at.toasts()).toHaveLength(1);
    expect(at.toasts()[0]!.textContent).toContain("Chrome との接続が切れました");
    expect([worker().terminated, released(), at.bars().length]).toEqual([true, 1, 0]);
    const tries = at.sent("browser_connections.open").length;
    await pass(3 * 60_000);
    expect(at.sent("browser_connections.open")).toHaveLength(tries);
    // トーストは自分で消え、もう一度は出ない
    expect(at.toasts()).toEqual([]);
  });

  it.each(["browser_connection_closed", "state_mismatch", "local_browser_not_registered", "feature_disabled"])("API が断れば（%s）、試し続けずに切断する", async (reason) => {
    const at = await linked();
    at.refuse["browser_connections.open"] = reason;
    worker().say({ type: "closed" });
    await pass(1_000);
    expect(worker().terminated).toBe(true);
    await pass(60_000);
    expect(at.sent("browser_connections.open")).toHaveLength(2);
    expect(at.sent("local_browsers.create")).toEqual([]);
  });

  it("つなぎ直した相手が前と違えば、切断する", async () => {
    const at = await linked();
    worker().say({ type: "closed" });
    await pass(1_000);
    worker().say({ type: "replaced" });
    expect(worker().terminated).toBe(true);
    expect(at.toasts()).toHaveLength(1);
  });

  it.each([
    ["帯の「切断」", (at: Awaited<ReturnType<typeof linked>>) => click(buttonNamed(at.host, "切断"))],
    ["アイコンの「切断」", () => say({ type: "nd-extension:disconnected", connection_id: CONNECTION, reason: "icon" })],
    ["AI の close", () => worker().say({ type: "request", channel: 9, request: { op: "finish" } })],
  ])("途切れている間も、%sで終わらせたら、つなぎ直さない", async (_name, finish) => {
    const at = await linked();
    worker().say({ type: "closed" });
    finish(at);
    await pass(3 * 60_000);
    expect(at.sent("browser_connections.open")).toHaveLength(1);
    expect([at.card(), at.bars().length, at.toasts().length]).toEqual([null, 0, 0]);
  });

  it.each([
    ["本人の「切断」", "page", (at: Awaited<ReturnType<typeof linked>>) => click(buttonNamed(at.host, "切断"))],
    ["AI の close", "finished", () => worker().say({ type: "request", channel: 9, request: { op: "finish" } })],
  ])("つなぎ直しを頼んでいる間に%sで終わらせたら、開いた接続も同じ理由（%s）で API から切る", async (_name, reason, finish) => {
    const at = await linked();
    worker().say({ type: "closed" });
    signs = false;
    await pass(1_000);
    finish(at);
    say({ type: "nd-extension:signature", connection_id: CONNECTION, signature: SIGNATURE });
    await pass(1_000);
    expect(at.sent("browser_connections.open")).toHaveLength(2);
    expect(at.sent("browser_connections.close").map((one) => one["reason"])).toEqual([reason, reason]);
    expect(relays()).toHaveLength(1);
  });

  it("つながっている間に終わらせたら、相手に知らせ、相手が中継を切ってから、中継と API を切る", async () => {
    const at = await linked();
    click(buttonNamed(at.host, "切断"));
    expect([at.bars().length, worker().got.at(-1)]).toEqual([0, { type: "end" }]);
    await pass(500);
    expect([worker().terminated, at.sent("browser_connections.close")]).toEqual([false, []]);
    worker().say({ type: "closed" });
    expect(worker().terminated).toBe(true);
    await pass(3 * 60_000);
    expect(at.sent("browser_connections.close")).toEqual([{ ...PLACE, reason: "page" }]);
    expect(at.sent("browser_connections.open")).toHaveLength(1);
  });

  it("終わらせる知らせに答えが無くても、1 秒で中継と API を切る", async () => {
    const at = await linked();
    click(buttonNamed(at.host, "切断"));
    await pass(1_000);
    expect(worker().terminated).toBe(true);
    expect(at.sent("browser_connections.close")).toHaveLength(1);
  });

  it("一度も操作しないまま上限が近づいても、つなぎ替え、途切れてもつなぎ直す", async () => {
    const at = await linked();
    at.time.now += 110 * 60_000;
    await pass(110 * 60_000);
    expect(relays()).toHaveLength(2);
    worker().say({ type: "closed" });
    worker().say({ type: "linked" });
    at.time.now += 60 * 60_000;
    worker().say({ type: "closed" });
    await pass(1_000);
    expect(relays()).toHaveLength(3);
    worker().say({ type: "linked" });
    quiet(at);
  });

  it("中継の 1 本の上限の 2 時間より前に、答えを待つ命令が無くなってから、つなぎ替える", async () => {
    const at = await linked();
    const operate = (channel: number) => worker().say({ type: "request", channel, request: { op: "open", url: SITE } });
    const answer = (channel: number) => say({ type: "nd-extension:reply", connection_id: CONNECTION, channel, reply: { ok: true } });
    for (let channel = 1; channel <= 3; channel += 1) {
      at.time.now += 110 * 60_000;
      operate(channel);
      await pass(110 * 60_000);
      expect(relays()).toHaveLength(channel);
      answer(channel);
      await pass(1_000);
      expect(relays()).toHaveLength(channel + 1);
      // API は、新しいチケットを渡す前に、前の両端を切る
      worker().say({ type: "closed" });
      worker().say({ type: "linked" });
      quiet(at);
    }
    await pass(60_000);
    expect(relays()).toHaveLength(4);
  });

  it("上限の前のつなぎ替えが通らなくても、今の接続は切らず、後でもう一度試す", async () => {
    const at = await linked();
    at.refuse["browser_connections.open"] = "browser_relay_unavailable";
    await pass(110 * 60_000);
    quiet(at);
    delete at.refuse["browser_connections.open"];
    await pass(60_000);
    expect(relays()).toHaveLength(2);
    quiet(at);
  });
});

describe("AI が後からオリジンを頼む", () => {
  it.each([
    { button: "追加", asked: [[SITE], [MORE]] },
    { button: "追加しない", asked: [[SITE]] },
  ])("「$button」で 1 回だけ答え、本人が押すまで拡張機能へ頼まない", async ({ button, asked }) => {
    const { host, row, card, bars, connect } = open();
    await connect();
    row["origins"] = [SITE, MORE];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(
      async () => {
        await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
        expect(card()?.textContent).toContain(MORE);
      },
      { timeout: 8_000 },
    );
    expect(got("connect")).toHaveLength(1);
    click(buttonNamed(host, button));
    await until(() => expect(card()).toBeNull());
    expect(got("connect").map((one) => one["origins"])).toEqual(asked);
    expect(bars()).toHaveLength(1);
  }, 15_000);
});

describe("別のページでつながっている間", () => {
  it.each([true, false])("カードもインストールの手順も出さず、帯の「切断」で API から切る（拡張機能と話せる: %s）", async (talks) => {
    if (!talks) document.documentElement.removeAttribute(MARK);
    const { host, sent, card, bars } = open({ state: "open" });
    await until(() => expect(bars()).toHaveLength(1));
    expect(bars()[0]!.querySelector("p")!.textContent).toBe("別のページで Chrome に接続しています");
    expect(card()).toBeNull();
    click(buttonNamed(host, "切断"));
    await until(() => expect(bars()).toHaveLength(0));
    expect(card()).toBeNull();
    expect(sent("browser_connections.close")).toEqual([{ ...PLACE, reason: "page" }]);
  });

  it("「切断」を断られたら、帯に理由を出し、つながったままと分かる", async () => {
    const { host, card, bars } = open({ state: "open" }, { refuse: { "browser_connections.close": "not_found" } });
    await until(() => expect(bars()).toHaveLength(1));
    click(buttonNamed(host, "切断"));
    await until(() => expect(bars()[0]?.querySelector('[role="alert"]')).toBeTruthy());
    expect(card()).toBeNull();
  });
});

describe("途中で切れたことのトースト", () => {
  it.each(["idle", "max_duration", "lost", "refused", "page", "finished"])("切れた後に開いた会話には（%s）、カードも帯もトーストも出さない", async (end_reason) => {
    const { card, bars, toasts, reread } = open({ state: "closed", end_reason });
    for (let i = 0; i < 3; i++) await reread();
    expect([card(), bars().length, toasts().length]).toEqual([null, 0, 0]);
  });

  it("「再接続」でつなぎ直せて、トーストが消える", async () => {
    const { bars, toasts, press, connect } = open();
    await connect();
    worker().say({ type: "closed" });
    await press("再接続");
    await until(() => expect(got("connect")).toHaveLength(2));
    scoped();
    await until(() => expect(bars()[0]?.textContent).toContain("AI が Chrome を操作できます"));
    expect(toasts()).toEqual([]);
  });

  it("「再接続」を断られたら、理由をトーストに出し、もう一度押せる", async () => {
    const { host, refuse, toasts, press, connect } = open();
    await connect();
    worker().say({ type: "closed" });
    refuse["browser_connections.open"] = "browser_challenge_used";
    await press("再接続");
    await until(() => expect(toasts()[0]?.textContent).not.toContain("Chrome との接続が切れました"));
    expect(toasts()).toHaveLength(1);
    expect(buttonNamed(host, "再接続")!.disabled).toBe(false);
  });

  it("別のページがこの Chrome を使っていてつなげなければ、そのページで切断するよう出す", async () => {
    const { card, toasts, press } = open();
    await press();
    await until(() => expect(got("connect")).toHaveLength(1));
    say({ type: "nd-extension:disconnected", connection_id: CONNECTION, reason: "busy" });
    expect(card()).toBeNull();
    expect(toasts()[0]!.textContent).toContain("別の nd-factory のページ");
  });

  it("別のページの接続が途中で切れたら 1 回だけ出し、拡張機能と話せなければ「再接続」を出さない", async () => {
    document.documentElement.removeAttribute(MARK);
    const { host, row, card, bars, toasts, reread } = open({ state: "open" });
    await until(() => expect(bars()).toHaveLength(1));
    await reread();
    // つないだページがつなぎ直すのを待つ間（5 秒ごとの読み直しで 2 分）は、出さない
    Object.assign(row, { state: "closed", end_reason: "lost" });
    // 本物の時計の読み直しも混ざるので、境目ちょうどは見ない
    for (let i = 0; i < 15; i++) await reread();
    expect(toasts()).toEqual([]);
    for (let i = 0; i < 15; i++) await reread();
    expect(toasts()).toHaveLength(1);
    expect([card(), bars().length]).toEqual([null, 0]);
    expect(buttonNamed(host, "再接続")).toBeUndefined();
    expect(host.querySelector('[data-part="install-guide"]')).toBeNull();
    click(toasts()[0]!.querySelector('[data-part="toast-close"]'));
    await reread();
    expect(toasts()).toEqual([]);
  });

  it("別のページの接続を終わりにしたら、理由が書かれる前の一覧を 1 回読んでも、出さない", async () => {
    const { row, bars, toasts, reread } = open({ state: "open" });
    await until(() => expect(bars()).toHaveLength(1));
    await reread();
    Object.assign(row, { state: "closed", end_reason: "lost" });
    await reread();
    Object.assign(row, { end_reason: "page" });
    for (let i = 0; i < 2; i++) await reread();
    expect(toasts()).toEqual([]);
  });

  it("読み直した直後に、切れた接続を開いていると 1 回返されても、出さない", async () => {
    const { row, bars, toasts, reread } = open({ state: "open" });
    await until(() => expect(bars()).toHaveLength(1));
    Object.assign(row, { state: "closed", end_reason: "lost" });
    for (let i = 0; i < 3; i++) await reread();
    expect(toasts()).toEqual([]);
  });
});

it("拡張機能と話せないページのカードは、手順を「接続の準備」に畳み、押すと開く", async () => {
  document.documentElement.removeAttribute(MARK);
  const { host, card } = open();
  await until(() => expect(card()).not.toBeNull());
  expect(buttonNamed(host, "接続の準備")).toBeDefined();
  expect(host.querySelector('[data-part="install-guide"]')).toBeNull();
  click(buttonNamed(host, "接続の準備"));
  expect(host.querySelector('[data-part="install-guide"]')).not.toBeNull();
});

it("英語でも、カードと帯とトーストの文を出す", async () => {
  const { host, card, bars, toasts, press } = open({}, { locale: "en" });
  await until(() => expect(card()?.textContent).toContain("The AI is asking to control Chrome"));
  await press("Connect");
  await until(() => expect(got("connect")).toHaveLength(1));
  scoped();
  await until(() => expect(bars()[0]?.textContent).toContain("The AI can control Chrome"));
  expect(buttonNamed(host, "Disconnect")).toBeDefined();
  worker().say({ type: "closed" });
  expect(toasts()[0]!.textContent).toContain("The Chrome connection was lost");
  expect(buttonNamed(host, "Reconnect")).toBeDefined();
});

describe("アプリの窓（display-mode: standalone）の会話", () => {
  const inApp = () => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(display-mode: standalone)", addEventListener: () => {}, removeEventListener: () => {} }));
  const PAGE = `${location.origin}/m/${MACHINE}/c/${SES}/browser`;

  it.each([true, false])("カードは「接続」の代わりに「ブラウザーで開く」と「リンクをコピー」を出す（拡張機能と話せる: %s）", async (talks) => {
    inApp();
    if (!talks) document.documentElement.removeAttribute(MARK);
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
    const { host, card } = open();
    await until(() => expect(card()).not.toBeNull());
    expect([...card()!.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["ブラウザーで開く", "リンクをコピー", "接続しない"]);
    click(buttonNamed(host, "リンクをコピー"));
    // マシンとセッションの ID のほかは載せない
    expect(writeText).toHaveBeenCalledWith(PAGE);
  });

  it("「ブラウザーで開く」は、アプリの窓で開かないよう、空のタブを開いてから専用のページへ移す", async () => {
    inApp();
    const tab = { opener: window as unknown, location: { replace: vi.fn() } };
    const opened = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    const { press } = open();
    await press("ブラウザーで開く");
    expect(opened).toHaveBeenCalledWith("about:blank");
    expect(tab.opener).toBeNull();
    expect(tab.location.replace).toHaveBeenCalledWith(PAGE);
  });

  it("専用のページの接続が途中で切れても、トーストに「再接続」を出さない", async () => {
    inApp();
    const { host, row, bars, toasts, reread } = open({ state: "open" });
    await until(() => expect(bars()).toHaveLength(1));
    await reread();
    Object.assign(row, { state: "closed", end_reason: "lost" });
    // つないだページがつなぎ直すのを待つ間（5 秒ごとの読み直しで 2 分）を過ぎるまで読む
    for (let i = 0; i < 30; i++) await reread();
    expect(toasts()).toHaveLength(1);
    expect(buttonNamed(host, "再接続")).toBeUndefined();
  });

  it("ブラウザーのタブのカードには、リンクを出さない", async () => {
    const { host, card } = open();
    await until(() => expect(buttonNamed(host, "接続")).toBeDefined());
    expect(card()!.textContent).not.toMatch(/ブラウザーで開く|リンクをコピー/);
  });
});

describe("接続専用のページ", () => {
  it("頼みが無い間は「接続」を押せず、届くと押せて、「切断」と「再接続」ができる", async () => {
    const { host, request, calls, status, reread, press } = open({}, { page: true, asks: false });
    await until(() => expect(status()).toBe("AI が Chrome の操作を求めるのを待っています"));
    expect(host.textContent).toContain(SESSION_NAME);
    expect(host.textContent).toContain("このタブを開いたままにすると、AI が操作を続けられます");
    expect(buttonNamed(host, "接続")!.disabled).toBe(true);
    request.asked = true;
    await reread();
    expect(status()).toBe("AI が Chrome の操作を求めています");
    await press();
    await until(() => expect(got("connect")).toHaveLength(1));
    expect(status()).toContain("拡張機能のウィンドウ");
    scoped();
    expect(status()).toBe("AI が Chrome を操作できます");
    await press("切断");
    expect(status()).toBe("Chrome から切断しました");
    await press("再接続");
    await until(() => expect(got("connect")).toHaveLength(2));
    scoped();
    expect(status()).toBe("AI が Chrome を操作できます");
    expect(calls.filter(({ name }) => !/^(browser_connections|local_browsers)\./.test(name))).toEqual([]);
  });

  it.each(["not_found", "feature_disabled"])("API が断れば（ほかの人のセッションか、フィーチャートグルの Off: %s）、名前も頼みも出さず、読みにも行かない", async (reason) => {
    const { host, calls } = open({}, { page: true, refuse: { "browser_connections.get_session": reason } });
    await until(() => expect(host.querySelector('[data-state="notFound"]')).not.toBeNull());
    expect(host.querySelectorAll("button")).toHaveLength(0);
    expect(host.textContent).not.toContain(SESSION_NAME);
    expect(new Set(calls.map(({ name }) => name))).toEqual(new Set(["browser_connections.get_session"]));
  });

  it("拡張機能と話せなければ、「接続」の代わりに手順を出し、話せるようになると同じページで「接続」を押せる", async () => {
    document.documentElement.removeAttribute(MARK);
    const { host } = open({}, { page: true });
    const guide = () => host.querySelector('[data-part="install-guide"]');
    await until(() => expect(guide()).not.toBeNull());
    expect(buttonNamed(host, "接続")).toBeUndefined();
    act(() => document.documentElement.setAttribute(MARK, latest));
    await until(() => expect(buttonNamed(host, "接続")?.disabled).toBe(false));
    expect(guide()).toBeNull();
  });

  it("つながっている間に AI がサイトを足すよう頼んだら、このページで答えられる", async () => {
    const { host, row, card, reread, press } = open({}, { page: true });
    await press();
    await until(() => expect(got("connect")).toHaveLength(1));
    scoped();
    row["origins"] = [SITE, MORE];
    await reread();
    expect(card()!.textContent).toContain(MORE);
    click(buttonNamed(host, "追加"));
    await until(() => expect(got("connect").map((one) => one["origins"])).toEqual([[SITE], [MORE]]));
  });

  it("会話の帯から切られたら、途中で切れたとは出さない", async () => {
    const { row, status, reread, press } = open({}, { page: true });
    await press();
    await until(() => expect(got("connect")).toHaveLength(1));
    scoped();
    await reread();
    Object.assign(row, { state: "closed", end_reason: "page" });
    worker().say({ type: "closed" });
    await reread();
    expect(status()).toBe("Chrome から切断しました");
  });

  it.each([
    ["idle", "操作が 15 分無かった"],
    ["max_duration", "8 時間たった"],
    ["finished", "Chrome から切断しました"],
    ["session", "Chrome との接続が切れました"],
  ])("切れた理由（%s）と「再接続」を出す", async (end_reason, text) => {
    const { host, status } = open({ state: "closed", end_reason }, { page: true });
    await until(() => expect(status()).toContain(text));
    expect(buttonNamed(host, "再接続")!.disabled).toBe(false);
  });

  it("別のページでつながっている間は「切断」だけを出し、つなげなかった理由はページに出す", async () => {
    const { host, row, refuse, reread, press } = open({ state: "open" }, { page: true });
    await until(() => expect(host.textContent).toContain("別のページで Chrome に接続しています"));
    expect([...host.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["切断"]);
    Object.assign(row, { state: "requested" });
    await reread();
    refuse["browser_connections.open"] = "browser_challenge_used";
    await press();
    await until(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
  });

  it("英語でも、状態と案内を出す", async () => {
    const { host, status } = open({}, { page: true, asks: false, locale: "en" });
    await until(() => expect(status()).toBe("Waiting for the AI to ask to control Chrome"));
    expect(host.textContent).toContain("Keep this tab open so the AI can keep working");
  });
});

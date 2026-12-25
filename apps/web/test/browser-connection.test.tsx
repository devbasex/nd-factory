import { act, type ComponentProps, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version as latest } from "virtual:nd-browser-extension";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { BrowserBar, BrowserCard } from "../src/screens/local/browser-connection.tsx";
import { disconnectBrowser } from "../src/screens/local/browser-link.ts";
import type { RelayWorkerInput, RelayWorkerOutput } from "../src/screens/local/browser-relay.worker.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// 会話のカードと帯（#2265。docs/nd-factory/detail/browser-card.md）。拡張機能と中継の端の Worker は作り物で、
// 本物との通しは e2e/browser-connection.spec.ts が見る

type Row = Record<string, unknown>;
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e265";
const CONNECTION = "bcn_01935b4e-7c2a-7d10-8f3e-00000000bc01";
const OTHER_CONNECTION = "bcn_01935b4e-7c2a-7d10-8f3e-00000000bc02";
const BROWSER = "lbr_01935b4e-7c2a-7d10-8f3e-00000000f801";
const KEY = `B${"1".repeat(86)}`;
const CHALLENGE = "c".repeat(43);
const SIGNATURE = "s".repeat(86);
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const SITE = "https://staging.example.com";
const MORE = "https://admin.example.com";
const MARK = "data-nd-browser-extension";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const PLACE = { machine_id: MACHINE, session_id: SES, connection_id: CONNECTION };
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

function open(over: Row = {}, { locale = "ja", registered = true, refuse = {} }: { locale?: "ja" | "en"; registered?: boolean; refuse?: Record<string, string> } = {}) {
  const row: Row = { ...PLACE, purpose: "注文の一覧の表示を確認する", origins: [SITE], state: "requested", challenge: CHALLENGE, end_reason: null, created_at: new Date(NOW).toISOString(), updated_at: new Date(NOW).toISOString(), local_browser_id: null, opened_at: null, ...over };
  const browsers: Row[] = registered ? [{ local_browser_id: BROWSER, public_key: KEY }] : [];
  const calls: { name: string; item: Row }[] = [];
  const time = { now: NOW };
  const answer = (name: string, item: Row): unknown => {
    if (refuse[name] !== undefined) return { ok: false, status: 409, reason: refuse[name] };
    switch (name) {
      case "browser_connections.list":
        return { ok: true, items: [{ ...row }], next_cursor: null };
      case "local_browsers.list":
        return { ok: true, items: browsers, next_cursor: null };
      case "local_browsers.create":
        browsers.push({ ...item, local_browser_id: BROWSER });
        return { ok: true, item: browsers[0] };
      case "browser_connections.open":
        Object.assign(row, { state: "open", challenge: "d".repeat(43), end_reason: null });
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
  function Session() {
    const [elsewhere, setElsewhere] = useState<ComponentProps<typeof BrowserBar>["elsewhere"]>(null);
    return (
      <>
        <BrowserBar {...place} elsewhere={elsewhere} />
        <BrowserBar {...place} sessionId="ses_01935b4e-7c2a-7d10-8f3e-00000000e266" elsewhere={null} />
        <BrowserCard {...place} onShown={() => {}} onElsewhere={setElsewhere} />
      </>
    );
  }
  const { host } = render(
    <Session />,
    createI18n(locale, "UTC", () => NOW),
  );
  const sent = (name: string) => calls.filter((call) => call.name === name).map(({ item }) => item);
  const card = () => host.querySelector('[data-part="browser-card"]');
  const bars = () => host.querySelectorAll('[data-part="browser-bar"]');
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
  return { host, row, calls, time, sent, card, bars, press, connect };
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

  it("拡張機能が配布中のものより古ければ、「接続」と一緒に更新の手順を出す", async () => {
    const { host, card } = open();
    await until(() => expect(card()?.querySelector('[data-part="update-guide"]')?.textContent).toContain("chrome://extensions"));
    expect(buttonNamed(host, "接続")!.disabled).toBe(false);
    act(() => document.documentElement.setAttribute(MARK, latest));
    await until(() => expect(card()?.querySelector('[data-part="update-guide"]')).toBeNull());
  });

  it("「接続しない」は、断ったことを API へ伝える", async () => {
    const { sent, card, press } = open();
    await press("接続しない");
    await until(() => expect(card()?.textContent).toContain("Chrome に接続しませんでした"));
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
    const { host, sent, card, bars, connect } = open();
    await connect();
    click(buttonNamed(host, "切断"));
    expect(bars()).toHaveLength(0);
    expect(got("disconnect")).toHaveLength(1);
    expect(worker().terminated).toBe(true);
    await until(() => expect(card()?.textContent).toContain("再接続"));
    expect(sent("browser_connections.close")).toEqual([{ ...PLACE, reason: "page" }]);
    scoped();
    expect(bars()).toHaveLength(0);
  });

  it("中継が切れたら切断し、自動では接続し直さず、API の記録を書き替えない", async () => {
    const { host, sent, bars, connect } = open();
    await connect();
    worker().say({ type: "closed" });
    // API がまだ「つながっている」と返す間も、別のページの接続とは出さない
    await until(() => expect(sent("browser_connections.list").length).toBeGreaterThan(2));
    await until(() => expect(buttonNamed(host, "再接続")).toBeDefined());
    expect(host.textContent).toContain("Chrome との接続が切れました");
    expect(bars()).toHaveLength(0);
    expect(got("disconnect")).toHaveLength(1);
    expect(sent("browser_connections.close")).toEqual([]);
    expect(sent("browser_connections.open")).toHaveLength(1);
  });

  it("期限を延ばすのは操作があったときだけで、60 秒に 1 回まで", async () => {
    const { time, sent, connect } = open();
    await connect();
    time.now += 61_000;
    say({ type: "nd-extension:event", connection_id: CONNECTION, event: { event: "tab_closed", tab: 1 } });
    await until(() => expect(sent("browser_connections.list").length).toBeGreaterThan(1));
    expect(sent("browser_connections.extend")).toEqual([]);
    for (const channel of [1, 2]) worker().say({ type: "request", channel, request: TABS });
    await until(() => expect(sent("browser_connections.extend")).toEqual([PLACE]));
    expect(got("command")).toHaveLength(2);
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

  it("延長を断られたら（期限切れか、フィーチャートグルの Off）、切断する", async () => {
    const { time, bars, connect } = open({}, { refuse: { "browser_connections.extend": "feature_disabled" } });
    await connect();
    time.now += 61_000;
    worker().say({ type: "request", channel: 1, request: TABS });
    await until(() => expect(bars()).toHaveLength(0));
    expect(worker().terminated).toBe(true);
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
    await until(() => expect(card()?.textContent).toContain("Chrome との接続が切れました"));
    expect(bars()).toHaveLength(0);
    expect(sent("browser_connections.close")).toEqual([{ ...PLACE, reason: "page" }]);
    expect(host.querySelector('[data-part="install-guide"]') === null).toBe(talks);
  });

  it("「切断」を断られたら、帯に理由を出し、つながったままと分かる", async () => {
    const { host, card, bars } = open({ state: "open" }, { refuse: { "browser_connections.close": "not_found" } });
    await until(() => expect(bars()).toHaveLength(1));
    click(buttonNamed(host, "切断"));
    await until(() => expect(bars()[0]?.querySelector('[role="alert"]')).toBeTruthy());
    expect(card()).toBeNull();
  });
});

describe("切れた後のカード", () => {
  it.each([
    { end_reason: "busy", text: "別の nd-factory のページ" },
    { end_reason: "idle", text: "15 分" },
    { end_reason: "max_duration", text: "8 時間" },
    { end_reason: "lost", text: "Chrome との接続が切れました" },
  ])("理由（$end_reason）と「再接続」を出す", async ({ end_reason, text }) => {
    const { host, card } = open({ state: "closed", end_reason });
    await until(() => expect(card()?.textContent).toContain(text));
    expect(buttonNamed(host, "再接続")).toBeDefined();
  });

  it("切れて 1 時間を過ぎたら出さない", async () => {
    const { sent, card } = open({ state: "closed", end_reason: "idle", updated_at: new Date(NOW - 3_600_001).toISOString() });
    await until(() => expect(sent("browser_connections.list").length).toBeGreaterThan(0));
    await until(() => expect(card()).toBeNull());
  });
});

it("英語でも、カードと帯の文を出す", async () => {
  const { host, card, bars, press } = open({}, { locale: "en" });
  await until(() => expect(card()?.textContent).toContain("The AI is asking to control Chrome"));
  await press("Connect");
  await until(() => expect(got("connect")).toHaveLength(1));
  scoped();
  await until(() => expect(bars()[0]?.textContent).toContain("The AI can control Chrome"));
  expect(buttonNamed(host, "Disconnect")).toBeDefined();
});

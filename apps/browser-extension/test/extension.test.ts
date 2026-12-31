import { type ExtensionAnswer, extensionAnswer } from "@nd-factory/contracts/browser-extension";
import { retiredWordsIn } from "@nd-factory/contracts/wording";
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { openDB } from "idb";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import manifest from "../public/manifest.json" with { type: "json" };
import { showOperating } from "../src/badge.ts";
import { originPattern } from "../src/origin.ts";
import type { ScopeQuestion } from "../src/scope-window.ts";
import { fakeChrome, fakeEvent, settled } from "./fake-chrome.ts";

const ROOT = join(import.meta.dirname, "..");
const LOCALES = join(ROOT, "public", "_locales");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

type Messages = Record<string, { message: string }>;
const messagesOf = (locale: string) => JSON.parse(read(`public/_locales/${locale}/messages.json`)) as Messages;

describe("マニフェスト", () => {
  it("Manifest V3 で、最小の版が Chrome 128", () => {
    expect([manifest.manifest_version, manifest.minimum_chrome_version]).toEqual([3, "128"]);
  });

  it("入れただけでは、どのサイトにもスクリプトを差し込まない", () => {
    for (const key of ["content_scripts", "externally_connectable"]) expect(manifest).not.toHaveProperty(key);
  });

  it("求める権限は、差し込むこととタブを操作して守ることだけで、オリジンは後から足す", () => {
    expect(manifest.permissions).toEqual(["activeTab", "scripting", "debugger", "declarativeNetRequest", "webNavigation"]);
    // API のホストは、操作しているタブの要求に印を付けるためだけに持つ
    expect(manifest.host_permissions).toEqual(["https://*.amazonaws.com/*"]);
    expect(manifest.optional_host_permissions).toEqual(["https://*/*", "http://localhost/*"]);
  });

  it.each(Object.entries(manifest.icons))("%s ピクセルのアイコンの画像があり、大きさが合う", (size, file) => {
    const png = readFileSync(join(ROOT, "public", file));
    expect([png.toString("latin1", 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual(["PNG", Number(size), Number(size)]);
  });

  it("名前と説明の文言が、既定の言語にある", () => {
    const used = [...JSON.stringify(manifest).matchAll(/__MSG_(\w+)__/g)].map(([, key]) => key);
    expect(used).toEqual(["name", "description"]);
    expect(Object.keys(messagesOf(manifest.default_locale))).toEqual(expect.arrayContaining(used));
  });
});

describe("文言", () => {
  it("日本語と英語があり、キーがそろっている", () => {
    expect(readdirSync(LOCALES).toSorted()).toEqual(["en", "ja"]);
    expect(Object.keys(messagesOf("en")).toSorted()).toEqual(Object.keys(messagesOf("ja")).toSorted());
  });

  it("言い換えた前の語が残っていない", () => {
    expect(Object.values(messagesOf("ja")).flatMap(({ message }) => retiredWordsIn(message))).toEqual([]);
  });

  // Chrome ウェブストアのマニフェストの上限（https://developer.chrome.com/docs/extensions/reference/manifest）
  it.each(["ja", "en"])("%s の名前は 75 字、説明は 132 字までに収まる", (locale) => {
    const { name, description } = messagesOf(locale);
    expect(name?.message.length).toBeLessThanOrEqual(75);
    expect(description?.message.length).toBeLessThanOrEqual(132);
  });
});

describe("アイコンの窓", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** 窓から background への口。`fromBackground` で届け、`sent` に送った通を集める */
  function stubPort() {
    const sent: unknown[] = [];
    const message = fakeEvent();
    return { sent, fromBackground: (body: unknown) => void message.fire(body), port: { onMessage: message, onDisconnect: fakeEvent(), postMessage: (body: unknown) => void sent.push(body) } };
  }
  const draw = (file: string) => (document.documentElement.innerHTML = new DOMParser().parseFromString(read(file), "text/html").documentElement.innerHTML);

  /** `url` のタブでアイコンを押したときの窓を描く。`added` は足してあるオリジンの pattern */
  async function openPopup(locale: string, url: string, added: string[] = [], { port } = stubPort()): Promise<HTMLButtonElement> {
    const messages = messagesOf(locale);
    vi.stubGlobal("chrome", {
      i18n: { getMessage: (key: string) => messages[key]?.message ?? "" },
      runtime: { connect: () => port },
      tabs: { query: () => Promise.resolve([{ url }]) },
      permissions: { contains: ({ origins }: { origins: string[] }) => Promise.resolve(origins.every((origin) => added.includes(origin))) },
    });
    draw(manifest.action.default_popup);
    await import("../src/popup.ts");
    return document.querySelector("button")!;
  }
  const state = () => document.querySelector("#state")?.textContent;

  it.each(["ja", "en"])("%s で名前と説明とボタンを出す", async (locale) => {
    const messages = messagesOf(locale);
    const use = await openPopup(locale, "https://nd.example.com/sessions");
    expect([use.textContent, use.disabled, use.hidden, state()]).toEqual([messages.use?.message, false, false, ""]);
    expect(document.documentElement.lang).toBe(locale);
    expect(document.querySelector("h1")?.textContent).toBe(messages.name?.message);
    expect(document.querySelector("p")?.textContent).toBe(messages.description?.message);
  });

  it.each(["ja", "en"])("%s で、足してあるオリジンではボタンを出さず、足せないページでは押せない", async (locale) => {
    const messages = messagesOf(locale);
    expect((await openPopup(locale, "https://nd.example.com/", ["https://nd.example.com:443/*"])).hidden).toBe(true);
    expect(state()).toBe(messages.added?.message);
    vi.resetModules();
    expect((await openPopup(locale, "http://nd.example.com/")).disabled).toBe(true);
    expect(state()).toBe(messages.unusable?.message);
  });

  it.each(["ja", "en"])("%s で、つないでいる間だけ「切断」を出す", async (locale) => {
    const messages = messagesOf(locale);
    const background = stubPort();
    await openPopup(locale, "https://nd.example.com/", [], background);
    const connection = document.querySelector<HTMLElement>("#connection")!;
    background.fromBackground(false);
    expect(connection.hidden).toBe(true);
    background.fromBackground(true);
    expect(connection.hidden).toBe(false);
    const disconnect = document.querySelector<HTMLButtonElement>("#disconnect")!;
    expect(disconnect.textContent).toBe(messages.disconnect?.message);
    disconnect.click();
    expect(background.sent).toHaveLength(1);
  });

  it.each(["ja", "en"])("%s の許す窓は、求めている nd-factory と、すべてのサイトとタブを操作できることを出し、答えだけを返す", async (locale) => {
    const messages = messagesOf(locale);
    const { port, sent, fromBackground } = stubPort();
    vi.stubGlobal("chrome", { i18n: { getMessage: (key: string) => messages[key]?.message ?? "" }, runtime: { connect: () => port } });
    draw("scope.html");
    await import("../src/scope.ts");
    const [allow, refuse] = ["#allow", "#refuse"].map((id) => document.querySelector<HTMLButtonElement>(id)!) as [HTMLButtonElement, HTMLButtonElement];
    expect(allow.disabled).toBe(true);
    fromBackground({ page: "https://nd.example.com" } satisfies ScopeQuestion);
    const shown = document.body.textContent;
    for (const part of ["https://nd.example.com", messages.scopeAll!.message, messages.scopeWarning!.message]) expect(shown).toContain(part);
    expect([allow.textContent, refuse.textContent]).toEqual([messages.allow?.message, messages.refuse?.message]);
    refuse.click();
    allow.click();
    expect(sent).toEqual([false, true]);
  });
});

describe("originPattern", () => {
  it.each([
    ["https://nd.example.com/sessions?a=1", "https://nd.example.com:443/*"],
    ["https://nd.example.com:8443/", "https://nd.example.com:8443/*"],
    ["http://localhost:5173/", "http://localhost:5173/*"],
    ["http://localhost/", "http://localhost:80/*"],
  ])("%s は、そのオリジンとポートだけに当てる", (url, pattern) => {
    expect(originPattern(url)).toBe(pattern);
  });

  it.each([undefined, "", "http://nd.example.com/", "http://127.0.0.1:5173/", "http://localhost.example.com/", "chrome://extensions/", "file:///tmp/a.html", "https://*/*", "https://*.example.com/*"])("%s は足せない", (url) => {
    expect(originPattern(url)).toBeUndefined();
  });
});

describe("background", () => {
  beforeEach(() => {
    globalThis.indexedDB = new IDBFactory();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** `origins` を許可に持つ Chrome で background.ts を動かす */
  async function start(origins: string[]) {
    const { state, events } = fakeChrome({ patterns: origins });
    vi.resetModules();
    await import("../src/background.ts");
    const ask = (origin?: string) => new Promise<unknown>((resolve) => void events.message.fire({}, origin === undefined ? {} : { origin }, resolve));
    return { registered: state.registered, install: () => Promise.all(events.installed.fire()), ask };
  }
  /** 拡張機能の IndexedDB に置いた鍵の組 */
  const kept = async () => {
    const db = await openDB("nd-browser-extension");
    const pairs = (await db.getAll("keys")) as CryptoKeyPair[];
    db.close();
    return pairs;
  };
  const ADDED = "https://nd.example.com";

  it("Chrome の設定で広い許可が付いても、1 つのオリジンの許可にだけ登録する", async () => {
    const { registered, install } = await start(["https://*/*", "https://nd.example.com/*", "https://nd.example.com:443/*"]);
    await install();
    expect(registered.map(({ matches }) => matches)).toEqual([["https://nd.example.com:443/*"]]);
  });

  it("入れたときに P-256 の鍵の組を 1 つ作り、秘密鍵は取り出せない", async () => {
    await (await start([])).install();
    const [pair, ...rest] = await kept();
    expect(rest).toEqual([]);
    expect(pair!.privateKey).toMatchObject({ algorithm: { name: "ECDSA", namedCurve: "P-256" }, extractable: false, usages: ["sign"] });
    for (const format of ["jwk", "pkcs8"] as const) await expect(crypto.subtle.exportKey(format, pair!.privateKey)).rejects.toThrow();
  });

  it("足したオリジンに、置いた鍵の組の公開鍵を渡し、拡張機能を更新しても変わらない", async () => {
    const first = await start([`${ADDED}:443/*`]);
    await first.install();
    const answer = extensionAnswer.parse(await first.ask(ADDED));
    const raw = await crypto.subtle.exportKey("raw", (await kept())[0]!.publicKey);
    expect(answer.public_key).toBe(Buffer.from(raw).toString("base64url"));

    const updated = await start([`${ADDED}:443/*`]);
    await updated.install();
    expect(await updated.ask(ADDED)).toEqual(answer);
  });

  it("足していないオリジンには、広い許可が付いていても公開鍵を渡さない", async () => {
    const { ask } = await start([`${ADDED}:443/*`, "https://*/*"]);
    for (const origin of [undefined, "null", "https://other.example.com", `${ADDED}:8443`, "http://nd.example.com"]) expect(await ask(origin), origin).toBeUndefined();
  });
});

describe("差し込むスクリプト", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("ページが自分で求めたときだけ答え、埋め込んだページや開いた元のサイトからの求めには答えない", async () => {
    const answer: ExtensionAnswer = { type: "nd-extension:public-key", public_key: `B${"1".repeat(86)}` };
    let asked = 0;
    vi.stubGlobal("chrome", { runtime: { id: "extension", getManifest: () => manifest, sendMessage: () => Promise.resolve(++asked && answer) } });
    await import("../src/page.ts");
    const request = (source: Window) => window.dispatchEvent(new MessageEvent("message", { source, data: { type: "nd-extension:public-key-request" } }));
    const other = document.body.appendChild(document.createElement("iframe")).contentWindow!;
    request(other);
    expect(asked).toBe(0);

    window.dispatchEvent(new MessageEvent("message", { source: window, data: null }));
    expect(asked).toBe(0);
    const answered = vi.spyOn(window, "postMessage");
    request(window);
    await settled(() => expect(answered.mock.calls).toEqual([[answer, location.origin]]));
    expect(asked).toBe(1);
  });

  it("Cookie の求めは、本人がページを押した直後だけ運ぶ", async () => {
    const asked: unknown[] = [];
    const activation = { isActive: false };
    vi.stubGlobal("navigator", { userActivation: activation });
    vi.resetModules();
    vi.stubGlobal("chrome", { runtime: { id: "extension", getManifest: () => manifest, sendMessage: (request: unknown) => Promise.resolve(void asked.push(request)) } });
    await import("../src/page.ts");
    const request = { type: "nd-extension:cookies-request", connector: "notion" };
    const post = () => window.dispatchEvent(new MessageEvent("message", { source: window, data: request }));
    post();
    expect(asked).toEqual([]);
    activation.isActive = true;
    post();
    expect(asked).toEqual([request]);
  });

  it.each([
    { name: "ストアから入れたもの", update_url: "https://clients2.google.com/service/update2/crx", store: true },
    { name: "フォルダーから読み込んだもの", update_url: undefined, store: false },
  ])("$nameに、ストアの印を付けるか: $store", async ({ update_url, store }) => {
    // 前に差し込んだものの印が残っていても、今のものに合わせる
    document.documentElement.toggleAttribute("data-nd-browser-extension-store", !store);
    vi.resetModules();
    vi.stubGlobal("chrome", { runtime: { id: "extension", getManifest: () => ({ ...manifest, update_url }) } });
    await import("../src/page.ts");
    expect(document.documentElement.hasAttribute("data-nd-browser-extension-store")).toBe(store);
    expect(document.documentElement.dataset["ndBrowserExtension"]).toBe(manifest.version);
  });

  it("2 回差し込まれても、つなぐ通を 1 回だけ運ぶ", async () => {
    const sent: unknown[] = [];
    const port = { onMessage: fakeEvent(), onDisconnect: fakeEvent(), postMessage: (body: unknown) => void sent.push(body), disconnect: () => undefined };
    vi.stubGlobal("chrome", { runtime: { id: "extension", getManifest: () => manifest, connect: () => port } });
    for (const _ of [1, 2]) {
      vi.resetModules();
      await import("../src/page.ts");
    }
    const post = (type: string) => window.dispatchEvent(new MessageEvent("message", { source: window, data: { type, connection_id: "bcn_1" } }));
    post("nd-extension:connect");
    // 拡張機能の答えは、求めとして運ばない
    post("nd-extension:scope");
    expect(sent).toEqual([{ type: "nd-extension:connect", connection_id: "bcn_1" }]);

    const answered = vi.spyOn(window, "postMessage");
    port.onDisconnect.fire();
    expect(answered.mock.calls).toEqual([[{ type: "nd-extension:disconnected", connection_id: "bcn_1", reason: "failed" }, location.origin]]);
  });
});

describe("アイコンの印", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each(["ja", "en"])("%s で、そのタブにだけ「AI」と説明を出し、消すと名前に戻る", async (locale) => {
    const messages = messagesOf(locale);
    const shown = new Map<number, { text?: string; title?: string }>();
    const put = ({ tabId, ...value }: { tabId: number; text?: string; title?: string }) => Promise.resolve(void shown.set(tabId, { ...shown.get(tabId), ...value }));
    const ignored = () => Promise.resolve();
    vi.stubGlobal("chrome", {
      i18n: { getMessage: (key: string) => messages[key]?.message ?? "" },
      action: { setBadgeText: put, setTitle: put, setBadgeBackgroundColor: ignored, setBadgeTextColor: ignored },
    });
    await showOperating(7, true);
    expect([...shown]).toEqual([[7, { text: "AI", title: messages.operating?.message }]]);
    await showOperating(7, false);
    expect([...shown]).toEqual([[7, { text: "", title: messages.name?.message }]]);
  });
});

import { retiredWordsIn } from "@nd-factory/contracts/wording";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../public/manifest.json" with { type: "json" };
import { originPattern } from "../src/origin.ts";

const ROOT = join(import.meta.dirname, "..");
const LOCALES = join(ROOT, "public", "_locales");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

type Messages = Record<string, { message: string }>;
const messagesOf = (locale: string) => JSON.parse(read(`public/_locales/${locale}/messages.json`)) as Messages;

describe("マニフェスト", () => {
  it("Manifest V3 で、最小の版が Chrome 128", () => {
    expect([manifest.manifest_version, manifest.minimum_chrome_version]).toEqual([3, "128"]);
  });

  it("入れただけでは、どのサイトとも話せない", () => {
    for (const key of ["host_permissions", "content_scripts", "externally_connectable"]) expect(manifest).not.toHaveProperty(key);
  });

  it("求める権限は、開いているタブを読むことと差し込むことだけで、オリジンは後から足す", () => {
    expect(manifest.permissions).toEqual(["activeTab", "scripting"]);
    expect(manifest.optional_host_permissions).toEqual(["https://*/*", "http://localhost/*"]);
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

  /** `url` のタブでアイコンを押したときの窓を描く。`added` は足してあるオリジンの pattern */
  async function openPopup(locale: string, url: string, added: string[] = []): Promise<HTMLButtonElement> {
    const messages = messagesOf(locale);
    vi.stubGlobal("chrome", {
      i18n: { getMessage: (key: string) => messages[key]?.message ?? "" },
      tabs: { query: () => Promise.resolve([{ url }]) },
      permissions: { contains: ({ origins }: { origins: string[] }) => Promise.resolve(origins.every((origin) => added.includes(origin))) },
    });
    document.documentElement.innerHTML = new DOMParser().parseFromString(read(manifest.action.default_popup), "text/html").documentElement.innerHTML;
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

describe("差し込む先", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("Chrome の設定で広い許可が付いても、1 つのオリジンの許可にだけ登録する", async () => {
    const registered: { matches?: string[] }[] = [];
    let installed: () => Promise<void> = () => Promise.reject(new Error("onInstalled を聞いていない"));
    const ignored = { addListener: () => undefined };
    vi.stubGlobal("chrome", {
      runtime: { onInstalled: { addListener: (listener: () => Promise<void>) => (installed = listener) } },
      permissions: { onAdded: ignored, onRemoved: ignored, getAll: () => Promise.resolve({ origins: ["https://*/*", "https://nd.example.com/*", "https://nd.example.com:443/*"] }) },
      scripting: { unregisterContentScripts: () => Promise.resolve(), registerContentScripts: (scripts: { matches?: string[] }[]) => Promise.resolve(registered.push(...scripts)) },
    });
    await import("../src/background.ts");
    await installed();
    expect(registered.map(({ matches }) => matches)).toEqual([["https://nd.example.com:443/*"]]);
  });
});

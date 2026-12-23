import { retiredWordsIn } from "@nd-factory/contracts/wording";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import manifest from "../public/manifest.json" with { type: "json" };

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

  it.each(["ja", "en"])("%s で名前と説明を出す", async (locale) => {
    const messages = messagesOf(locale);
    vi.stubGlobal("chrome", { i18n: { getMessage: (key: string) => messages[key]?.message ?? "" } });
    document.documentElement.innerHTML = new DOMParser().parseFromString(read(manifest.action.default_popup), "text/html").documentElement.innerHTML;
    await import("../src/popup.ts");
    expect(document.documentElement.lang).toBe(locale);
    expect(document.querySelector("h1")?.textContent).toBe(messages.name?.message);
    expect(document.querySelector("p")?.textContent).toBe(messages.description?.message);
  });
});

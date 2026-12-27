import { zipSync } from "fflate";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { version as latest } from "virtual:nd-browser-extension";
import { askPublicKey, isOlderExtension } from "../src/app/browser-extension.ts";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { LocalBrowserList } from "../src/screens/me-local-browsers.tsx";
import { SettingsFrame } from "../src/screens/settings/settings-frame.tsx";
import { fakeFolder, OLD_EXTENSION, OLD_VERSION, textsOf } from "./support/fake-folder.ts";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// 設定の「PC の Chrome」（#2215。docs/nd-factory/local-browser.md の「設定の一覧と登録」）。本物の拡張機能との通しは e2e/local-browsers.spec.ts が見る

type Row = Record<string, unknown>;
const KEY = `B${"1".repeat(86)}`;
const OTHER_KEY = `B${"2".repeat(86)}`;
const MARK = "data-nd-browser-extension";
const STORE_MARK = "data-nd-browser-extension-store";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const browser = (over: Row = {}): Row => ({
  local_browser_id: "lbr_01935b4e-7c2a-7d10-8f3e-00000000f801",
  name: "macOS の Chrome",
  os: "macos",
  public_key: KEY,
  origins: [],
  created_at: "2026-01-01T00:00:00.000Z",
  last_used_at: null,
  version: 1,
  ...over,
});

const EXTENSION_ZIP = zipSync({ "manifest.json": new TextEncoder().encode(JSON.stringify({ name: "__MSG_name__", version: latest })) });

const answerFrom = (source: Window, public_key: string) => window.dispatchEvent(new MessageEvent("message", { source, data: { type: "nd-extension:public-key", public_key } }));
/** 拡張機能の差し込むスクリプトの代わり。求められたら公開鍵を返す */
let extensionKey: string | null = null;
/** 読み込み直しの頼みへの答え。null は、頼みを知らない古い拡張機能 */
let reloads: "now" | "disconnected" | "unchanged" | null = null;
const extension = ({ data }: MessageEvent<{ type?: string }>) => {
  if (data?.type === "nd-extension:reload-request" && reloads !== null) window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "nd-extension:reload", when: reloads } }));
  if (data?.type === "nd-extension:public-key-request" && extensionKey !== null) answerFrom(window, extensionKey);
};

beforeEach(() => {
  installLocks();
  extensionKey = reloads = null;
  window.addEventListener("message", extension);
});
afterEach(() => {
  unmountAll();
  window.removeEventListener("message", extension);
  Reflect.deleteProperty(window, "showDirectoryPicker");
  for (const mark of [MARK, STORE_MARK]) document.documentElement.removeAttribute(mark);
  vi.useRealTimers();
});

// 描き直しは act を抜けたときに済むので、確かめるたびに act を通す
const until = (check: () => void) =>
  vi.waitFor(async () => {
    await act(() => new Promise((resolve) => setImmediate(resolve)));
    check();
  }, { interval: 1 });

/** 行を持つ作り物の API につないで、項目の中身を描く */
function open(initial: Row[], locale: "ja" | "en" = "ja") {
  let rows = initial;
  const calls: { name: string; item: Row }[] = [];
  const answer = (name: string, item: Row): unknown => {
    if (name === "local_browsers.create") rows = [...rows, browser({ ...item, local_browser_id: "lbr_01935b4e-7c2a-7d10-8f3e-00000000f802" })];
    else if (name === "local_browsers.update") rows = rows.map((row) => ({ ...row, name: item["name"], version: Number(row["version"]) + 1 }));
    else if (name === "local_browsers.delete") rows = [];
    else return { ok: true, items: rows, next_cursor: null };
    return { ok: true, item: name === "local_browsers.delete" ? item : rows.at(-1) };
  };
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return { kind: "response", status: 200, result: { ok: true, results: [answer(name, items[0]!)] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R14">;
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
    clock: { epochMs: () => NOW },
    download: async () => EXTENSION_ZIP,
  } as unknown as ScreenIo;
  const { host } = render(<LocalBrowserList client={client} io={io} onCount={() => {}} />, createI18n(locale, "UTC", () => NOW));
  const sent = (name: string) => calls.filter((call) => call.name === name).map(({ item }) => item);
  return { host, sent };
}

describe("拡張機能から受ける公開鍵", () => {
  it("埋め込んだページや開いた元のサイトから届いた鍵と、形の合わない鍵は使わない", async () => {
    const asked = askPublicKey();
    answerFrom(document.body.appendChild(document.createElement("iframe")).contentWindow!, OTHER_KEY);
    answerFrom(window, "short");
    answerFrom(window, KEY);
    expect(await asked).toBe(KEY);
  });

  it("答えが来なければ、待ち続けずに null を返す", async () => {
    vi.useFakeTimers();
    const asked = askPublicKey();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await asked).toBeNull();
  });
});

describe("登録・名前の変更・削除", () => {
  it.each([
    { locale: "ja", guide: ["「Chrome に追加」", "警告を出します", "nd-factory Chrome 接続", "この nd-factory を使う"], register: "この Chrome を登録" },
    { locale: "en", guide: ["\"Add to Chrome\"", "Chrome warns", "nd-factory Chrome Connector", "Use this nd-factory"], register: "Register this Chrome" },
  ] as const)("拡張機能が無ければ案内を出し、ページを開いたまま足すと、ボタンを押さずに登録まで済む（$locale）", async ({ locale, guide, register }) => {
    const { host, sent } = open([], locale);
    const shown = () => host.querySelector('[data-part="install-guide"]');
    await until(() => expect(shown()).not.toBeNull());
    for (const text of guide) expect(shown()!.textContent).toContain(text);
    // 別の拡張機能へ案内しない
    expect([...shown()!.querySelectorAll("a")].map(({ href, rel }) => ({ href, rel }))).toEqual([{ href: "https://chromewebstore.google.com/detail/nmgienknkjmfpngkbglgkjfkpjggdpfa", rel: "noopener noreferrer" }]);
    expect(buttonNamed(host, register)).toBeUndefined();

    extensionKey = KEY;
    act(() => document.documentElement.setAttribute(MARK, "1.0.0"));
    await until(() => expect(host.querySelector('[data-part="this-browser"]')).not.toBeNull());
    expect(shown()).toBeNull();
    expect(buttonNamed(host, register)).toBeUndefined();
    expect(sent("local_browsers.create")).toHaveLength(1);
  });

  it("ページを開いたときから拡張機能と話せるなら、押すまで登録しない", async () => {
    extensionKey = KEY;
    document.documentElement.setAttribute(MARK, latest);
    const { host, sent } = open([]);
    await until(() => expect(buttonNamed(host, "この Chrome を登録")).toBeDefined());
    expect(sent("local_browsers.create")).toEqual([]);
  });

  it("登録済みの Chrome で nd-factory を追加し直しても、もう一度登録しない", async () => {
    const { host, sent } = open([browser()]);
    await until(() => expect(host.querySelector("[data-browser]")).not.toBeNull());
    extensionKey = KEY;
    act(() => document.documentElement.setAttribute(MARK, latest));
    await until(() => expect(host.querySelector('[data-part="this-browser"]')).not.toBeNull());
    expect(sent("local_browsers.create")).toEqual([]);
  });

  it("受けた公開鍵で登録し、登録した後はボタンの代わりに「この Chrome」の印を出す", async () => {
    extensionKey = KEY;
    document.documentElement.setAttribute(MARK, "1.0.0");
    const { host, sent } = open([browser({ public_key: OTHER_KEY })]);
    await until(() => expect(buttonNamed(host, "この Chrome を登録")).toBeDefined());
    expect(host.querySelector('[data-part="this-browser"]')).toBeNull();
    click(buttonNamed(host, "この Chrome を登録"));
    await until(() => expect(host.querySelector('[data-part="this-browser"]')).not.toBeNull());
    expect(sent("local_browsers.create")).toEqual([{ name: "Linux の Chrome", os: "linux", public_key: KEY, idempotency_key: expect.any(String) }]);
    expect(buttonNamed(host, "この Chrome を登録")).toBeUndefined();
  });

  it("拡張機能が答えなければ、何も送らずに直し方を出す", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    document.documentElement.setAttribute(MARK, "1.0.0");
    const { host, sent } = open([]);
    await act(() => vi.advanceTimersByTimeAsync(3000));
    click(buttonNamed(host, "この Chrome を登録"));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("拡張機能から応答がありません");
    expect(sent("local_browsers.create")).toEqual([]);
  });

  it("名前は、読んだ版を付けて変え、削除は確認のダイアログを出さずにすぐ送る", async () => {
    const { host, sent } = open([browser({ version: 4 })]);
    await until(() => expect(host.querySelector("[data-browser]")).not.toBeNull());
    click(buttonNamed(host, "名前を変更"));
    typeInto(document.querySelector("dialog input"), " acme の Chrome ");
    click([...document.querySelectorAll("dialog button")].find((button) => button.textContent === "名前を保存"));
    await until(() => expect(host.querySelector("[data-browser] strong")?.textContent).toBe("acme の Chrome"));
    expect(document.querySelector("dialog")).toBeNull();
    const local_browser_id = browser()["local_browser_id"];
    expect(sent("local_browsers.update")).toEqual([{ local_browser_id, version: 4, name: "acme の Chrome" }]);

    click(buttonNamed(host, "削除"));
    expect(document.querySelector("dialog")).toBeNull();
    await until(() => expect(host.querySelector("[data-browser]")).toBeNull());
    expect(sent("local_browsers.delete")).toEqual([{ local_browser_id }]);
  });
});

describe("拡張機能の更新", () => {
  it.each([
    { locale: "ja", steps: ["今のままでも使える", "拡張機能をダウンロード", "chrome://extensions", "置き換えます", "「詳細」", "「ロード元」", "Chrome ウェブストアのものに替える"] },
    { locale: "en", steps: ["no hurry", "Download the extension", "chrome://extensions", "Replace", "\"Details\"", "\"Loaded from\"", "version in the Chrome Web Store"] },
  ] as const)("フォルダーに書けないブラウザーでは、配布中のものより古ければ zip の手順とフォルダーの場所の調べ方を出し、同じなら出さない（$locale）", async ({ locale, steps }) => {
    document.documentElement.setAttribute(MARK, "0.1.0");
    const { host } = open([browser()], locale);
    const shown = () => host.querySelector('[data-part="update-guide"]');
    await until(() => expect(host.querySelector("[data-browser]")).not.toBeNull());
    for (const text of steps) expect(shown()?.textContent).toContain(text);
    expect(shown()!.querySelector("a")!.getAttribute("href")).toMatch(/^\/downloads\/nd-browser-extension-[0-9a-f]{12}\.zip$/);
    act(() => document.documentElement.setAttribute(MARK, latest));
    await until(() => expect(shown()).toBeNull());
  });

  it.each([
    { name: "ストアの印のあるもの", version: OLD_VERSION, store: true, shown: false },
    { name: "印を付ける前にストアに出したもの", version: "2026.1226.934.11533", store: false, shown: false },
    { name: "同じころにフォルダーに書いたもの", version: "2026.1226.934.11534", store: false, shown: true },
  ])("$nameが古いとき、更新の案内を出すか: $shown", async ({ version, store, shown }) => {
    document.documentElement.setAttribute(MARK, version);
    document.documentElement.toggleAttribute(STORE_MARK, store);
    const { host } = open([browser()]);
    await until(() => expect(host.querySelector("[data-browser]")).not.toBeNull());
    expect(host.querySelector('[data-part="update-guide"]') !== null).toBe(shown);
  });

  /** フォルダーを選ぶ窓が `folder` を返すブラウザーで、更新の案内を開く */
  async function openUpdate(folder: ReturnType<typeof fakeFolder>, locale: "ja" | "en" = "ja") {
    Object.assign(window, { showDirectoryPicker: async () => folder.handle });
    document.documentElement.setAttribute(MARK, OLD_VERSION);
    const { host } = open([browser()], locale);
    const guide = () => host.querySelector('[data-part="update-guide"]');
    const press = async (name: string) => {
      await until(() => expect(buttonNamed(host, name)?.disabled).toBe(false));
      click(buttonNamed(host, name));
    };
    return { guide, press };
  }

  it.each([
    { reloads: "now", locale: "ja", pick: "フォルダーを選択して更新", next: "更新", says: "切り替えています" },
    { reloads: "disconnected", locale: "ja", pick: "フォルダーを選択して更新", next: "更新", says: "接続が切れると、自動で" },
    { reloads: null, locale: "ja", pick: "フォルダーを選択して更新", next: "フォルダーを選び直す", says: "今回だけ chrome://extensions を開いて「更新」" },
  ] as const)("選んだフォルダーに書き、拡張機能の答え（$reloads）に合う案内を出す（$locale）", async ({ reloads: answer, locale, pick, next, says }) => {
    reloads = answer;
    if (answer === null) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => void vi.useRealTimers());
    }
    const folder = fakeFolder(OLD_EXTENSION);
    const { guide, press } = await openUpdate(folder, locale);
    await until(() => expect(guide()?.textContent).toContain("chrome://extensions"));
    expect(guide()!.querySelector("a")).toBeNull();
    await press(pick);
    // 答えない拡張機能では、待つ 3 秒を過ぎてから案内を出す
    await until(() => {
      if (answer === null) act(() => void vi.advanceTimersByTime(1_000));
      expect(guide()?.querySelector('[role="status"]')?.textContent).toContain(says);
    });
    expect(JSON.parse(textsOf(folder)["manifest.json"]!)).toMatchObject({ version: latest });
    await press(next);
  });

  it("Chrome が別のフォルダーを読み込んでいたら、そのことを出し、もう一度選ばせる", async () => {
    reloads = "unchanged";
    const { guide, press } = await openUpdate(fakeFolder(OLD_EXTENSION));
    await press("フォルダーを選択して更新");
    await until(() => expect(guide()?.querySelector('[role="alert"]')?.textContent).toContain("別のフォルダー"));
    await press("フォルダーを選択して更新");
  });

  it("この拡張機能のものでないフォルダーなら、何も書き換えずに理由を出す", async () => {
    const files = { "report.txt": "mine" };
    const folder = fakeFolder(files);
    const { guide, press } = await openUpdate(folder);
    await press("フォルダーを選択して更新");
    await until(() => expect(guide()?.querySelector('[role="alert"]')?.textContent).toContain("この拡張機能のものではない"));
    expect(textsOf(folder)).toEqual(files);
  });

  it("書いている途中で失敗したら、前のファイルに戻し、理由と zip の手順を出す", async () => {
    const folder = fakeFolder(OLD_EXTENSION, { path: "manifest.json", step: "close" });
    const { guide, press } = await openUpdate(folder);
    await press("フォルダーを選択して更新");
    await until(() => expect(guide()?.querySelector('[role="alert"]')?.textContent).toContain("前のバージョンはそのまま使えます"));
    expect(guide()!.querySelector("a")).not.toBeNull();
    expect(textsOf(folder)).toEqual(OLD_EXTENSION);
  });

  it("フォルダーを選ぶ窓を閉じただけなら、何も出さない", async () => {
    const { guide, press } = await openUpdate(fakeFolder({}));
    Object.assign(window, { showDirectoryPicker: () => Promise.reject(new DOMException("closed", "AbortError")) });
    await press("フォルダーを選択して更新");
    await until(() => expect(guide()?.querySelector("button")?.disabled).toBe(false));
    expect(guide()!.querySelector('[role="alert"], [role="status"], a')).toBeNull();
  });

  it.each([
    { name: "束ねる前の仮のバージョン", current: "0.1.0", older: true },
    { name: "時刻が古く、中身が違う", current: "2026.1105.903.7", older: true },
    { name: "時刻は古いが、中身が同じ", current: "2026.1105.903.41234", older: false },
    { name: "同じもの", current: "2026.1225.952.41234", older: false },
    { name: "別の環境から入れた、より新しいもの", current: "2027.101.3.7", older: false },
  ])("$name（$current）", ({ current, older }) => {
    expect(isOlderExtension(current, "2026.1225.952.41234")).toBe(older);
  });
});

describe("フィーチャートグル local_browser", () => {
  const frame = (flags: ReadonlyMap<string, boolean>, tab: "me" | "machines") =>
    render(
      <FeatureFlagsContext value={flags}>
        <SettingsFrame tab={tab} items={tab === "me" ? [{ id: "browsers", title: "settings.me.browsers", state: null, value: null, body: <p>一覧の中身</p> }] : []} />
      </FeatureFlagsContext>,
      {},
      "/me?item=browsers",
    ).host;
  const foundIn = (host: HTMLElement) => {
    typeInto(host.querySelector('input[type="search"]'), "Chrome");
    return [...host.querySelectorAll('[data-part="settings-found"] a')].map((link) => link.getAttribute("href"));
  };

  it.each([
    { name: "On", flags: new Map([["local_browser", true]]), shown: true },
    { name: "Off", flags: new Map([["local_browser", false]]), shown: false },
    { name: "まだ読めていない", flags: new Map<string, boolean>(), shown: false },
  ])("$name のとき、URL を直に開いた項目と、どの区分からの検索にも出すのは On だけ", ({ flags, shown }) => {
    const host = frame(flags, "me");
    expect(host.textContent!.includes("一覧の中身")).toBe(shown);
    const found = shown ? ["/me?item=browsers"] : [];
    expect([foundIn(host), foundIn(frame(flags, "machines"))]).toEqual([found, found]);
  });
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserEnvironment, browserName, type BrowserInfo, environmentFit, isAppleBrowser } from "../src/app/browser-environment.ts";
import { thisOs } from "../src/app/browser-extension.ts";

// 今のブラウザーの見分けと、要る環境に合うかの判定（#2717。docs/nd-factory/human-checks.md の「実機に合うかの見分け」）

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 12_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/12.0 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
const ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const WINDOWS = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
const CHROMEOS = "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

const info = (userAgent: string, rest: Partial<BrowserInfo> = {}): BrowserInfo => ({ userAgent, maxTouchPoints: 0, ...rest });

afterEach(() => vi.restoreAllMocks());

describe("ブラウザーの見分け", () => {
  it.each<[string, BrowserInfo, ReturnType<typeof browserEnvironment>]>([
    ["iPhone", info(IPHONE, { maxTouchPoints: 5 }), { os: "ios", device: "phone" }],
    ["Android のスマートフォン", info(ANDROID, { maxTouchPoints: 5 }), { os: "android", device: "phone" }],
    ["Android のタブレット", info(ANDROID_TABLET, { maxTouchPoints: 5 }), { os: "android", device: "tablet" }],
    ["Mac と名乗る iPad", info(MAC, { maxTouchPoints: 5 }), { os: "ios", device: "tablet" }],
    ["iPad と名乗る iPad", info(IPAD, { maxTouchPoints: 5 }), { os: "ios", device: "tablet" }],
    ["macOS", info(MAC), { os: "macos", device: "pc" }],
    ["タッチのできる Windows", info(WINDOWS, { maxTouchPoints: 10 }), { os: "windows", device: "pc" }],
    ["Linux", info(LINUX), { os: "linux", device: "pc" }],
    ["ChromeOS", info(CHROMEOS), { os: "chromeos", device: "pc" }],
    ["知らない値", info("ExampleBrowser/1.0"), { os: null, device: "unknown" }],
    ["空の値", info(""), { os: null, device: "unknown" }],
    ["userAgentData だけで分かる Android のスマートフォン", info("", { userAgentData: { platform: "Android", mobile: true } }), { os: "android", device: "phone" }],
    ["userAgentData と userAgent が違えば、userAgentData", info(LINUX, { userAgentData: { platform: "Chrome OS", mobile: false } }), { os: "chromeos", device: "pc" }],
    ["userAgentData の platform が Unknown なら、userAgent", info(WINDOWS, { userAgentData: { platform: "Unknown", mobile: false } }), { os: "windows", device: "pc" }],
  ])("%s", (_name, browser, expected) => {
    expect(browserEnvironment(browser)).toEqual(expected);
  });
});

describe("要る環境に合うか", () => {
  const needs = (place: Parameters<typeof environmentFit>[0]["place"], os: Parameters<typeof environmentFit>[0]["os"] = null) => ({ place, os, note: null });
  const iphone = browserEnvironment(info(IPHONE));
  const ipad = browserEnvironment(info(MAC, { maxTouchPoints: 5 }));
  const mac = browserEnvironment(info(MAC));
  const unknown = browserEnvironment(info(""));

  it.each<[string, Parameters<typeof environmentFit>, ReturnType<typeof environmentFit>]>([
    ["スマートフォンが要り、スマートフォン", [needs("phone"), iphone], "fits"],
    ["スマートフォンが要り、タブレット", [needs("phone"), ipad], "differs"],
    ["Android のスマートフォンが要り、iPhone", [needs("phone", "android"), iphone], "differs"],
    ["PC のブラウザーが要り、PC", [needs("pc_browser"), mac], "fits"],
    ["PC のブラウザーが要り、スマートフォン", [needs("pc_browser"), iphone], "differs"],
    ["OS の実機が要り、同じ OS", [needs("os_device", "macos"), mac], "fits"],
    ["OS の実機が要り、違う OS", [needs("os_device", "windows"), mac], "differs"],
    ["OS の実機が要るが、どの OS か書いていない", [needs("os_device"), mac], "unknown"],
    ["行える場所が書かれていない", [needs("unspecified"), mac], "unknown"],
    ["見分けられないブラウザー", [needs("phone"), unknown], "unknown"],
    ["権限の要る設定は見分けない", [needs("permission"), mac], null],
    ["場面が来たときは見分けない", [needs("occasion"), unknown], null],
  ])("%s", (_name, args, expected) => {
    expect(environmentFit(...args)).toBe(expected);
  });
});

describe("OS の見分けを寄せた所の動き", () => {
  // マシンの登録とショートカットは Apple の OS かだけを、手元の Chrome の登録は 3 つの OS の名前を使う
  it.each([
    ["macOS", MAC, true, "macos"],
    ["iPhone", IPHONE, true, "macos"],
    ["Windows", WINDOWS, false, "windows"],
    ["Android", ANDROID, false, "linux"],
    ["ChromeOS", CHROMEOS, false, "linux"],
    ["知らない値", "ExampleBrowser/1.0", false, "linux"],
  ])("%s", (_name, userAgent, apple, os) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    expect([isAppleBrowser(), thisOs().os]).toEqual([apple, os]);
  });
});

describe("ブラウザーの名前", () => {
  it.each([
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", "Chrome"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0", "Edge"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1", "Chrome"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15", "Safari"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", "Firefox"],
    ["curl/8.0", null],
  ])("%s は %s", (userAgent, name) => {
    expect(browserName({ userAgent })).toBe(name);
  });
});

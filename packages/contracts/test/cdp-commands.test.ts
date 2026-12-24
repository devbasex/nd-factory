import { describe, expect, it } from "vitest";
import { browserRequest } from "../src/browser-extension.ts";
import { CDP_COMMANDS } from "../src/cdp-commands.ts";

// 命令の一覧（docs/nd-factory/local-browser.md の「命令の一覧」）。載せない命令を一覧に足すと、ここが落ちる

const allowed: ReadonlySet<string> = new Set(CDP_COMMANDS);

// 名前と、載せない理由
const FORBIDDEN = {
  "Network.getCookies": "Cookie を取り出せる",
  "Network.getAllCookies": "Cookie を取り出せる",
  "Network.setCookie": "Cookie を書き換えられる",
  "Network.loadNetworkResource": "許していないオリジンの中身を読める",
  "Page.getCookies": "Cookie を取り出せる",
  "Page.getNavigationHistory": "許す前に開いた URL を読める",
  "Page.navigateToHistoryEntry": "許していないページへ、通信を出さずに戻れる",
  "DOM.setFileInputFiles": "PC のファイルを読ませられる",
} as const;

describe("CDP_COMMANDS", () => {
  it.each(Object.entries(FORBIDDEN))("%s を載せない（%s）", (method) => {
    expect(allowed.has(method)).toBe(false);
    expect(browserRequest.safeParse({ op: "command", tab: 1, session: null, method, params: {} }).success).toBe(false);
  });

  it("Cookie と保存の中身を読む領域・ブラウザー全体の領域を載せない", () => {
    expect(CDP_COMMANDS.filter((name) => /^(Storage|Browser|DOMStorage|IndexedDB|CacheStorage|FileSystem|IO|Fetch)\./.test(name))).toEqual([]);
  });

  it("Target は、タブの中の埋め込みへつなぐ命令だけで、タブを選ぶ命令を載せない", () => {
    expect(CDP_COMMANDS.filter((name) => name.startsWith("Target."))).toEqual(["Target.setAutoAttach"]);
  });

  it("開く・クリック・入力・スクリーンショットに要る命令は受ける", () => {
    for (const method of ["Page.navigate", "Input.dispatchMouseEvent", "Input.insertText", "Page.captureScreenshot"]) {
      expect(browserRequest.safeParse({ op: "command", tab: 1, session: null, method, params: {} }).success).toBe(true);
    }
  });
});

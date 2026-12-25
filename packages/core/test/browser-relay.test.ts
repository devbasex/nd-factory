import { browserEvent, browserReply, browserRequest, type BrowserRequest } from "@nd-factory/contracts/browser-extension";
import { describe, expect, it } from "vitest";
import { BROWSER_EVENT_CHANNEL, browserBody, browserItem, isBrowserOperation } from "../src/browser-relay.ts";
import { decodeItems, encodeItems, RELAY_KINDS } from "../src/editor-relay.ts";

// 手元の Chrome の操作を中継に載せる形（docs/nd-factory/local-browser.md の「中継に載せる形」）

const click: BrowserRequest = { op: "command", tab: 7, session: null, method: "Input.dispatchMouseEvent", params: { type: "mousePressed", x: 1, y: 2 } };

describe("browser-relay", () => {
  it("種類は 10 で、ファイルの操作と混ざらない", () => {
    expect(browserItem(1, click).kind).toBe(10);
    expect(browserBody({ ...browserItem(1, click), kind: RELAY_KINDS.files }, browserRequest)).toBeNull();
  });

  it("頼み・答え・知らせが、中継のバイト列を通っても同じ中身になる", () => {
    const reply = { ok: true, result: { data: "画像" } } as const;
    const event = { event: "tab_opened", tab: 7, url: "https://staging.example.com/", title: "題" } as const;
    const [first, second, third] = decodeItems(encodeItems([browserItem(3, click), browserItem(3, reply), browserItem(BROWSER_EVENT_CHANNEL, event)]));
    expect([first!.channel, browserBody(first!, browserRequest)]).toEqual([3, click]);
    expect(browserBody(second!, browserReply)).toEqual(reply);
    expect(browserBody(third!, browserEvent)).toEqual(event);
  });

  it("タブの一覧と、使い終わった知らせは、Chrome の操作に数えない", () => {
    expect([click, { op: "tabs" } as const, { op: "finish" } as const].map(isBrowserOperation)).toEqual([true, false, false]);
  });

  it("一覧に無い命令と、JSON でない中身は読まない", () => {
    const item = browserItem(1, click);
    const withText = (text: string) => ({ ...item, data: new TextEncoder().encode(text) });
    expect(browserBody(withText(JSON.stringify({ ...click, method: "Network.getCookies" })), browserRequest)).toBeNull();
    expect(browserBody(withText("{"), browserRequest)).toBeNull();
  });
});

import { browserEvent, browserReply, browserRequest, type BrowserRequest } from "@nd-factory/contracts/browser-extension";
import { describe, expect, it } from "vitest";
import { BROWSER_EVENT_CHANNEL, type BrowserPeerNews, browserBody, browserItem, createBrowserStream, isBrowserOperation } from "../src/browser-relay.ts";
import { decodeItems, encodeItems, RELAY_KINDS, type RelayItem } from "../src/editor-relay.ts";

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

describe("途切れをまたぐ流れ", () => {
  /** 端 1 つ。got は受けた項目の番号、peers は名乗りの知らせ */
  function side() {
    const got: number[] = [];
    const peers: BrowserPeerNews[] = [];
    const stream = createBrowserStream((item) => got.push(item.channel), (news) => peers.push(news));
    return { got, peers, stream, send: (...channels: number[]) => channels.forEach((n) => stream.send(browserItem(n, { op: "tabs" }))) };
  }
  type Side = ReturnType<typeof side>;
  /** 両端を中継の 1 本で結ぶ。運んだ項目を数え、`lose` の後は相手に届かない */
  function connect(a: Side, b: Side) {
    const carried: RelayItem[] = [];
    const early: RelayItem[] = [];
    let isLost = false;
    let toB: ((item: RelayItem) => void) | null = null;
    const toA = a.stream.link((item) => {
      carried.push(item);
      if (isLost) return;
      if (toB === null) early.push(item);
      else toB(item);
    });
    toB = b.stream.link((item) => {
      carried.push(item);
      if (!isLost) toA(item);
    });
    early.forEach(toB);
    return { carried, toA, lose: () => (isLost = true), cut: () => [a, b].forEach(({ stream }) => stream.unlink()) };
  }
  const data = (items: readonly RelayItem[]) => items.filter(({ kind }) => kind === RELAY_KINDS.browser).map(({ channel }) => channel);

  it("届かなかった分と途切れている間の分だけを、次の 1 本で順に 1 回ずつ渡す", () => {
    const [a, b] = [side(), side()];
    const first = connect(a, b);
    a.send(1, 2);
    first.lose();
    a.send(3);
    b.send(11);
    first.cut();
    a.send(4);
    const second = connect(a, b);
    a.send(5);
    expect(b.got).toEqual([1, 2, 3, 4, 5]);
    expect(a.got).toEqual([11]);
    // 届いていた分は、送り直しもしない
    expect(data(second.carried).sort((x, y) => x - y)).toEqual([3, 4, 5, 11]);
  });

  it("前の 1 本に遅れて届いた項目は捨てる", () => {
    const [a, b] = [side(), side()];
    const first = connect(a, b);
    first.cut();
    connect(a, b);
    first.toA(browserItem(9, { op: "tabs" }));
    expect(a.got).toEqual([]);
  });

  it("続けて多く送っても、つなぎ直したときに送り直すのは、受け取りの知らせの後の分だけ", () => {
    const [a, b] = [side(), side()];
    const first = connect(a, b);
    a.send(...Array.from({ length: 100 }, (_, n) => n + 1));
    expect(b.got).toHaveLength(100);
    first.cut();
    expect(data(connect(a, b).carried)).toEqual([]);
    expect(b.got).toHaveLength(100);
  });

  it("別の流れの相手なら、続きを送らずに知らせる", () => {
    const [a, b] = [side(), side()];
    connect(a, b).cut();
    a.send(1);
    const other = side();
    const { carried } = connect(a, other);
    expect(a.peers).toEqual(["linked", "replaced"]);
    expect(data(carried)).toEqual([]);
    expect(other.got).toEqual([]);
  });

  it("名乗らない前の版の相手とは、途切れをまたげないものとして、そのまま運ぶ", () => {
    const { got, stream, send } = side();
    const out: RelayItem[] = [];
    const receive = stream.link((item) => out.push(item));
    receive(browserItem(1, { op: "tabs" }));
    send(1);
    expect([got, data(out), stream.peer()]).toEqual([[1], [1], null]);
  });
});

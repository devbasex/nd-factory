// @vitest-environment node
import { createRelayEndpoint, decodeHttp, EDITOR_PROTOCOL, encodeHttp, RELAY_KINDS, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";
import { describe, expect, it, vi } from "vitest";
import { createEditorLink } from "../src/editor-page/link.ts";
import { startLoader } from "../src/editor-page/loader-page.ts";
import { acceptOpen, acceptTicket, EDITOR_MESSAGES, requestChannel, socketPath, workbenchTarget, type RelayedRequest, type RelayedResponse } from "../src/editor-page/protocol.ts";
import { createRelayWebSocket, type FrameLink } from "../src/editor-page/relay-websocket.ts";
import { browserResponse, relayHead, staticCacheName } from "../src/editor-page/sw-rules.ts";

// エディターのページ（docs/nd-factory/detail/session-editor.md の「エディターのページ」）。読み込むページ・VS Code の画面の WebSocket の置き換え・
// Service Worker の決まりを、ブラウザーの部品を差し替えて確かめる

const APP = "https://app.example.com";
const ORIGIN = "https://editor.example.com";
const RELAY = "wss://relay.example.com/acme-test-ws";
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const LINK = "A".repeat(43);
/** VS Code の画面の頭に差し込む、WebSocket の置き換え */
const FRAME_SCRIPT = '<script src="/frame.js"></script>';
const bytes = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);
const text = (data: Uint8Array): string => new TextDecoder().decode(data);
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("チケットの受け取り", () => {
  const parent = { name: "parent" };
  const ticketMessage = { type: EDITOR_MESSAGES.ticket, ticket: TICKET };

  it("画面のオリジンから、親の窓が送ったチケットだけを受ける", () => {
    expect(acceptTicket({ origin: APP, source: parent, data: ticketMessage }, { appOrigin: APP, parent })).toBe(TICKET);
  });

  it("ほかのオリジン・親でない窓・違う種類・形の合わないチケットは捨てる", () => {
    expect(acceptTicket({ origin: "https://evil.example.com", source: parent, data: ticketMessage }, { appOrigin: APP, parent })).toBeNull();
    expect(acceptTicket({ origin: APP, source: { name: "child" }, data: ticketMessage }, { appOrigin: APP, parent })).toBeNull();
    expect(acceptTicket({ origin: APP, source: null, data: ticketMessage }, { appOrigin: APP, parent: null })).toBeNull();
    expect(acceptTicket({ origin: APP, source: parent, data: { type: "other", ticket: TICKET } }, { appOrigin: APP, parent })).toBeNull();
    expect(acceptTicket({ origin: APP, source: parent, data: { type: EDITOR_MESSAGES.ticket, ticket: "short" } }, { appOrigin: APP, parent })).toBeNull();
  });
});

describe("開くファイルと行の受け取り", () => {
  const parent = { name: "parent" };
  const openMessage = { type: EDITOR_MESSAGES.open, path: "src/a.ts", line: 12, issue: 682 };

  it("画面のオリジンから、親の窓が送った開く求めだけを受ける。Issue の番号は省ける", () => {
    expect(acceptOpen({ origin: APP, source: parent, data: openMessage }, { appOrigin: APP, parent })).toEqual({ path: "src/a.ts", line: 12, issue: 682 });
    expect(acceptOpen({ origin: APP, source: parent, data: { type: EDITOR_MESSAGES.open, path: "a.ts", line: 1 } }, { appOrigin: APP, parent })).toEqual({ path: "a.ts", line: 1, issue: null });
  });

  it("ほかのオリジン・親でない窓・チケット・作業場所の外の path は捨てる", () => {
    expect(acceptOpen({ origin: "https://evil.example.com", source: parent, data: openMessage }, { appOrigin: APP, parent })).toBeNull();
    expect(acceptOpen({ origin: APP, source: { name: "child" }, data: openMessage }, { appOrigin: APP, parent })).toBeNull();
    expect(acceptOpen({ origin: APP, source: parent, data: { type: EDITOR_MESSAGES.ticket, ticket: TICKET } }, { appOrigin: APP, parent })).toBeNull();
    expect(acceptOpen({ origin: APP, source: parent, data: { ...openMessage, path: "../secret" } }, { appOrigin: APP, parent })).toBeNull();
  });
});

describe("VS Code の画面の path", () => {
  it("/w/<リンク>/ の下の path を、code-server の path と query にする", () => {
    expect(workbenchTarget(`/w/${LINK}/stable-x/static/a.js`, "?v=1")).toEqual({ linkId: LINK, path: "/stable-x/static/a.js?v=1" });
    expect(workbenchTarget(`/w/${LINK}`, "")).toEqual({ linkId: LINK, path: "/" });
    expect(workbenchTarget("/loader.js", "")).toBeNull();
    expect(workbenchTarget("/w/short/x", "")).toBeNull();
  });

  it("WebSocket の URL はホストを見ずに path と query を使い、リンクの頭を外す。ほかのリンクと ws でない URL は開かない", () => {
    expect(socketPath("wss://localhost/?reconnectionToken=t&skipWebSocketFrames=false", LINK)).toBe("/?reconnectionToken=t&skipWebSocketFrames=false");
    expect(socketPath(`wss://editor.example.com/w/${LINK}/?type=ExtensionHost`, LINK)).toBe("/?type=ExtensionHost");
    expect(socketPath(`wss://editor.example.com/w/${"B".repeat(43)}/`, LINK)).toBeNull();
    expect(socketPath("https://editor.example.com/", LINK)).toBeNull();
  });
});

describe("中継の 1 本に束ねる", () => {
  it("WebSocket ごとに番号を振って開き、中身と閉じるを運ぶ。相手から閉じられたら知らせる", () => {
    const sent: RelayItem[] = [];
    const link = createEditorLink((item) => sent.push(item));
    const got: string[] = [];
    const closed = vi.fn();
    const socket = link.openSocket("/?reconnectionToken=t", { message: (data, binary) => got.push(`${binary ? "b" : "t"}:${text(data)}`), closed });
    socket.send(bytes("hello"), false);
    const channel = sent[0]!.channel;
    expect(sent.map((item) => [item.kind, text(item.data)])).toEqual([
      [RELAY_KINDS.open, "/?reconnectionToken=t"],
      [RELAY_KINDS.text, "hello"],
    ]);
    link.receive([
      { channel, kind: RELAY_KINDS.binary, data: bytes("bin") },
      { channel, kind: RELAY_KINDS.text, data: bytes("txt") },
      { channel, kind: RELAY_KINDS.close, data: new Uint8Array() },
    ]);
    expect(got).toEqual(["b:bin", "t:txt"]);
    expect(closed).toHaveBeenCalledTimes(1);
    // 閉じた後の通は送らない
    socket.send(bytes("late"), false);
    expect(sent).toHaveLength(2);
  });

  it("HTTP の要求を頭と本文の項目で送り、同じ番号の応答で返す", async () => {
    const sent: RelayItem[] = [];
    const link = createEditorLink((item) => sent.push(item));
    const reply = link.request({ method: "POST", path: "/vscode-remote-resource?path=/a", headers: { "content-type": "text/plain" } }, bytes("body"));
    const { head, body } = decodeHttp(sent[0]!.data);
    expect([sent[0]!.kind, head, text(body)]).toEqual([RELAY_KINDS.httpRequest, { method: "POST", path: "/vscode-remote-resource?path=/a", headers: { "content-type": "text/plain" } }, "body"]);
    link.receive([{ channel: sent[0]!.channel, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status: 200, headers: { "content-type": "text/plain" } }, bytes("ok")) }]);
    const got = await reply;
    expect([got.status, got.headers, text(got.body)]).toEqual([200, { "content-type": "text/plain" }, "ok"]);
  });

  it("中継が切れたら、開いている WebSocket を閉じ、待っている要求を 502 で返し、後の接続もすぐ閉じる", async () => {
    const link = createEditorLink(() => undefined);
    const closed = vi.fn();
    link.openSocket("/", { message: () => undefined, closed });
    const reply = link.request({ method: "GET", path: "/", headers: {} }, new Uint8Array());
    link.drop();
    expect(closed).toHaveBeenCalledTimes(1);
    expect((await reply).status).toBe(502);
    const late = vi.fn();
    link.openSocket("/", { message: () => undefined, closed: late });
    await settle();
    expect(late).toHaveBeenCalledTimes(1);
    expect((await link.request({ method: "GET", path: "/", headers: {} }, new Uint8Array())).status).toBe(502);
  });
});

describe("VS Code の画面の WebSocket の置き換え", () => {
  const fakeLink = () => {
    const sent: { data: string; binary: boolean }[] = [];
    let sink: Parameters<FrameLink["openSocket"]>[1] | null = null;
    let closed = 0;
    const link: FrameLink = {
      openSocket(_url, given) {
        sink = given;
        return { send: (data, binary) => sent.push({ data: text(data), binary }), close: () => (closed += 1) };
      },
    };
    return { link, sent, sink: () => sink!, closed: () => closed };
  };

  it("開くと open を出し、文字とバイナリーを送り分け、届いた通を binaryType に合わせて渡す", async () => {
    const fake = fakeLink();
    const RelayWebSocket = createRelayWebSocket(() => fake.link);
    const socket = new RelayWebSocket("wss://localhost/?reconnectionToken=t");
    socket.binaryType = "arraybuffer";
    const events: string[] = [];
    socket.onopen = () => events.push("open");
    socket.addEventListener("message", (event) => events.push(typeof event.data === "string" ? `t:${event.data}` : `b:${text(new Uint8Array(event.data as ArrayBuffer))}`));
    expect(() => socket.send("early")).toThrow();
    await settle();
    expect(socket.readyState).toBe(WebSocket.OPEN);
    socket.send("hi");
    socket.send(bytes("raw").buffer);
    socket.send(bytes("view"));
    await settle();
    fake.sink().message(bytes("from-server"), false);
    fake.sink().message(bytes("bin"), true);
    expect(fake.sent).toEqual([
      { data: "hi", binary: false },
      { data: "raw", binary: true },
      { data: "view", binary: true },
    ]);
    expect(events).toEqual(["open", "t:from-server", "b:bin"]);
  });

  it("相手から閉じられると close（1006）を出し、自分で閉じると中継へ閉じるを送る", async () => {
    const fake = fakeLink();
    const RelayWebSocket = createRelayWebSocket(() => fake.link);
    const remote = new RelayWebSocket("wss://localhost/");
    const codes: number[] = [];
    remote.addEventListener("close", (event) => codes.push((event as CloseEvent).code));
    await settle();
    fake.sink().closed();
    await settle();
    expect([remote.readyState, codes]).toEqual([WebSocket.CLOSED, [1006]]);

    const own = new RelayWebSocket("wss://localhost/");
    await settle();
    own.close();
    await settle();
    expect([own.readyState, fake.closed()]).toEqual([WebSocket.CLOSED, 1]);
  });

  it("読み込むページの中継が無ければ、error と close を出す", async () => {
    const RelayWebSocket = createRelayWebSocket(() => null);
    const socket = new RelayWebSocket("wss://localhost/");
    const events: string[] = [];
    socket.onerror = () => events.push("error");
    socket.onclose = () => events.push("close");
    await settle();
    expect(events).toEqual(["error", "close"]);
  });
});

describe("Service Worker の決まり", () => {
  const target = { linkId: LINK, path: "/?folder=/work/demo" };

  it("Cookie・Origin・Referer は中継へ渡さない", () => {
    const head = relayHead("GET", "/a", [
      ["Accept", "text/html"],
      ["Cookie", "a=b"],
      ["Origin", ORIGIN],
      ["Referer", `${ORIGIN}/`],
    ]);
    expect(head).toEqual({ method: "GET", path: "/a", headers: { accept: "text/html" } });
  });

  it("code-server の版ごとの静的なファイルだけを、版ごとの器に保存する", () => {
    const commit = "1728082c60d40a36e4ded3a6f8e36432f4af3453";
    expect(staticCacheName("GET", `/stable-${commit}/static/out/vs/code/browser/workbench/workbench.js`)).toBe(`nd-editor-static-${commit}`);
    expect(staticCacheName("POST", `/stable-${commit}/static/a.js`)).toBeNull();
    expect(staticCacheName("GET", "/vscode-remote-resource?path=/work/demo/a.png")).toBeNull();
  });

  it("HTML には VS Code より先に WebSocket の置き換えを差し込み、エディターの CSP を重ね、Cookie を返さない", () => {
    const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><script src="./a.js"></script></head></html>';
    const parts = browserResponse({ status: 200, headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "a=b", "content-security-policy": "script-src 'self'" }, body: bytes(html) }, target, ORIGIN, APP);
    const body = String(parts.body);
    expect(body.indexOf(FRAME_SCRIPT)).toBeGreaterThan(body.indexOf("<head>"));
    expect(body.indexOf(FRAME_SCRIPT)).toBeLessThan(body.indexOf("./a.js"));
    expect(parts.headers.get("set-cookie")).toBeNull();
    const csp = parts.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain(`frame-ancestors 'self' ${APP}`);
    expect(csp).toContain("connect-src 'self' blob: data: https://open-vsx.org");
  });

  it("code-server の移し先をこのリンクの下へ直し、ほかのホストへの移しは返さない", () => {
    const moved = browserResponse({ status: 302, headers: { location: "./?folder=/work/demo" }, body: new Uint8Array() }, { linkId: LINK, path: "/" }, ORIGIN, APP);
    expect([moved.status, moved.headers.get("location"), moved.body]).toEqual([302, `${ORIGIN}/w/${LINK}/?folder=/work/demo`, new Uint8Array()]);
    const away = browserResponse({ status: 302, headers: { location: "https://evil.example.com/" }, body: new Uint8Array() }, target, ORIGIN, APP);
    expect(away.headers.get("location")).toBeNull();
  });

  it("中身を持たない状態は中身なしで返し、運べなかった状態は 502 にする", () => {
    expect(browserResponse({ status: 304, headers: {}, body: new Uint8Array() }, target, ORIGIN, APP).body).toBeNull();
    expect(browserResponse({ status: 0, headers: {}, body: new Uint8Array() }, target, ORIGIN, APP).status).toBe(502);
  });
});

// ---- 読み込むページ: 中継と nd ランタイムの端を本物の運び方で結ぶ ----

/** 中継の WebSocket の代わり。送った文は相手の端へ渡す（中継の Lambda と同じく、中身は開かない） */
class FakeRelaySocket extends EventTarget {
  readyState: number = WebSocket.CONNECTING;
  readonly sent: string[] = [];
  peer: ((text: string) => void) | null = null;
  readonly url: string;
  readonly protocols: string[];
  constructor(url: string, protocols: string[]) {
    super();
    this.url = url;
    this.protocols = protocols;
  }
  send(data: string): void {
    this.sent.push(data);
    this.peer?.(data);
  }
  close(): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
  open(): void {
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  deliver(data: string): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

function fakeChannel() {
  const posted: RelayedResponse[] = [];
  const channel = { onmessage: null as ((event: MessageEvent) => void) | null, postMessage: (message: RelayedResponse) => posted.push(message) };
  return { channel, posted, request: (message: RelayedRequest) => channel.onmessage?.(new MessageEvent("message", { data: message })) };
}

async function harness() {
  const listeners: ((event: MessageEvent) => void)[] = [];
  const toParent: { message: unknown; origin: string }[] = [];
  const parent = { postMessage: (message: unknown, origin: string) => toParent.push({ message, origin }) };
  const sockets: FakeRelaySocket[] = [];
  const frames: string[] = [];
  const requests = fakeChannel();
  const channels: string[] = [];
  const loader = startLoader({
    config: { app_origin: APP, relay_url: RELAY },
    linkId: LINK,
    window: { parent: parent as unknown as Window, addEventListener: ((type: string, listener: (event: MessageEvent) => void) => type === "message" && listeners.push(listener)) as Window["addEventListener"] },
    connect: (url, protocols) => {
      const socket = new FakeRelaySocket(url, protocols);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    channel: (name) => {
      channels.push(name);
      return requests.channel as unknown as BroadcastChannel;
    },
    openFrame: (src) => frames.push(src),
  });
  const post = (data: unknown, origin = APP, source: unknown = parent) => {
    for (const listener of listeners) listener({ data, origin, source } as MessageEvent);
  };

  /** nd ランタイムの端。届いた項目を返す応答は handle が決める */
  const runtime = async (socket: FakeRelaySocket, handle: (item: RelayItem, endpoint: RelayEndpoint) => void) => {
    const endpoint = await createRelayEndpoint("runtime", { send: (data) => setTimeout(() => socket.deliver(data), 0) }, (items) => items.forEach((item) => handle(item, endpoint)), { bundleMs: 0 });
    socket.peer = (data) => void endpoint.receive(data);
    return endpoint;
  };
  return { loader, toParent, sockets, frames, requests, channels, post, runtime };
}

describe("読み込むページ", () => {
  it("画面へ受けられると知らせ、画面のオリジンのチケットだけで、URL に入れずに Sec-WebSocket-Protocol に載せて中継へつなぐ", async () => {
    const h = await harness();
    expect(h.toParent).toEqual([{ message: { type: EDITOR_MESSAGES.ready }, origin: APP }]);
    h.post({ type: EDITOR_MESSAGES.ticket, ticket: TICKET }, "https://evil.example.com");
    await settle();
    expect(h.sockets).toHaveLength(0);
    h.post({ type: EDITOR_MESSAGES.ticket, ticket: TICKET });
    await settle();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]!.url).toBe(RELAY);
    expect(h.sockets[0]!.url).not.toContain(TICKET);
    expect(h.sockets[0]!.protocols).toEqual([EDITOR_PROTOCOL, `nd-ticket.${TICKET}`]);
    expect(h.channels).toEqual([requestChannel(LINK)]);
  });

  it("中継が開くと VS Code の画面の枠を開き、HTTP と WebSocket を nd ランタイムまで運ぶ。中継に流れるのは暗号文だけ", async () => {
    const h = await harness();
    h.post({ type: EDITOR_MESSAGES.ticket, ticket: TICKET });
    await settle();
    const socket = h.sockets[0]!;
    const seen: string[] = [];
    await h.runtime(socket, (item, endpoint) => {
      if (item.kind === RELAY_KINDS.httpRequest) {
        const { head } = decodeHttp(item.data);
        seen.push(`http ${String(head["method"])} ${String(head["path"])}`);
        endpoint.send({ channel: item.channel, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status: 200, headers: { "content-type": "text/plain" } }, bytes("workbench")) });
      } else if (item.kind === RELAY_KINDS.open) seen.push(`open ${text(item.data)}`);
      else if (item.kind === RELAY_KINDS.text) {
        seen.push(`text ${text(item.data)}`);
        endpoint.send({ channel: item.channel, kind: RELAY_KINDS.text, data: bytes("pong") });
      }
    });
    socket.open();
    await settle();
    expect(h.frames).toEqual([`/w/${LINK}/`]);

    h.requests.request({ type: "request", id: "r1", head: { method: "GET", path: "/?folder=/work/demo", headers: {} }, body: new ArrayBuffer(0) });
    const got: string[] = [];
    const link = h.loader.openSocket(`wss://localhost/w/${LINK}/?reconnectionToken=t`, { message: (data) => got.push(text(data)), closed: () => undefined });
    link?.send(bytes("ping"), false);
    await vi.waitFor(() => expect(h.requests.posted).toHaveLength(1));
    await vi.waitFor(() => expect(got).toEqual(["pong"]));
    expect(seen).toEqual(["http GET /?folder=/work/demo", "open /?reconnectionToken=t", "text ping"]);
    const response = h.requests.posted[0]!;
    expect([response.id, response.status, text(new Uint8Array(response.body))]).toEqual(["r1", 200, "workbench"]);
    for (const frame of socket.sent) expect(frame).not.toMatch(/workbench|ping|folder/);
  });

  it("5 MB のファイルの応答も分けて運ばれ、元のとおりに戻る", async () => {
    const h = await harness();
    h.post({ type: EDITOR_MESSAGES.ticket, ticket: TICKET });
    await settle();
    const file = globalThis.crypto.getRandomValues(new Uint8Array(65_536));
    const big = new Uint8Array(5 * 1024 * 1024);
    for (let at = 0; at < big.length; at += file.length) big.set(file.subarray(0, Math.min(file.length, big.length - at)), at);
    const frames: number[] = [];
    await h.runtime(h.sockets[0]!, (item, endpoint) => {
      if (item.kind === RELAY_KINDS.httpRequest) endpoint.send({ channel: item.channel, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status: 200, headers: {} }, big) });
    });
    const originalSend = h.sockets[0]!.deliver.bind(h.sockets[0]!);
    h.sockets[0]!.deliver = (data) => {
      frames.push(data.length);
      originalSend(data);
    };
    h.sockets[0]!.open();
    await settle();
    h.requests.request({ type: "request", id: "big", head: { method: "GET", path: "/vscode-remote-resource?path=/work/demo/big.bin", headers: {} }, body: new ArrayBuffer(0) });
    await vi.waitFor(() => expect(h.requests.posted).toHaveLength(1), { timeout: 10_000 });
    expect(new Uint8Array(h.requests.posted[0]!.body)).toEqual(big);
    expect(Math.max(...frames)).toBeLessThanOrEqual(32 * 1024);
  });

  it("中継が切れると画面へ知らせ、新しいチケットでつなぎ直す。枠は開き直さない", async () => {
    const h = await harness();
    h.post({ type: EDITOR_MESSAGES.ticket, ticket: TICKET });
    await settle();
    h.sockets[0]!.open();
    await settle();
    const closed = vi.fn();
    h.loader.openSocket("wss://localhost/", { message: () => undefined, closed });
    h.sockets[0]!.close();
    await settle();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(h.toParent.map((m) => m.message)).toEqual([{ type: EDITOR_MESSAGES.ready }, { type: EDITOR_MESSAGES.linked }, { type: EDITOR_MESSAGES.closed }]);
    // 中継の無い間の要求は 502 で返す
    h.requests.request({ type: "request", id: "r2", head: { method: "GET", path: "/", headers: {} }, body: new ArrayBuffer(0) });
    await vi.waitFor(() => expect(h.requests.posted.map((r) => [r.id, r.status])).toEqual([["r2", 502]]));
    const next = "NEXT-ticket-NEXT-ticket-NEXT-ticket-NEXT-ti";
    h.post({ type: EDITOR_MESSAGES.ticket, ticket: next });
    await settle();
    h.sockets[1]!.open();
    await settle();
    expect(h.sockets[1]!.protocols).toEqual([EDITOR_PROTOCOL, `nd-ticket.${next}`]);
    expect(h.frames).toHaveLength(1);
  });

  it("つながる前に受けた開く求めは、つながってから nd ランタイムへ渡し、開いた作業場所を画面へ知らせる。開くファイルは暗号文でだけ流れる", async () => {
    const h = await harness();
    h.post({ type: EDITOR_MESSAGES.ticket, ticket: TICKET });
    h.post({ type: EDITOR_MESSAGES.open, path: "src/old.ts", line: 1, issue: null });
    h.post({ type: EDITOR_MESSAGES.open, path: "src/invoice/list.ts", line: 42, issue: 682 });
    await settle();
    const socket = h.sockets[0]!;
    const asked: unknown[] = [];
    await h.runtime(socket, (item, endpoint) => {
      if (item.kind !== RELAY_KINDS.openFile) return;
      asked.push(JSON.parse(text(item.data)));
      endpoint.send({ channel: item.channel, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status: 200, headers: {} }, bytes(JSON.stringify({ place: "worktree" }))) });
    });
    expect(asked).toEqual([]);
    socket.open();
    await vi.waitFor(() => expect(h.toParent.map((m) => m.message)).toContainEqual({ type: EDITOR_MESSAGES.opened, place: "worktree" }));
    // 最後の 1 つだけを渡す
    expect(asked).toEqual([{ path: "src/invoice/list.ts", line: 42, issue: 682 }]);
    expect(h.toParent.map((m) => (m.message as { type: string }).type)).toEqual([EDITOR_MESSAGES.ready, EDITOR_MESSAGES.linked, EDITOR_MESSAGES.opened]);
    for (const frame of socket.sent) expect(frame).not.toMatch(/invoice|list\.ts/);
  });

  it("nd ランタイムが開けなかったときは、開いた作業場所を null で知らせる", async () => {
    const h = await harness();
    h.post({ type: EDITOR_MESSAGES.ticket, ticket: TICKET });
    await settle();
    await h.runtime(h.sockets[0]!, (item, endpoint) => {
      if (item.kind === RELAY_KINDS.openFile) endpoint.send({ channel: item.channel, kind: RELAY_KINDS.httpResponse, data: encodeHttp({ status: 502, headers: {} }, new Uint8Array()) });
    });
    h.sockets[0]!.open();
    await settle();
    h.post({ type: EDITOR_MESSAGES.open, path: "a.ts", line: 3 });
    await vi.waitFor(() => expect(h.toParent.map((m) => m.message)).toContainEqual({ type: EDITOR_MESSAGES.opened, place: null }));
  });
});

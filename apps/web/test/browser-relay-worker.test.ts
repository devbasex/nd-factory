import type { BrowserRequest } from "@nd-factory/contracts/browser-extension";
import { type BrowserStream, browserItem, createBrowserStream } from "@nd-factory/core/browser-relay";
import { createRelayEndpoint, RELAY_LIMITS, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";
import { afterEach, expect, it, vi } from "vitest";
import type { RelayWorkerInput } from "../src/screens/local/browser-relay.worker.ts";

// 中継の端の Worker（docs/nd-factory/detail/nd-browser.md の「中継の無通信の上限」）。ページは Worker から頼みが届いたときだけ期限を延ばすので、
// nd ランタイムが定期に流す中身の無い通を、頼みとしてページへ渡さないことと、中継が途切れても続きから運ぶことを見る

/** 中継の代わり。Worker が送った通を peer へ渡す */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static last: FakeSocket | null = null;
  readyState = FakeSocket.OPEN;
  readonly sent: string[] = [];
  peer: RelayEndpoint | null = null;
  constructor() {
    super();
    FakeSocket.last = this;
  }
  send(text: string) {
    this.sent.push(text);
    void this.peer?.receive(text);
  }
  /** 回線が途絶えた WebSocket と同じく、close を呼んでも、閉じた知らせは来ない */
  close() {}
  /** 中継が切れた */
  drop() {
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}

/** Worker を読み込み直す。toWorker はページからの通、posted はページへの通 */
async function loadWorker() {
  const posted: unknown[] = [];
  vi.resetModules();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("postMessage", (message: unknown) => posted.push(message));
  vi.stubGlobal("onmessage", null);
  await import("../src/screens/local/browser-relay.worker.ts");
  const { onmessage } = globalThis as unknown as { onmessage: (event: { data: RelayWorkerInput }) => void };
  return { posted, toWorker: (data: RelayWorkerInput) => onmessage({ data }) };
}
/** 中継の 1 本をつなぎ、相手（nd ランタイム）の端を作る */
async function link(toWorker: (data: RelayWorkerInput) => void, stream: BrowserStream): Promise<RelayEndpoint> {
  toWorker({ type: "relay", relayUrl: "wss://relay.example.com/acme-test-ws", ticket: "EXAMPLE-ticket" });
  const socket = FakeSocket.last!;
  let receive: ((item: RelayItem) => void) | null = null;
  const runtime = await createRelayEndpoint("runtime", { send: (data) => void socket.dispatchEvent(new MessageEvent("message", { data })) }, (items) => items.forEach((item) => receive!(item)));
  receive = stream.link((item) => runtime.send(item));
  socket.peer = runtime;
  runtime.start();
  return runtime;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("定期の通には受け取りだけを返し、ページへは操作の頼みだけを渡す", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { posted, toWorker } = await loadWorker();
  toWorker({ type: "relay", relayUrl: "wss://relay.example.com/acme-test-ws", ticket: "EXAMPLE-ticket" });
  const socket = FakeSocket.last!;
  const runtime = await createRelayEndpoint("runtime", { send: (data) => void socket.dispatchEvent(new MessageEvent("message", { data })) }, () => undefined, { keepAliveMs: RELAY_LIMITS.keepAliveMs });
  socket.peer = runtime;
  runtime.start();
  await vi.waitFor(() => expect(socket.sent.some((frame) => frame.startsWith("H"))).toBe(true));
  // Worker の返しで鍵を交わし終えるまで待つ
  await runtime.receive("");

  // 途切れたとみなされないよう、相手の返しが届く間を空けて進める
  for (let at = 0; at < RELAY_LIMITS.keepAliveMs; at += 15_000) {
    vi.advanceTimersByTime(15_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // 受け取りの番号は、Worker が中継を確かめる通に載ることも、単独で返ることもある
  await vi.waitFor(() => expect(socket.sent).toContainEqual(expect.stringMatching(/^(a1|d\d+\.1\.1:.*)$/)));
  expect(posted).toEqual([]);

  const request: BrowserRequest = { op: "tabs" };
  runtime.send(browserItem(1, request));
  await vi.waitFor(() => expect(posted).toEqual([{ type: "request", channel: 1, request }]));
  runtime.close();
});

const open: BrowserRequest = { op: "open", url: "https://staging.example.com" };

it("中継が途切れたら知らせ、新しいチケットの 1 本で、途切れている間の頼みと答えを 1 回ずつ運ぶ", async () => {
  const { posted, toWorker } = await loadWorker();
  const answers: number[] = [];
  const stream = createBrowserStream((item) => answers.push(item.channel));
  const first = await link(toWorker, stream);
  stream.send(browserItem(1, open));
  await vi.waitFor(() => expect(posted).toEqual([{ type: "linked" }, { type: "request", channel: 1, request: open }]));

  FakeSocket.last!.drop();
  first.close();
  stream.unlink();
  await vi.waitFor(() => expect(posted.at(-1)).toEqual({ type: "closed" }));
  toWorker({ type: "send", channel: 1, body: { ok: true } });
  stream.send(browserItem(2, open));
  const second = await link(toWorker, stream);
  await vi.waitFor(() => expect(posted.slice(3)).toEqual([{ type: "linked" }, { type: "request", channel: 2, request: open }]));
  await vi.waitFor(() => expect(answers).toEqual([1]));
  second.close();
});

it("閉じた知らせの無いまま、相手から何も届かなくなったら、途切れたと知らせる", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const { posted, toWorker } = await loadWorker();
  const runtime = await link(toWorker, createBrowserStream(() => undefined));
  await vi.waitFor(() => expect(posted).toEqual([{ type: "linked" }]));
  runtime.close();
  FakeSocket.last!.peer = null;
  vi.advanceTimersByTime(60_000);
  await vi.waitFor(() => expect(posted.at(-1)).toEqual({ type: "closed" }));
});

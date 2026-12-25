import type { BrowserRequest } from "@nd-factory/contracts/browser-extension";
import { browserItem } from "@nd-factory/core/browser-relay";
import { createRelayEndpoint, RELAY_LIMITS, type RelayEndpoint } from "@nd-factory/core/editor-relay";
import { afterEach, expect, it, vi } from "vitest";
import type { RelayWorkerInput } from "../src/screens/local/browser-relay.worker.ts";

// 中継の端の Worker（docs/nd-factory/detail/nd-browser.md の「中継の無通信の上限」）。ページは Worker から頼みが届いたときだけ期限を延ばすので、
// nd ランタイムが定期に流す中身の無い通を、頼みとしてページへ渡さないことを見る

/** 中継の代わり。Worker が送った通を peer へ渡す */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static last: FakeSocket | null = null;
  readonly readyState = FakeSocket.OPEN;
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
  close() {}
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("定期の通には受け取りだけを返し、ページへは操作の頼みだけを渡す", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const posted: unknown[] = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("postMessage", (message: unknown) => posted.push(message));
  vi.stubGlobal("onmessage", null);
  await import("../src/screens/local/browser-relay.worker.ts");
  const toWorker = (globalThis as unknown as { onmessage: (event: { data: RelayWorkerInput }) => void }).onmessage;
  toWorker({ data: { type: "relay", relayUrl: "wss://relay.example.com/acme-test-ws", ticket: "EXAMPLE-ticket" } });
  const socket = FakeSocket.last!;
  const runtime = await createRelayEndpoint("runtime", { send: (data) => void socket.dispatchEvent(new MessageEvent("message", { data })) }, () => undefined, { keepAliveMs: RELAY_LIMITS.keepAliveMs });
  socket.peer = runtime;
  runtime.start();
  await vi.waitFor(() => expect(socket.sent.some((frame) => frame.startsWith("H"))).toBe(true));
  // Worker の返しで鍵を交わし終えるまで待つ
  await runtime.receive("");

  vi.advanceTimersByTime(RELAY_LIMITS.keepAliveMs);
  await vi.waitFor(() => expect(socket.sent).toContain("a1"));
  expect(posted).toEqual([]);

  const request: BrowserRequest = { op: "tabs" };
  runtime.send(browserItem(1, request));
  await vi.waitFor(() => expect(posted).toEqual([{ type: "request", channel: 1, request }]));
  runtime.close();
});

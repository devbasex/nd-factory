import type { IncomingMessage } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { type BrowserEvent, type BrowserReply, type BrowserRequest, type RelayedBrowserRequest, relayedBrowserRequest } from "@nd-factory/contracts/browser-extension";
import type { BrowserConnectionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { BROWSER_EVENT_CHANNEL, type BrowserStream, browserBody, browserItem, createBrowserStream } from "@nd-factory/core/browser-relay";
import { createRelayEndpoint, type RelayEndpoint, type RelayItem } from "@nd-factory/core/editor-relay";
import { vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { type BrowserLinks, createBrowserLinks } from "../../src/browser-links.ts";
import { browserPortCommand, type BrowserState, readBrowserState } from "../../src/browser-port.ts";
import { createLinkWorld, type LinkSide } from "./session-links.ts";

// 手元の Chrome への接続を、偽の中継と偽の相手（フロントと拡張機能の代わり）で通す道具。本物は、nd ランタイムのつなぎ（browser-links.ts）と、
// docker exec の代わりにこの場で動かすコンテナの中の口（browser-port.ts）である

export const TICKET = "T".repeat(43);
export const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000051";
export const connectionId = (n: number): string => `bcn_01890a5d-ac96-774b-bcce-${String(n).padStart(12, "0")}`;

/** 拡張機能の代わり。頼みに答え、知らせを送る */
export type Peer = (request: BrowserRequest, emit: (event: BrowserEvent) => void) => BrowserReply | Promise<BrowserReply>;

export type BrowserWorld = {
  readonly links: BrowserLinks;
  readonly statePath: string;
  /** ログの行と、中継を通った通と、docker exec の引数 */
  readonly logs: string[];
  readonly frames: string[];
  readonly execs: (readonly string[])[];
  /** 相手が受けた頼み */
  readonly requests: RelayedBrowserRequest[];
  /** 中継が受けた nd ランタイムの接続 */
  readonly upgrades: IncomingMessage[];
  /** 本人が「つなぐ」を押した後と同じに、接続の指示を渡し、つながるのを待つ */
  connect(id: string): Promise<BrowserState>;
  /** フロントが新しいチケットでつなぎ直した後と同じに、同じ接続の指示をもう一度渡す。つながるのは待たない */
  reconnect(id: string): void;
  /** 本人が「切断」を押したときと同じに、終わらせたことを知らせる */
  finish(): void;
  /** ページを読み直した後と同じに、前の続きを知らない相手に替える */
  reload(): void;
  state(): Promise<BrowserState | null>;
  /** 中継の側から切る */
  cut(): void;
  close(): Promise<void>;
};

/** `resumable` は、途切れをまたげるフロント。偽なら、名乗りを知らない前の版 */
export async function createBrowserWorld(peer: Peer, { resumable = false, side = "コンテナの部分" as LinkSide } = {}): Promise<BrowserWorld> {
  const root = await mkdtemp(join(tmpdir(), "nd-browser-"));
  const statePath = join(root, "run", "nd-browser.json");
  const logs: string[] = [];
  const frames: string[] = [];
  const execs: (readonly string[])[] = [];
  const requests: RelayedBrowserRequest[] = [];
  const upgrades: IncomingMessage[] = [];
  /** ページが 1 つだけ持つ、途切れをまたぐ流れ */
  const newPage = (): BrowserStream => {
    const page = createBrowserStream((item) => {
      const request = browserBody(item, relayedBrowserRequest);
      if (request === null) return;
      requests.push(request);
      if (request.op === "finish") return page.finish();
      const emit = (event: BrowserEvent): void => page.send(browserItem(BROWSER_EVENT_CHANNEL, event));
      void Promise.resolve(peer(request, emit)).then((reply) => page.send(browserItem(item.channel, reply)));
    });
    return page;
  };
  let page = newPage();
  const relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  const cut = (): void => {
    for (const client of relay.clients) client.terminate();
  };
  await new Promise<void>((resolve) => relay.on("listening", resolve));
  relay.on("connection", (runtime, upgrade) => {
    upgrades.push(upgrade);
    const early: string[] = [];
    let endpoint: RelayEndpoint | null = null;
    runtime.on("message", (data: Buffer) => {
      frames.push(data.toString("utf8"));
      if (endpoint === null) early.push(data.toString("utf8"));
      else void endpoint.receive(data.toString("utf8"));
    });
    const send = (text: string): void => {
      if (runtime.readyState === WebSocket.OPEN) runtime.send(text);
    };
    let receive: ((item: RelayItem) => void) | null = null;
    void createRelayEndpoint("browser", { send }, (items) => {
      if (receive !== null) return items.forEach(receive);
      for (const item of items) {
        const request = browserBody(item, relayedBrowserRequest);
        if (request === null) continue;
        requests.push(request);
        // 本物のフロントは、使い終わった知らせで自分から切る
        if (request.op === "finish") return runtime.close();
        const emit = (event: BrowserEvent): void => endpoint?.send(browserItem(BROWSER_EVENT_CHANNEL, event));
        void Promise.resolve(peer(request, emit)).then((reply) => endpoint?.send(browserItem(item.channel, reply)));
      }
    }).then((created) => {
      endpoint = created;
      if (resumable) {
        const linked = page;
        receive = linked.link((item) => created.send(item));
        runtime.on("close", () => linked.unlink());
      }
      created.start();
      for (const text of early) void created.receive(text);
      runtime.on("close", () => created.close());
    });
  });
  const world = await createLinkWorld(side, [SESSION], {
    exec: async (args) => {
      execs.push(args);
      const [input, output] = [new PassThrough(), new PassThrough()];
      void browserPortCommand(args.at(-1) as string, input, output, statePath).then(() => output.end());
      return { stream: Duplex.from({ readable: output, writable: input }), kill: () => void input.end() };
    },
  });
  const links = createBrowserLinks({
    links: world.links,
    log: (kind, fields) => void logs.push(JSON.stringify({ kind, ...fields })),
    now: Date.now,
  });
  const relayUrl = `ws://127.0.0.1:${(relay.address() as { port: number }).port}/acme-test-ws`;
  const state = async (): Promise<BrowserState | null> => await readBrowserState(statePath);
  const accept = (id: string): void => links.accept([{ session_id: SESSION, connection_id: id, relay_url: relayUrl, ticket: TICKET } as BrowserConnectionInstruction]);
  return {
    links,
    statePath,
    logs,
    frames,
    execs,
    requests,
    upgrades,
    connect: async (id) => {
      const before = await state();
      accept(id);
      return await vi.waitFor(
        async () => {
          const now = await state();
          if (now === null || now.url === before?.url) throw new Error("まだつながっていない");
          return now;
        },
        { timeout: 10_000, interval: 5 },
      );
    },
    reconnect: accept,
    finish: () => page.finish(),
    reload: () => {
      page = newPage();
    },
    state,
    cut,
    close: async () => {
      links.closeAll();
      await world.close();
      for (const client of relay.clients) client.terminate();
      await new Promise((resolve) => relay.close(resolve));
      await rm(root, { recursive: true, force: true });
    },
  };
}

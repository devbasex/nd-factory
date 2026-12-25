import { createInterface } from "node:readline";
import { browserEvent, browserReply } from "@nd-factory/contracts/browser-extension";
import type { BrowserConnectionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { BROWSER_EVENT_CHANNEL, BROWSER_IN_USE_MS, browserBody, browserItem, isBrowserOperation } from "@nd-factory/core/browser-relay";
import { RELAY_LIMITS, type RelayItem } from "@nd-factory/core/editor-relay";
import { lineOf, type PortInputLine, portRequestLine } from "./browser-port.ts";
import type { EditorExec, EditorLinkDeps } from "./editor.ts";
import { openRelayLink, type RelayLink } from "./relay-link.ts";
import { SCRIPT } from "./session-containers.ts";

// 手元の Chrome への接続（docs/nd-factory/local-browser.md）の、nd ランタイムの側。指示で受けた接続ごとに中継へ 1 本つなぎ、
// コンテナの中の口（browser-port.ts）を docker exec -i で 1 本打って、頼みと答えを運ぶ。操作してよいかは決めない（決めるのは拡張機能だけ）。
// 命令・URL・ページの中身・チケット・接続の ID はログに出さない

/** 口を起こす docker の引数 */
export const browserPortArgs = (container: string, connectionId: string): string[] => ["exec", "--interactive", container, ...SCRIPT, "browser-port", connectionId];

export type BrowserLinks = {
  /** 指示で受けた接続へつなぐ。同じセッションの前の接続は切る（指示は、本人がつなぐたびに 1 回だけ届く） */
  accept(connections: readonly BrowserConnectionInstruction[]): void;
  size(): number;
  /** 操作が続いている接続があるか。つないだまま使っていない接続は数えない */
  busy(): boolean;
  closeAll(): void;
};

export function createBrowserLinks(deps: Omit<EditorLinkDeps, "omitted"> & { readonly now: () => number }): BrowserLinks {
  /** セッションごとに 1 つ */
  const links = new Map<string, { close(): void; operatedAtMs: number | null }>();

  const start = async (connection: BrowserConnectionInstruction): Promise<void> => {
    let closed = false;
    let relay: RelayLink | null = null;
    let port: EditorExec | null = null;
    const link = {
      operatedAtMs: null as number | null,
      close: (): void => {
        if (closed) return;
        closed = true;
        if (links.get(connection.session_id) === link) links.delete(connection.session_id);
        relay?.close();
        port?.kill();
      },
    };
    links.get(connection.session_id)?.close();
    links.set(connection.session_id, link);

    const write = (line: PortInputLine): void => void port?.stream.write(`${JSON.stringify(line)}\n`);
    const onItems = (items: RelayItem[]): void => {
      for (const item of items) {
        if (item.channel === BROWSER_EVENT_CHANNEL) {
          const event = browserBody(item, browserEvent);
          if (event !== null) write({ event });
          continue;
        }
        const reply = browserBody(item, browserReply);
        if (reply !== null) write({ id: item.channel, reply });
      }
    };
    // 操作の無い間も、中継の無通信の上限で切れないようにする。フロントのページは裏に回るので、こちらから流す。API の期限は延ばさない
    const relayOptions = { keepAliveMs: RELAY_LIMITS.keepAliveMs, ...deps.relayOptions };
    relay = await openRelayLink(connection, { ...deps, relayOptions }, { name: "browser", onItems, onClosed: link.close });
    if (closed) return relay.close();
    port = await deps.exec(browserPortArgs(deps.container(connection.session_id), connection.connection_id)).catch(() => null);
    if (port === null) {
      deps.log("browser_port_failed", { reason: "spawn" });
      return link.close();
    }
    if (closed) return port.kill();
    const { stream } = port;
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    lines.on("line", (line) => {
      const value = lineOf(line, portRequestLine);
      if (value === null) return;
      if (isBrowserOperation(value.request)) link.operatedAtMs = deps.now();
      relay.send(browserItem(value.id, value.request));
    });
    // readline は標準入出力の誤りを出し直す。受けないと nd ランタイムごと止まる
    lines.on("error", () => undefined);
    // 口が終わった（`nd-browser close`・コンテナが止まった）ら、中継からも切る
    for (const end of ["close", "end", "error"]) stream.on(end, link.close);
  };

  return {
    accept: (connections) => {
      for (const connection of connections) start(connection).catch(() => deps.log("browser_relay_error", { reason: "start" }));
    },
    size: () => links.size,
    busy: () => [...links.values()].some(({ operatedAtMs }) => operatedAtMs !== null && deps.now() - operatedAtMs < BROWSER_IN_USE_MS),
    closeAll: () => {
      for (const link of [...links.values()]) link.close();
    },
  };
}

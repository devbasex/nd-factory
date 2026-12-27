import { createInterface } from "node:readline";
import { browserEvent, browserReply } from "@nd-factory/contracts/browser-extension";
import type { BrowserConnectionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { BROWSER_EVENT_CHANNEL, BROWSER_IN_USE_MS, BROWSER_RESUME_MS, browserBody, browserItem, browserStreamOf, createBrowserStream, isBrowserOperation } from "@nd-factory/core/browser-relay";
import { RELAY_LIMITS, type RelayItem } from "@nd-factory/core/editor-relay";
import { lineOf, type PortInputLine, portRequestLine } from "./browser-port.ts";
import type { EditorExec, EditorLinkDeps } from "./editor.ts";
import { openRelayLink, type RelayLink } from "./relay-link.ts";
import { SCRIPT } from "./session-containers.ts";

// 手元の Chrome への接続（docs/nd-factory/local-browser.md）の、nd ランタイムの側。指示で受けた接続ごとに中継へ 1 本つなぎ、
// コンテナの中の口（browser-port.ts）を docker exec -i で 1 本打って、頼みと答えを運ぶ。中継が途切れても口を保ち、同じページがつなぎ直したら続きから運ぶ。操作してよいかは決めない（決めるのは拡張機能だけ）。
// 命令・URL・ページの中身・チケット・接続の ID はログに出さない

/** 口を起こす docker の引数 */
export const browserPortArgs = (container: string, connectionId: string): string[] => ["exec", "--interactive", container, ...SCRIPT, "browser-port", connectionId];

export type BrowserLinks = {
  /** 指示で受けた接続へつなぐ。同じ接続の続きでなければ、同じセッションの前の接続は切る（指示は、つなぐたびに 1 回だけ届く） */
  accept(connections: readonly BrowserConnectionInstruction[]): void;
  size(): number;
  /** 操作が続いている接続があるか。つないだまま使っていない接続は数えない */
  busy(): boolean;
  closeAll(): void;
};

/** 中継が切れてから口を保つ長さ。フロントは切れたことに後から気づくことがあるので、つなぎ直しを試す長さより長くする */
const KEEP_MS = BROWSER_RESUME_MS + 60_000;
/** 途切れている間に終わった口の、残りの頼み（使い終わった知らせなど）を渡してから、フロントが切るのを待つ長さ */
const LEAVE_MS = 3_000;

type Link = {
  readonly connectionId: string;
  operatedAtMs: number | null;
  /** 続きを運べる相手の流れの ID。無ければ null */
  peer(): string | null;
  /** 中継の 1 本を使う。返した関数へ、届いた項目を渡す */
  attach(relay: RelayLink): (item: RelayItem) => void;
  /** 使っていた中継の 1 本が切れた。続きを運べる相手なら、しばらく口を保つ */
  detach(relay: RelayLink): void;
  /** 今の中継の 1 本を捨てる */
  drop(): void;
  close(): void;
};

export function createBrowserLinks(deps: Omit<EditorLinkDeps, "omitted" | "terminals"> & { readonly now: () => number }): BrowserLinks {
  /** セッションごとに 1 つ */
  const links = new Map<string, Link>();

  /** 接続を 1 つ作り、同じセッションの前の接続と替える。口は openPort で起こす */
  const create = ({ session_id, connection_id }: BrowserConnectionInstruction): Link & { openPort(): Promise<void> } => {
    let closed = false;
    let relay: RelayLink | null = null;
    let port: EditorExec | null = null;
    let isPortOver = false;
    let ending: NodeJS.Timeout | undefined;
    const write = (line: PortInputLine): void => void port?.stream.write(`${JSON.stringify(line)}\n`);
    const onItem = (item: RelayItem): void => {
      if (item.channel === BROWSER_EVENT_CHANNEL) {
        const event = browserBody(item, browserEvent);
        if (event !== null) write({ event });
        return;
      }
      const reply = browserBody(item, browserReply);
      if (reply !== null) write({ id: item.channel, reply });
    };
    // フロントが終わらせたら（「切断」など）、つなぎ直しを待たずに止める
    const stream = createBrowserStream(onItem, (news) => void (news === "over" && link.close()));
    const closeAfter = (ms: number): void => {
      clearTimeout(ending);
      ending = setTimeout(link.close, ms);
    };
    const link: Link = {
      connectionId: connection_id,
      operatedAtMs: null,
      peer: stream.peer,
      attach: (next) => {
        if (closed) {
          next.close();
          return () => undefined;
        }
        const before = relay;
        relay = next;
        before?.close();
        clearTimeout(ending);
        if (isPortOver) closeAfter(LEAVE_MS);
        return stream.link(next.send);
      },
      detach: (from) => {
        if (closed || relay !== from) return;
        relay = null;
        stream.unlink();
        if (stream.peer() === null || isPortOver) link.close();
        else closeAfter(KEEP_MS);
      },
      drop: () => relay?.close(),
      close: () => {
        if (closed) return;
        closed = true;
        clearTimeout(ending);
        if (links.get(session_id) === link) links.delete(session_id);
        relay?.close();
        port?.kill();
      },
    };
    /** 口が終わった（`nd-browser close`・コンテナが止まった）ら、中継からも切る。途切れている間なら、残りの頼みを渡せるよう、つなぎ直しを待つ */
    const portOver = (): void => {
      isPortOver = true;
      if (relay !== null) link.close();
    };
    links.get(session_id)?.close();
    links.set(session_id, link);

    const openPort = async (): Promise<void> => {
      if (closed) return;
      port = await deps.exec(browserPortArgs(deps.container(session_id), connection_id)).catch(() => null);
      if (port === null) {
        deps.log("browser_port_failed", { reason: "spawn" });
        return link.close();
      }
      if (closed) return port.kill();
      const lines = createInterface({ input: port.stream, crlfDelay: Infinity });
      lines.on("line", (line) => {
        const value = lineOf(line, portRequestLine);
        if (value === null) return;
        if (isBrowserOperation(value.request)) link.operatedAtMs = deps.now();
        stream.send(browserItem(value.id, value.request));
      });
      // readline は標準入出力の誤りを出し直す。受けないと nd ランタイムごと止まる
      lines.on("error", () => undefined);
      for (const end of ["close", "end", "error"]) port.stream.on(end, portOver);
    };
    return Object.assign(link, { openPort });
  };

  const start = async (connection: BrowserConnectionInstruction): Promise<void> => {
    const before = links.get(connection.session_id);
    const kept = before?.connectionId === connection.connection_id && before.peer() !== null ? before : null;
    kept?.drop();
    let link: Link | null = null;
    let relay: RelayLink | null = null;
    let receive: (item: RelayItem) => void = () => undefined;
    const use = (next: Link, by: RelayLink): void => {
      link = next;
      receive = next.attach(by);
    };
    const useNew = (by: RelayLink): void => {
      const created = create(connection);
      use(created, by);
      void created.openPort();
    };
    const onItems = (items: RelayItem[]): void => {
      for (const item of items) {
        // 初めの名乗りで、途切れる前と同じページかを見分ける。違えば（読み直した・別のページ）、前の口の命令の続きを渡さずに、口から作り直す
        if (link === null && relay !== null) {
          if (kept !== null && browserStreamOf(item) === kept.peer() && links.get(connection.session_id) === kept) use(kept, relay);
          else useNew(relay);
        }
        receive(item);
      }
    };
    // 前の接続は、つなぎ始める前に替える
    const created = kept === null ? create(connection) : null;
    // 操作の無い間も、中継の無通信の上限で切れないようにする。API の期限はフロントが延ばす
    const relayOptions = { keepAliveMs: RELAY_LIMITS.keepAliveMs, ...deps.relayOptions };
    relay = await openRelayLink(connection, { ...deps, relayOptions }, { name: "browser", onItems, onClosed: () => void (relay !== null && link?.detach(relay)) });
    if (created === null) return;
    use(created, relay);
    await created.openPort();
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

import type { BrowserEvent, BrowserReply, BrowserRequest } from "@nd-factory/contracts/browser-extension";
import { z } from "zod";

// 手元の Chrome の CDP の口（docs/nd-factory/detail/nd-browser.md の「コンテナの中の口」）の、CDP のクライアント 1 つ分。
// ブラウザー全体への命令に自分で答え、タブへの命令は拡張機能への頼みに替える。タブとセッションの番号の付け替えだけを持ち、
// 操作してよいかは決めない（決めるのは拡張機能だけ）。同じ役の Playwright の部品 cdpRelay（Apache-2.0）を手本にした

/** 拡張機能へ頼み、答えを待つ。頼みの形が違うか、もう切れていれば投げる */
export type BrowserAsk = (request: BrowserRequest) => Promise<BrowserReply>;

export type CdpClient = {
  /** クライアントから届いた 1 通 */
  receive(text: string): void;
  /** 拡張機能からの知らせ */
  event(event: BrowserEvent): void;
  /** クライアントが切れた。次のクライアントが同じタブを初めから使えるよう、タブに残した状態を戻す */
  close(): void;
};

const cdpMessage = z.looseObject({ id: z.int(), sessionId: z.string().optional(), method: z.string(), params: z.record(z.string(), z.unknown()).optional() });
type CdpMessage = z.infer<typeof cdpMessage>;
const frameTreeAnswer = z.looseObject({ frameTree: z.looseObject({ frame: z.looseObject({ id: z.string() }) }) });

type Params = Record<string, unknown>;
type TabView = { readonly tab: number; readonly url: string; readonly title: string };
/** つないだタブ。children は、タブの中の別のオリジンの埋め込みの、Chrome のセッションの番号 */
type AttachedTab = { readonly tab: number; readonly sessionId: string; readonly targetInfo: Params; readonly children: Set<string>; readonly enabled: Map<string, Enabled> };
/** クライアントが `<領域>.enable` で有効にしたもの。session はタブの中のセッションで、タブそのものは null */
type Enabled = { readonly session: string | null; readonly domain: string };

/** 既定のコンテキストの名前。Playwright は、名前の無いタブを相手にしない */
const CONTEXT_ID = "nd-browser";
const BROWSER_TARGET: Params = { targetId: CONTEXT_ID, type: "browser", title: "", url: "", attached: true, canAccessOpener: false };
const CDP_SERVER_ERROR = -32000;

const REFUSALS = {
  invalid: "形が違う命令か、古い拡張機能では使えない命令です。利用者に、nd-factory の設定の「PC の Chrome」で拡張機能を更新するよう伝えてください",
  tab: "操作を許されていないタブです",
  origin: "操作できないページです。利用者が拡張機能に追加した nd-factory は、新しいタブでなら開けます。追加していない nd-factory・ブラウザーと拡張機能のページ・PC のファイルは、頼み直しても開けません",
  failed: "Chrome が断りました",
} as const;

type Granted = Extract<BrowserReply, { ok: true }>;

type Send = (message: Params) => void;

/** つないだタブの台帳と、拡張機能への頼み */
function createTabs(ask: BrowserAsk, send: Send) {
  const attaching = new Map<number, Promise<AttachedTab>>();
  const tabs = new Map<number, AttachedTab>();
  let nextSession = 1;

  const granted = async (request: BrowserRequest): Promise<Granted> => {
    const reply = await ask(request);
    if (reply.ok) return reply;
    // Chrome の誤りの文は、クライアントが読み分けるのでそのまま渡す
    throw new Error(reply.error === "failed" && reply.message !== undefined ? reply.message : REFUSALS[reply.error]);
  };
  const command = async (tab: number, session: string | null, method: string, params: Params): Promise<Params> => {
    const reply = await granted({ op: "command", tab, session, method, params } as BrowserRequest);
    return "result" in reply ? reply.result : {};
  };

  const attach = (view: TabView): Promise<AttachedTab> => {
    const before = attaching.get(view.tab);
    if (before !== undefined) return before;
    const sessionId = `nd-tab-${nextSession}`;
    nextSession += 1;
    const attached = (async () => {
      // クライアントは、ターゲットの番号とメインのフレームの番号が同じものとして扱う
      const { frameTree } = frameTreeAnswer.parse(await command(view.tab, null, "Page.getFrameTree", {}));
      if (!attaching.has(view.tab)) throw new Error("タブが閉じました");
      const targetInfo = { targetId: frameTree.frame.id, type: "page", title: view.title, url: view.url, attached: true, canAccessOpener: false, browserContextId: CONTEXT_ID };
      const tab: AttachedTab = { tab: view.tab, sessionId, targetInfo, children: new Set(), enabled: new Map() };
      tabs.set(view.tab, tab);
      send({ method: "Target.attachedToTarget", params: { sessionId, targetInfo, waitingForDebugger: false } });
      return tab;
    })();
    attaching.set(view.tab, attached);
    attached.catch(() => attaching.delete(view.tab));
    return attached;
  };
  const detach = (id: number): void => {
    attaching.delete(id);
    const tab = tabs.get(id);
    if (tab === undefined) return;
    tabs.delete(id);
    send({ method: "Target.detachedFromTarget", params: { sessionId: tab.sessionId, targetId: tab.targetInfo["targetId"] } });
  };

  /** タブに残した状態を戻し、台帳を空にする */
  const release = (): void => {
    for (const { tab, enabled } of tabs.values()) {
      // 止めた通信や実行を残すと、ページが動かないままになる
      for (const { session, domain } of enabled.values()) command(tab, session, `${domain}.disable`, {}).catch(() => undefined);
      // 埋め込みと実行の場所は、有効にし直したときにだけ知らせが来る。切っておかないと、次のクライアントがページを読めない
      command(tab, null, "Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined);
      command(tab, null, "Runtime.disable", {}).catch(() => undefined);
    }
    tabs.clear();
    attaching.clear();
  };
  return { tabs: tabs as ReadonlyMap<number, AttachedTab>, granted, command, attach, detach, release };
}
type Tabs = ReturnType<typeof createTabs>;

/** ブラウザー全体への命令。頼みに替えるものと、口が自分で答えるもの */
function createBrowserCommands({ tabs, granted, attach, detach }: Tabs) {
  let autoAttach = false;
  const browserCommands: Readonly<Record<string, (params: Params) => Params | Promise<Params>>> = {
    "Browser.getVersion": () => ({ protocolVersion: "1.3", product: "Chrome/nd-browser", revision: "", userAgent: "nd-browser", jsVersion: "" }),
    // Playwright がつなぐときに送る。ダウンロードの扱いは変えない
    "Browser.setDownloadBehavior": () => ({}),
    "Target.setAutoAttach": async (params) => {
      autoAttach = params["autoAttach"] === true;
      if (!autoAttach) return {};
      const reply = await granted({ op: "tabs" });
      // つなげないタブ（読んでいる間に閉じたなど）は飛ばす
      await Promise.allSettled("tabs" in reply ? reply.tabs.map(attach) : []);
      return {};
    },
    "Target.getTargetInfo": () => ({ targetInfo: BROWSER_TARGET }),
    "Target.detachFromTarget": () => ({}),
    "Target.createTarget": async (params) => {
      const url = String(params["url"] ?? "about:blank");
      const reply = await granted({ op: "open", url });
      if (!("tab" in reply)) throw new Error(REFUSALS.failed);
      const { targetInfo } = await attach({ tab: reply.tab, url, title: "" });
      return { targetId: targetInfo["targetId"] };
    },
    "Target.closeTarget": async (params) => {
      const tab = [...tabs.values()].find(({ targetInfo }) => targetInfo["targetId"] === params["targetId"]);
      if (tab === undefined) return { success: false };
      await granted({ op: "close", tab: tab.tab });
      detach(tab.tab);
      return { success: true };
    },
  };

  return { browserCommands, isAutoAttached: () => autoAttach };
}

/** 命令を、口の答えかタブへの頼みに振り分ける */
function createHandler({ tabs, command }: Tabs, browserCommands: ReturnType<typeof createBrowserCommands>["browserCommands"]) {
  const tabCommand = async (sessionId: string, method: string, params: Params): Promise<Params> => {
    const tab = [...tabs.values()].find((one) => one.sessionId === sessionId || one.children.has(sessionId));
    if (tab === undefined) throw new Error("Session with given id not found.");
    if (method === "Target.getTargetInfo") return { targetInfo: tab.targetInfo };
    const session = tab.sessionId === sessionId ? null : sessionId;
    const [domain = "", action] = method.split(".");
    if (action === "enable") tab.enabled.set(`${sessionId} ${domain}`, { session, domain });
    return await command(tab.tab, session, method, params);
  };
  /** 口が答えを持たない、ブラウザー全体への命令。Cookie のように、どのタブへ送っても同じものは、タブへの命令に替える */
  const anyTabCommand = async (method: string, { browserContextId: _, ...params }: Params): Promise<Params> => {
    // 拡張機能は、この 2 つの領域をブラウザー全体には使えない
    if (/^(Browser|Target)\./.test(method)) throw new Error(`${method} は、この接続では使えません。タブは既定のコンテキスト（browser.contexts()[0]）で開いてください`);
    const [tab] = tabs.values();
    if (tab === undefined) throw new Error(`${method} は、開いているタブを通して送ります。先にタブを 1 つ開いてください`);
    return await command(tab.tab, null, method, params);
  };
  return async ({ sessionId, method, params = {} }: CdpMessage): Promise<Params> => {
    if (sessionId !== undefined) return await tabCommand(sessionId, method, params);
    const own = Object.hasOwn(browserCommands, method) ? browserCommands[method] : undefined;
    return own === undefined ? await anyTabCommand(method, params) : await own(params);
  };
}

export function createCdpClient(ask: BrowserAsk, send: Send): CdpClient {
  const book = createTabs(ask, send);
  const { browserCommands, isAutoAttached } = createBrowserCommands(book);
  const handle = createHandler(book, browserCommands);

  return {
    receive: (text) => {
      let message: CdpMessage;
      try {
        message = cdpMessage.parse(JSON.parse(text));
      } catch {
        // 番号の読めない通には、返す先が無い
        return;
      }
      const { id, sessionId } = message;
      const answer = (body: Params): void => send({ id, ...(sessionId === undefined ? {} : { sessionId }), ...body });
      handle(message).then(
        (result) => answer({ result }),
        (error: unknown) => answer({ error: { code: CDP_SERVER_ERROR, message: error instanceof Error ? error.message : String(error) } }),
      );
    },
    event: (event) => {
      if (event.event === "tab_opened") {
        if (isAutoAttached()) book.attach(event).catch(() => undefined);
        return;
      }
      if (event.event === "tab_closed") return book.detach(event.tab);
      const tab = book.tabs.get(event.tab);
      if (tab === undefined) return;
      const child = event.params["sessionId"];
      if (typeof child === "string" && event.method === "Target.attachedToTarget") tab.children.add(child);
      if (typeof child === "string" && event.method === "Target.detachedFromTarget") tab.children.delete(child);
      send({ sessionId: event.session ?? tab.sessionId, method: event.method, params: event.params });
    },
    close: book.release,
  };
}

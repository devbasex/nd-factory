import type { BrowserReply, BrowserRequest } from "@nd-factory/contracts/browser-extension";
import { describe, expect, it, vi } from "vitest";
import { createCdpClient } from "../src/browser-cdp.ts";

// 現状固定: CDP の口のクライアント 1 つ分（docs/nd-factory/detail/nd-browser.md の「コンテナの中の口」）の、送る通と頼み。
// Playwright から通して見る所は nd-browser.test.ts にある

type Message = Record<string, unknown>;

/** 開いているタブを 1 つ（番号 1）持つ拡張機能の代わりにつないだクライアント */
function setup(over: (request: BrowserRequest) => BrowserReply | undefined = () => undefined) {
  const sent: Message[] = [];
  const asked: BrowserRequest[] = [];
  const client = createCdpClient(
    async (request) => {
      asked.push(request);
      const special = over(request);
      if (special !== undefined) return special;
      if (request.op === "tabs") return { ok: true, tabs: [{ tab: 1, url: "https://a.example.com/", title: "A" }] };
      if (request.op === "open") return { ok: true, tab: 2 };
      if (request.op === "close") return { ok: true };
      return { ok: true, result: request.method === "Page.getFrameTree" ? { frameTree: { frame: { id: `frame-${request.tab}` } } } : { echoed: request.method } };
    },
    (message) => sent.push(message),
  );
  let id = 0;
  const call = async (method: string, params: Message = {}, sessionId?: string): Promise<Message> => {
    id += 1;
    const mine = id;
    client.receive(JSON.stringify({ id: mine, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    return await vi.waitFor(() => {
      const answer = sent.find((message) => message["id"] === mine);
      if (answer === undefined) throw new Error("答えが無い");
      return answer;
    });
  };
  const events = () => sent.filter((message) => "method" in message);
  const attachAll = async () => await call("Target.setAutoAttach", { autoAttach: true });
  return { client, sent, asked, call, events, attachAll };
}

const attached = (tab: number, session: number, url: string, title: string) => ({
  method: "Target.attachedToTarget",
  params: { sessionId: `nd-tab-${session}`, targetInfo: { targetId: `frame-${tab}`, type: "page", title, url, attached: true, canAccessOpener: false, browserContextId: "nd-browser" }, waitingForDebugger: false },
});
const errorOf = (message: Message) => (message["error"] as { code: number; message: string }).message;

describe("ブラウザー全体への命令", () => {
  it("自分で答えるものは、拡張機能へ頼まない", async () => {
    const at = setup();
    expect(await at.call("Browser.getVersion")).toEqual({ id: 1, result: { protocolVersion: "1.3", product: "Chrome/nd-browser", revision: "", userAgent: "nd-browser", jsVersion: "" } });
    expect(await at.call("Browser.setDownloadBehavior")).toEqual({ id: 2, result: {} });
    expect(await at.call("Target.getTargetInfo")).toEqual({ id: 3, result: { targetInfo: { targetId: "nd-browser", type: "browser", title: "", url: "", attached: true, canAccessOpener: false } } });
    expect(await at.call("Target.detachFromTarget")).toEqual({ id: 4, result: {} });
    expect(await at.call("Target.setAutoAttach", { autoAttach: false })).toEqual({ id: 5, result: {} });
    expect(at.asked).toEqual([]);
  });

  it("開いているタブへ 1 回だけつなぎ、つなげないタブは飛ばす", async () => {
    const at = setup((request) => {
      if (request.op === "tabs") return { ok: true, tabs: [1, 9].map((tab) => ({ tab, url: `https://${tab}.example.com/`, title: `${tab}` })) };
      return request.op === "command" && request.tab === 9 ? { ok: false, error: "tab" } : undefined;
    });
    await at.attachAll();
    await at.attachAll();
    expect(at.events()).toEqual([attached(1, 1, "https://1.example.com/", "1")]);
    // つなげなかったタブだけを、次にもう一度つなぎ直す
    expect(at.asked.flatMap((request) => (request.op === "command" ? [request.tab] : []))).toEqual([1, 9, 9]);
  });

  it("タブを開くと、つないでからターゲットの番号を返し、閉じると切り離しを知らせる", async () => {
    const at = setup();
    expect(await at.call("Target.createTarget", { url: "https://b.example.com/" })).toEqual({ id: 1, result: { targetId: "frame-2" } });
    expect(await at.call("Target.closeTarget", { targetId: "frame-2" })).toEqual({ id: 2, result: { success: true } });
    expect(await at.call("Target.closeTarget", { targetId: "frame-2" })).toEqual({ id: 3, result: { success: false } });
    expect(at.events()).toEqual([attached(2, 1, "https://b.example.com/", ""), { method: "Target.detachedFromTarget", params: { sessionId: "nd-tab-1", targetId: "frame-2" } }]);
    expect(at.asked.filter(({ op }) => op !== "command")).toEqual([{ op: "open", url: "https://b.example.com/" }, { op: "close", tab: 2 }]);
  });

  it("Chrome が断った文はそのまま、文が無ければ決めた文で返す", async () => {
    const at = setup((request) => (request.op !== "open" ? undefined : request.url === "about:blank" ? { ok: false, error: "failed" } : { ok: false, error: "failed", message: "Cannot navigate" }));
    expect(await at.call("Target.createTarget", { url: "https://b.example.com/" })).toEqual({ id: 1, error: { code: -32000, message: "Cannot navigate" } });
    expect(errorOf(await at.call("Target.createTarget"))).toBe("Chrome が断りました");
  });

  it("形の違う通には答えない", async () => {
    const at = setup();
    for (const text of ["{", "{}", '{"id":"1","method":"Browser.getVersion"}']) at.client.receive(text);
    await at.call("Browser.getVersion");
    expect(at.sent).toHaveLength(1);
  });
});

describe("タブへの命令と知らせ", () => {
  const embedded = (method: string, child = "child-1") => ({ event: "cdp" as const, tab: 1, session: null, method: `Target.${method}`, params: { sessionId: child } });

  it("タブのセッションへの命令を、そのタブへの頼みに替える。知らないセッションは断る", async () => {
    const at = setup();
    await at.attachAll();
    expect(await at.call("DOM.getDocument", { depth: 1 }, "nd-tab-1")).toEqual({ id: 2, sessionId: "nd-tab-1", result: { echoed: "DOM.getDocument" } });
    expect(at.asked.at(-1)).toEqual({ op: "command", tab: 1, session: null, method: "DOM.getDocument", params: { depth: 1 } });
    expect(await at.call("Target.getTargetInfo", {}, "nd-tab-1")).toMatchObject({ result: { targetInfo: { targetId: "frame-1" } } });
    expect(errorOf(await at.call("DOM.getDocument", {}, "nd-tab-7"))).toBe("Session with given id not found.");
  });

  it("埋め込みのセッションは、付いている間だけ命令を受け、知らせは元のセッションの番号で渡す", async () => {
    const at = setup();
    await at.attachAll();
    at.client.event(embedded("attachedToTarget"));
    await at.call("DOM.getDocument", {}, "child-1");
    expect(at.asked.at(-1)).toMatchObject({ tab: 1, session: "child-1" });
    at.client.event({ event: "cdp", tab: 1, session: "child-1", method: "DOM.updated", params: {} });
    at.client.event({ event: "cdp", tab: 8, session: null, method: "DOM.updated", params: {} });
    expect(at.events().slice(1)).toEqual([
      { sessionId: "nd-tab-1", method: "Target.attachedToTarget", params: { sessionId: "child-1" } },
      { sessionId: "child-1", method: "DOM.updated", params: {} },
    ]);
    at.client.event(embedded("detachedFromTarget"));
    expect(errorOf(await at.call("DOM.getDocument", {}, "child-1"))).toBe("Session with given id not found.");
  });

  it("開いたタブの知らせには、自動でつなぐ間だけつなぐ。閉じたタブは切り離しを知らせる", async () => {
    const at = setup();
    const opened = { event: "tab_opened" as const, tab: 3, url: "https://c.example.com/", title: "C" };
    at.client.event(opened);
    expect(at.asked).toEqual([]);
    await at.attachAll();
    at.client.event(opened);
    await vi.waitFor(() => expect(at.events()).toHaveLength(2));
    at.client.event({ event: "tab_closed", tab: 3 });
    at.client.event({ event: "tab_closed", tab: 3 });
    expect(at.events().slice(1)).toEqual([attached(3, 2, "https://c.example.com/", "C"), { method: "Target.detachedFromTarget", params: { sessionId: "nd-tab-2", targetId: "frame-3" } }]);
  });

  it("つないでいる途中で閉じたタブは、つながない", async () => {
    const at = setup();
    await at.attachAll();
    at.client.event({ event: "tab_opened", tab: 3, url: "https://c.example.com/", title: "C" });
    at.client.event({ event: "tab_closed", tab: 3 });
    await at.call("Browser.getVersion");
    expect(at.events()).toHaveLength(1);
  });

  it("切れると、有効にした領域を切り、タブを忘れる", async () => {
    const at = setup();
    await at.attachAll();
    at.client.event(embedded("attachedToTarget"));
    await at.call("Fetch.enable", {}, "nd-tab-1");
    await at.call("Network.enable", {}, "child-1");
    const before = at.asked.length;
    at.client.close();
    const command = (session: string | null, method: string, params: Message = {}) => ({ op: "command", tab: 1, session, method, params });
    expect(at.asked.slice(before)).toEqual([
      command(null, "Fetch.disable"),
      command("child-1", "Network.disable"),
      command(null, "Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }),
      command(null, "Runtime.disable"),
    ]);
    expect(errorOf(await at.call("DOM.getDocument", {}, "nd-tab-1"))).toBe("Session with given id not found.");
  });
});

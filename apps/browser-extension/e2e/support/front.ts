import type { BrowserReply, BrowserRequest, ConnectionAnswer, ConnectionRequest } from "@nd-factory/contracts/browser-extension";
import { expect, type BrowserContext, type Page } from "@playwright/test";

// フロントの代わりの、足した nd-factory のページ。拡張機能とは、ページの中の window.postMessage だけでやり取りする

type Answers = { answers: ConnectionAnswer[] };
type OmitId<T> = T extends unknown ? Omit<T, "connection_id"> : never;

/** 「すべてのサイト」を許す窓のボタンを押す。押すと窓が閉じるので、クリックの終わりは待たない */
export async function press(window: Page, button: "allow" | "refuse"): Promise<void> {
  await expect(window.locator(`#${button}`)).toBeEnabled();
  await window.evaluate((id) => void setTimeout(() => document.querySelector<HTMLButtonElement>(`#${id}`)!.click()), button);
}

/** `page` は、式を評価できればよい */
export class Front<P extends Pick<Page, "evaluate"> = Page> {
  readonly page: P;
  private readonly id: string;
  private sent = 0;
  constructor(page: P, id = "bcn_01935b4e-7c2a-7d10-8f3e-000000000001") {
    this.page = page;
    this.id = id;
  }

  /** 拡張機能の答えを集め始める */
  async listen(): Promise<this> {
    await this.page.evaluate(() => {
      const answers: unknown[] = [];
      Object.assign(window, { answers });
      const kinds = ["signature", "scope", "reply", "event", "disconnected"].map((kind) => `nd-extension:${kind}`);
      window.addEventListener("message", ({ data }) => kinds.includes(data?.type) && answers.push(data));
    });
    return this;
  }
  answers = (): Promise<ConnectionAnswer[]> => this.page.evaluate(() => (window as unknown as Answers).answers);
  private async last<T extends ConnectionAnswer["type"]>(type: T) {
    return (await this.answers()).filter((one): one is Extract<ConnectionAnswer, { type: T }> => one.type === type).at(-1);
  }
  send = (message: OmitId<ConnectionRequest>): Promise<void> => this.page.evaluate((body) => window.postMessage(body, location.origin), { ...message, connection_id: this.id });
  connect = (...origins: string[]): Promise<void> => this.send({ type: "nd-extension:connect", origins });
  reason = async () => (await this.last("nd-extension:disconnected"))?.reason;
  scope = async () => {
    const scope = await this.last("nd-extension:scope");
    return scope && { origins: scope.origins, tabs: scope.tab_count };
  };

  /** つないで、拡張機能の窓で許す */
  async allow(context: BrowserContext, ...origins: string[]): Promise<void> {
    const opened = context.waitForEvent("page");
    await this.connect(...origins);
    await press(await opened, "allow");
    await expect.poll(async () => (await this.scope())?.origins).toEqual(origins);
  }

  /** 頼み 1 つを送り、答えを待つ。`request` には、形の合わないものも渡せる */
  async ask(request: BrowserRequest | Record<string, unknown>): Promise<BrowserReply> {
    const channel = ++this.sent;
    await this.send({ type: "nd-extension:command", channel, request: request as BrowserRequest });
    const reply = async () => (await this.answers()).find((one) => one.type === "nd-extension:reply" && one.channel === channel);
    await expect.poll(reply).toBeDefined();
    return ((await reply()) as Extract<ConnectionAnswer, { type: "nd-extension:reply" }>).reply;
  }
  async open(url: string): Promise<number> {
    const reply = await this.ask({ op: "open", url });
    if (!("tab" in reply)) throw new Error(JSON.stringify(reply));
    return reply.tab;
  }
  command = (tab: number, method: string, params: object = {}, session: string | null = null) => this.ask({ op: "command", tab, session, method, params });
  /** 命令 1 つを送り、Chrome の答えの中身を返す。断られたら投げる */
  async result<T>(tab: number, method: string, params: object = {}): Promise<T> {
    const reply = await this.command(tab, method, params);
    if (!("result" in reply)) throw new Error(JSON.stringify(reply));
    return reply.result as T;
  }
  /** タブの中で式を評価し、値を返す。タブが操作の外なら undefined */
  async run(tab: number, expression: string, session: string | null = null): Promise<unknown> {
    const reply = await this.command(tab, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true }, session);
    return "result" in reply ? (reply.result["result"] as { value?: unknown }).value : undefined;
  }
  /** 操作できるタブ */
  async tabs(): Promise<{ tab: number; url: string; title: string }[]> {
    const reply = await this.ask({ op: "tabs" });
    if (!("tabs" in reply)) throw new Error(JSON.stringify(reply));
    return reply.tabs;
  }
  /** 届いた知らせのうち、名前が `method` の CDP のイベント */
  events = async (method: string) => (await this.answers()).flatMap((one) => (one.type === "nd-extension:event" && one.event.event === "cdp" && one.event.method === method ? [one.event] : []));
}

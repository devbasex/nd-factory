import { createClock } from "@nd-factory/core/clock";
import { EDITOR_LINK_TTL_MS, EDITOR_SIDES, EDITOR_TICKET_TTL_MS, type EditorLink, type EditorSide, type EditorStore } from "@nd-factory/core/editor-tickets";
import { createLogger } from "@nd-factory/core/log";
import type { Id } from "@nd-factory/core/ids";
import { beforeEach, describe, expect, it } from "vitest";
import { createEditorRelayHandler, type EditorRelayEvent } from "../../src/entries/editor-relay-fn.ts";
import { forgetLinkedForTest, presentedTicket } from "../../src/modules/editors/relay.ts";
import { EDITOR_PROTOCOL, EDITOR_TICKET_HEADER, EDITOR_TICKET_PROTOCOL_PREFIX, newEditorTickets, type NewEditorTickets } from "../../src/modules/editors/tickets.ts";
import type { ConnectionApi } from "../../src/modules/local/wake.ts";

// 中継の Lambda（machines.md の「中継の運び方」「接続チケット」）。チケットの表は、同じ条件を持つ手元の偽で置き換える

const EDITOR_ORIGIN = "https://EXAMPLE1.cloudfront.net";

type TicketRow = { editorId: Id<"edt">; side: EditorSide; used: boolean; expiresAtMs: number };
type EditorRow = { editorId: Id<"edt">; linkExpiresAtMs: number; connections: Partial<Record<EditorSide, string>> };

/** チケットの表の偽。行は要約値でしか引けず、平文のチケットを持たない */
function fakeStore(): EditorStore & { readonly rows: Map<string, unknown> } {
  const rows = new Map<string, unknown>();
  const link = (row: EditorRow): EditorLink => ({ editorId: row.editorId, linkExpiresAtMs: row.linkExpiresAtMs, connections: { ...row.connections } });
  return {
    rows,
    async create(t) {
      rows.set(`EDITOR#${t.editorId}`, { editorId: t.editorId, linkExpiresAtMs: t.linkExpiresAtMs, connections: {} } satisfies EditorRow);
      for (const side of EDITOR_SIDES) rows.set(`TICKET#${t.hashes[side]}`, { editorId: t.editorId, side, used: false, expiresAtMs: t.ticketExpiresAtMs } satisfies TicketRow);
    },
    async consume({ hash, side, connectionId, nowMs }) {
      const ticket = rows.get(`TICKET#${hash}`) as TicketRow | undefined;
      const editor = ticket === undefined ? undefined : (rows.get(`EDITOR#${ticket.editorId}`) as EditorRow | undefined);
      if (ticket === undefined || editor === undefined || ticket.used || ticket.side !== side || ticket.expiresAtMs <= nowMs) return null;
      if (editor.connections[side] !== undefined || editor.linkExpiresAtMs <= nowMs) return null;
      ticket.used = true;
      editor.connections[side] = connectionId;
      rows.set(`CONNECTION#${connectionId}`, { editorId: ticket.editorId, side });
      return { editorId: ticket.editorId };
    },
    async connection(connectionId) {
      return (rows.get(`CONNECTION#${connectionId}`) as { editorId: Id<"edt">; side: EditorSide } | undefined) ?? null;
    },
    async editor(editorId) {
      const row = rows.get(`EDITOR#${editorId}`) as EditorRow | undefined;
      return row === undefined ? null : link(row);
    },
    async extend(editorId, nowMs) {
      const row = rows.get(`EDITOR#${editorId}`) as EditorRow | undefined;
      if (row === undefined || row.linkExpiresAtMs <= nowMs) return false;
      row.linkExpiresAtMs = nowMs + EDITOR_LINK_TTL_MS;
      return true;
    },
    async close(editorId) {
      const row = rows.get(`EDITOR#${editorId}`) as EditorRow | undefined;
      if (row === undefined) return null;
      rows.delete(`EDITOR#${editorId}`);
      for (const id of Object.values(row.connections)) rows.delete(`CONNECTION#${id}`);
      return link(row);
    },
  };
}

type World = {
  now: number;
  store: ReturnType<typeof fakeStore>;
  posted: { to: string; data: string }[];
  deleted: string[];
  gone: Set<string>;
  logs: string[];
  handler: (event: EditorRelayEvent) => Promise<{ statusCode: number; headers?: Readonly<Record<string, string>> }>;
  tickets: NewEditorTickets;
};

async function world(): Promise<World> {
  forgetLinkedForTest();
  const w = { now: 1_800_000_000_000, posted: [], deleted: [], gone: new Set<string>(), logs: [] } as unknown as World;
  w.store = fakeStore();
  const clock = createClock(() => w.now);
  const connections: ConnectionApi = {
    async post(connectionId, data) {
      if (w.gone.has(connectionId)) return "gone";
      w.posted.push({ to: connectionId, data });
      return "sent";
    },
    async delete(connectionId) {
      w.deleted.push(connectionId);
    },
  };
  w.handler = createEditorRelayHandler({
    store: w.store,
    editorOrigin: EDITOR_ORIGIN,
    clock,
    log: createLogger({ request_id: "test", fn: "editor-relay-fn", endpoint: "editor-relay" }, (line) => w.logs.push(line)),
    connectionsFor: () => connections,
  });
  w.tickets = newEditorTickets(clock);
  const { tickets: _plain, ...stored } = w.tickets;
  await w.store.create(stored);
  return w;
}

const context = (routeKey: string, connectionId: string) => ({ routeKey, connectionId, domainName: "<api-id>.execute-api.<region>.amazonaws.com", stage: "acme-dev-ws" });
const browserConnect = (ticket: string, connectionId = "browser-conn-1=", origin: string | null = EDITOR_ORIGIN): EditorRelayEvent => ({
  headers: { "Sec-WebSocket-Protocol": `${EDITOR_PROTOCOL}, ${EDITOR_TICKET_PROTOCOL_PREFIX}${ticket}`, ...(origin === null ? {} : { Origin: origin }) },
  requestContext: context("$connect", connectionId),
});
const runtimeConnect = (ticket: string, connectionId = "runtime-conn-1="): EditorRelayEvent => ({ headers: { [EDITOR_TICKET_HEADER]: ticket }, requestContext: context("$connect", connectionId) });
const message = (connectionId: string, body: string): EditorRelayEvent => ({ body, requestContext: context("$default", connectionId) });
const disconnect = (connectionId: string): EditorRelayEvent => ({ requestContext: context("$disconnect", connectionId) });

async function linked(w: World): Promise<void> {
  expect((await w.handler(runtimeConnect(w.tickets.tickets.runtime))).statusCode).toBe(200);
  const browser = await w.handler(browserConnect(w.tickets.tickets.browser));
  expect(browser.statusCode).toBe(200);
  expect(browser.headers?.["Sec-WebSocket-Protocol"]).toBe(EDITOR_PROTOCOL);
}

let w: World;
beforeEach(async () => {
  w = await world();
});

describe("接続チケット", () => {
  it("32 バイトの乱数で側ごとに別に作り、表には SHA-256 の要約値だけが残る", () => {
    const { browser, runtime } = w.tickets.tickets;
    expect(browser).not.toBe(runtime);
    for (const ticket of [browser, runtime]) expect(atob(ticket.replaceAll("-", "+").replaceAll("_", "/") + "=").length).toBe(32);
    const table = JSON.stringify([...w.store.rows.entries()]);
    expect(table).not.toContain(browser);
    expect(table).not.toContain(runtime);
    expect(table).toContain(w.tickets.hashes.browser);
    expect(w.tickets.ticketExpiresAtMs - w.now).toBe(EDITOR_TICKET_TTL_MS);
  });

  it("ブラウザーは Sec-WebSocket-Protocol、nd ランタイムはヘッダーでだけ出せる（URL の query は見ない）", () => {
    expect(presentedTicket({ "sec-websocket-protocol": `${EDITOR_PROTOCOL}, ${EDITOR_TICKET_PROTOCOL_PREFIX}abc` })).toEqual({ side: "browser", ticket: "abc" });
    expect(presentedTicket({ [EDITOR_TICKET_HEADER]: "abc" })).toEqual({ side: "runtime", ticket: "abc" });
    expect(presentedTicket({ "sec-websocket-protocol": `${EDITOR_TICKET_PROTOCOL_PREFIX}abc` })).toBeNull();
    expect(presentedTicket({ "sec-websocket-protocol": `${EDITOR_PROTOCOL}, ${EDITOR_TICKET_PROTOCOL_PREFIX}abc`, [EDITOR_TICKET_HEADER]: "abc" })).toBeNull();
    expect(presentedTicket({})).toBeNull();
  });
});

describe("中継の $connect", () => {
  it("2 つのチケットで結び、通の中身を開かずに相手へ渡す", async () => {
    await linked(w);
    await w.handler(message("browser-conn-1=", "d1.1.0:QUJD"));
    await w.handler(message("runtime-conn-1=", "a1"));
    expect(w.posted).toEqual([
      { to: "runtime-conn-1=", data: "d1.1.0:QUJD" },
      { to: "browser-conn-1=", data: "a1" },
    ]);
  });

  it("使い終えたチケットではつながらない", async () => {
    await linked(w);
    expect((await w.handler(browserConnect(w.tickets.tickets.browser, "browser-conn-2="))).statusCode).toBe(401);
    expect((await w.handler(runtimeConnect(w.tickets.tickets.runtime, "runtime-conn-2="))).statusCode).toBe(401);
  });

  it("60 秒を過ぎたチケットではつながらない", async () => {
    w.now += EDITOR_TICKET_TTL_MS;
    expect((await w.handler(runtimeConnect(w.tickets.tickets.runtime))).statusCode).toBe(401);
    expect((await w.handler(browserConnect(w.tickets.tickets.browser))).statusCode).toBe(401);
  });

  it("エディターのオリジンでない Origin・Origin の無いブラウザーではつながらず、チケットも使い終えない", async () => {
    expect((await w.handler(browserConnect(w.tickets.tickets.browser, "x=", "https://evil.example.com"))).statusCode).toBe(403);
    expect((await w.handler(browserConnect(w.tickets.tickets.browser, "x=", null))).statusCode).toBe(403);
    expect((await w.handler(browserConnect(w.tickets.tickets.browser))).statusCode).toBe(200);
  });

  it("相手の側のチケットと、知らないチケットではつながらない", async () => {
    expect((await w.handler(browserConnect(w.tickets.tickets.runtime))).statusCode).toBe(401);
    expect((await w.handler(runtimeConnect(w.tickets.tickets.browser))).statusCode).toBe(401);
    expect((await w.handler(runtimeConnect("unknown-ticket"))).statusCode).toBe(401);
    // nd ランタイムのヘッダーに Origin が付いていれば（ブラウザーから出せない形なので）断る
    expect((await w.handler({ ...runtimeConnect(w.tickets.tickets.runtime), headers: { [EDITOR_TICKET_HEADER]: w.tickets.tickets.runtime, Origin: EDITOR_ORIGIN } })).statusCode).toBe(403);
  });
});

describe("中継の $default と $disconnect", () => {
  it("結んでから 15 分を過ぎると、通を渡さずに両方の接続を切る", async () => {
    await linked(w);
    w.now += EDITOR_LINK_TTL_MS;
    await w.handler(message("browser-conn-1=", "d2.1.0:QUJD"));
    expect(w.posted).toEqual([]);
    expect(new Set(w.deleted)).toEqual(new Set(["browser-conn-1=", "runtime-conn-1="]));
    expect(await w.store.editor(w.tickets.editorId)).toBeNull();
  });

  it("延ばした期限の内は渡し続ける", async () => {
    await linked(w);
    w.now += EDITOR_LINK_TTL_MS - 1;
    expect(await w.store.extend(w.tickets.editorId, w.now)).toBe(true);
    w.now += 10 * 60_000;
    await w.handler(message("browser-conn-1=", "a3"));
    expect(w.posted).toEqual([{ to: "runtime-conn-1=", data: "a3" }]);
  });

  it("片方が切れると、もう片方も切る", async () => {
    await linked(w);
    await w.handler(disconnect("browser-conn-1="));
    expect(w.deleted).toContain("runtime-conn-1=");
    await w.handler(message("runtime-conn-1=", "a1"));
    expect(w.posted).toEqual([]);
  });

  it("相手が居なくなっていれば（410）両方を切る", async () => {
    await linked(w);
    w.gone.add("runtime-conn-1=");
    await w.handler(message("browser-conn-1=", "a1"));
    expect(new Set(w.deleted)).toEqual(new Set(["browser-conn-1=", "runtime-conn-1="]));
  });

  it("結んでいない接続の通は渡さずに切る", async () => {
    await w.handler(message("stranger=", "a1"));
    expect(w.posted).toEqual([]);
    expect(w.deleted).toEqual(["stranger="]);
  });
});

describe("中継のログ", () => {
  it("通の中身・チケット・接続の ID をログに書かない", async () => {
    const body = "d1.1.0:c2VjcmV0LWJvZHk=";
    await w.handler(browserConnect(w.tickets.tickets.browser, "browser-conn-1=", "https://evil.example.com"));
    await w.handler(runtimeConnect("unknown-ticket", "runtime-conn-9="));
    await linked(w);
    await w.handler(message("browser-conn-1=", body));
    w.now += EDITOR_LINK_TTL_MS;
    await w.handler(message("runtime-conn-1=", body));
    await w.handler(disconnect("browser-conn-1="));
    expect(w.logs.length).toBeGreaterThan(0);
    const out = w.logs.join("\n");
    for (const value of [body, "c2VjcmV0LWJvZHk", w.tickets.tickets.browser, w.tickets.tickets.runtime, w.tickets.hashes.browser, "unknown-ticket", "browser-conn-1=", "runtime-conn-1=", "runtime-conn-9="]) {
      expect(out).not.toContain(value);
    }
  });
});

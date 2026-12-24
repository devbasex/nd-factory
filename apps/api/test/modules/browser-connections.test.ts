import { connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type MachineRow, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { createClock } from "@nd-factory/core/clock";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { EDITOR_PROTOCOL, EDITOR_TICKET_HEADER, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { EDITOR_LINK_TTL_MS, EDITOR_TICKET_TTL_MS } from "@nd-factory/core/editor-tickets";
import { beforeEach, describe, expect, it } from "vitest";
import { createEditorRelayHandler } from "../../src/entries/editor-relay-fn.ts";
import { forgetLinkedForTest } from "../../src/modules/editors/relay.ts";
import { BROWSER_CONNECTION_MAX_MS, browserConnectionsCreate, browserInstructions, settleBrowserConnections } from "../../src/modules/local/browser-connections.ts";
import { containersHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import type { EditorAccess } from "../../src/modules/local/editors.ts";
import { closeLinks, closeLoginLinks } from "../../src/modules/local/relay-links.ts";
import { machinesDeleteHandler } from "../../src/modules/machines/registry.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import * as machineSide from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OWNER, refusal, SES, TEAM, world } from "./world.ts";

// 手元の Chrome への接続（docs/nd-factory/detail/browser-connections.md と local-browser.md の「脅威と守り」）。振り分け・本物のハンドラー・中継の Lambda を偽の表の上で動かす

const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const APP_ORIGIN = "https://app.example.com";
const TARGET = { machine_id: MCH, session_id: SES };
const ORIGIN = "https://staging.example.com";
const PURPOSE = "目的の文の見本";
const FLAG_ON = { schema_version: 1, version: 1, incarnation: INC, name: "local_browser", on: true, updated_at: "2026-12-01T00:00:00.000Z" } as const;
const BOTH = ["browser-conn=", "runtime-conn="];
type Who = ReturnType<typeof human>;

// 拡張機能の代わり。P-256 の鍵の組を作り、接続の ID と値に署名する
async function extension() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url");
  const sign = async (connectionId: string, challenge: string, origin = APP_ORIGIN) =>
    Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(connectionSignatureText(origin, connectionId, challenge)))).toString("base64url");
  return { publicKey, sign };
}

async function setup({ isOn = true, hasRelay = true } = {}) {
  const store = fakeEditorStore();
  const relay = machineSide.fakeConnections();
  const access: EditorAccess = { store, relay, relayUrl: RELAY_URL };
  const w = world(hasRelay ? { editors: access } : {});
  if (isOn) w.table.seed("saas", writeRow(globalFlagCodec, FLAG_ON));
  w.machine(MCH, OWNER, { containers: "ready" });
  w.session();
  const chrome = await extension();
  const register = async (publicKey = chrome.publicKey, who: Who = human(OWNER)) => String((await w.call(who, "local_browsers.create", { name: "macOS の Chrome", os: "macos", public_key: publicKey })).item?.["local_browser_id"]);
  const local_browser_id = isOn ? await register() : "lbr_01890a5d-ac96-774b-bcce-000000000001";
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const clock = createClock(() => w.now.ms);
  const ask = async (origins = [ORIGIN], flagOn = true, over: object = {}) => {
    const asked = await browserConnectionsCreate({ flags: { isOn: async () => flagOn }, editors: access }, w.db, machineRow(), { session_id: SES, generation: 1, purpose: PURPOSE, origins, ...over }, clock);
    if (asked.ok) await w.db.transactWrite(asked.writes);
    return asked;
  };
  const asked = async (origins?: string[]): Promise<string> => {
    const result = await ask(origins);
    if (!result.ok) throw new Error(result.reason);
    return result.connectionId;
  };
  const list = async (who: Parameters<typeof w.read>[0] = human(OWNER)) => (await w.read(who, "browser_connections.list", TARGET)).items;
  const shown = async (connection_id: string) => (await list()).find((row) => row["connection_id"] === connection_id);
  // 一覧の値へ署名して、つなぐ
  const openItem = async (connection_id: string, over: object = {}) => {
    const challenge = String((await shown(connection_id))?.["challenge"]);
    return { ...TARGET, connection_id, local_browser_id, challenge, signature: await chrome.sign(connection_id, challenge), ...over };
  };
  const send = (item: object, who: Parameters<typeof w.read>[0] = human(OWNER)) => w.read(who, "browser_connections.open", item);
  const open = async (connection_id: string, over: object = {}, who?: Who) => send(await openItem(connection_id, over), who);
  const close = (connection_id: string, reason = "page", who: Parameters<typeof w.read>[0] = human(OWNER)) => w.read(who, "browser_connections.close", { ...TARGET, connection_id, reason });
  const extend = (connection_id: string, who: Parameters<typeof w.read>[0] = human(OWNER)) => w.read(who, "browser_connections.extend", { ...TARGET, connection_id });
  const deliver = () => browserInstructions(access, w.db, MCH, w.now.ms);
  const settle = () => settleBrowserConnections(access, w.db, MCH, w.now.ms);
  // 中継の Lambda で両端をつなぐ
  const relayHandler = createEditorRelayHandler({ store, appOrigin: APP_ORIGIN, clock, log: createLogger({ request_id: "t", fn: "editor-relay-fn", endpoint: "editor-relay" }, () => {}), connectionsFor: () => relay });
  const context = (routeKey: string, connectionId: string) => ({ routeKey, connectionId, domainName: "relay.example.com", stage: "acme-test-ws" });
  const link = async (browserTicket: string, runtimeTicket: string) => {
    const runtime = await relayHandler({ headers: { [EDITOR_TICKET_HEADER]: runtimeTicket }, requestContext: context("$connect", "runtime-conn=") });
    const browser = await relayHandler({ headers: { "Sec-WebSocket-Protocol": `${EDITOR_PROTOCOL}, ${EDITOR_TICKET_PROTOCOL_PREFIX}${browserTicket}`, Origin: APP_ORIGIN }, requestContext: context("$connect", "browser-conn=") });
    return [runtime.statusCode, browser.statusCode];
  };
  const drop = () => relayHandler({ headers: {}, requestContext: context("$disconnect", "browser-conn=") });
  // 頼む → つなぐ → 両端を結ぶ
  const linked = async (connection?: string): Promise<string> => {
    const connection_id = connection ?? (await asked());
    const opened = await open(connection_id);
    const [handed] = await deliver();
    expect(await link(String(opened.item["ticket"]), handed!.ticket)).toEqual([200, 200]);
    return connection_id;
  };
  const records = () => w.table.rows("audit").filter((row) => row["browser"] !== undefined);
  const events = () => records().map((row) => row["browser"]);
  return { ...w, store, relay, access, chrome, register, local_browser_id, ask, asked, list, shown, openItem, send, open, close, extend, deliver, settle, link, drop, linked, records, events };
}

beforeEach(() => forgetLinkedForTest());

describe("つなぐ", () => {
  it("本人がつなぐと、フロント用と nd ランタイム用のチケットを 1 回だけ渡し、中継の両端が結べる", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    expect(await at.list()).toMatchObject([{ connection_id, purpose: PURPOSE, origins: [ORIGIN], state: "requested", local_browser_id: null, opened_at: null }]);
    const opened = await at.open(connection_id);
    expect(opened).toMatchObject({ ok: true, item: { connection_id, session_id: SES, origins: [ORIGIN], relay_url: RELAY_URL, ticket_expires_at: new Date(at.now.ms + EDITOR_TICKET_TTL_MS).toISOString(), link_expires_at: new Date(at.now.ms + EDITOR_LINK_TTL_MS).toISOString() } });
    expect(await at.settle()).toBe(true);
    const handed = await at.deliver();
    expect(handed).toEqual([{ session_id: SES, connection_id, relay_url: RELAY_URL, ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) }]);
    expect(await at.deliver()).toEqual([]);
    expect(await at.settle()).toBe(false);
    const tickets = [String(opened.item["ticket"]), handed[0]!.ticket] as const;
    expect(await at.link(...tickets)).toEqual([200, 200]);
    expect(await at.link(...tickets)).toEqual([401, 401]);
    expect(await at.shown(connection_id)).toMatchObject({ state: "open", local_browser_id: at.local_browser_id, opened_at: new Date(at.now.ms).toISOString() });
    // チケットは、どの表にも平文で残らない
    const stored = JSON.stringify([...at.store.rows.entries(), ...(["local", "users", "audit", "idempotency"] as const).flatMap((name) => at.table.rows(name))]);
    for (const ticket of tickets) expect(stored).not.toContain(ticket);
  });

  it("つないだ Chrome の、最後に使った日時を残す", async () => {
    const at = await setup();
    await at.open(await at.asked());
    expect((await at.read(human(OWNER), "local_browsers.list", { limit: 100 })).items).toMatchObject([{ last_used_at: new Date(at.now.ms).toISOString() }]);
  });

  it("本人以外には 404、委任には 403 を返し、一覧は空か 404 で、在ることも見せない", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    const item = await at.openItem(connection_id);
    for (const result of [await at.send(item, human(MEMBER)), await at.extend(connection_id, human(MEMBER)), await at.close(connection_id, "page", human(MEMBER))]) expect(result).toEqual(refusal(404, "not_found"));
    for (const result of [await at.send(item, delegation(OWNER)), await at.extend(connection_id, delegation(OWNER)), await at.close(connection_id, "page", delegation(OWNER))]) expect(result).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.list(human(MEMBER))).toEqual([]);
    expect(await at.read(delegation(OWNER), "browser_connections.list", TARGET)).toEqual(refusal(404, "not_found"));
    expect(at.relay.deleted).toEqual([]);
  });

  it("登録していない Chrome・削除した Chrome・ほかの人の Chrome ではつながらない", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    const theirs = await at.register((await extension()).publicKey, human(MEMBER));
    const refused = refusal(409, "local_browser_not_registered");
    expect(await at.open(connection_id, { local_browser_id: theirs })).toEqual(refused);
    await at.read(human(OWNER), "local_browsers.delete", { local_browser_id: at.local_browser_id });
    expect(await at.open(connection_id)).toEqual(refused);
    expect(at.store.rows.size).toBe(0);
  });

  it("登録した鍵と合わない署名を断る: 別の鍵・別のオリジン・別の接続・壊れた署名", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    const { challenge } = await at.openItem(connection_id);
    const signatures = [
      await (await extension()).sign(connection_id, challenge),
      await at.chrome.sign(connection_id, challenge, "https://fake.example.com"),
      await at.chrome.sign("bcn_01890a5d-ac96-774b-bcce-0000000000ff", challenge),
      "A".repeat(86),
    ];
    for (const signature of signatures) expect(await at.open(connection_id, { signature })).toEqual(refusal(409, "browser_signature_invalid"));
    expect(at.store.rows.size).toBe(0);
    expect(at.events()).toEqual([]);
  });

  it("使い終わった値と、その署名ではつながらない。並んだ 2 つの要求も片方だけが通る", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    const item = await at.openItem(connection_id);
    const results = await Promise.all([at.send(item), at.send(item)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await at.send(item)).toEqual(refusal(409, "browser_challenge_used"));
    await at.close(connection_id);
    expect(await at.send(item)).toEqual(refusal(409, "browser_challenge_used"));
  });

  it("止まったセッション・つながっていないマシン・外したチーム・中継の無い設置ではつながらない", async () => {
    const stopped = await setup();
    const first = await stopped.openItem(await stopped.asked());
    stopped.session({ state: "stopped" });
    expect(await stopped.send(first)).toEqual(refusal(409, "state_mismatch"));

    const offline = await setup();
    const second = await offline.openItem(await offline.asked());
    offline.machine(MCH, OWNER, { containers: "ready", last_heartbeat_at: "2026-01-01T00:00:00.000Z" });
    expect(await offline.send(second)).toEqual(refusal(409, "containers_unavailable"));

    const disabled = await setup();
    const third = await disabled.openItem(await disabled.asked());
    disabled.machine(MCH, OWNER, { containers: "ready", enabled_team_ids: [] });
    expect(await disabled.send(third)).toEqual(refusal(409, "team_not_enabled"));

    const bare = await setup({ hasRelay: false });
    expect(await bare.open(await bare.asked())).toEqual(refusal(409, "browser_relay_unavailable"));
  });

  it("つなぎ直すと、前の両端を切ってから新しいチケットを渡す", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    expect(await at.open(connection_id)).toMatchObject({ ok: true });
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
    expect(at.events()).toEqual(expect.arrayContaining([{ event: "disconnected", origins: [ORIGIN], reason: "replaced" }]));
  });
});

describe("フィーチャートグル local_browser が Off の間", () => {
  it.each(OPERATIONS.map((op) => op.name).filter((name) => name.startsWith("browser_connections.")))("%s を feature_disabled で断る", async (name) => {
    const at = await setup({ isOn: false });
    const connection = { ...TARGET, connection_id: "bcn_01890a5d-ac96-774b-bcce-000000000001" };
    const items: Record<string, object> = {
      "browser_connections.list": TARGET,
      "browser_connections.open": { ...connection, local_browser_id: at.local_browser_id, challenge: "a".repeat(43), signature: "a".repeat(86) },
      "browser_connections.extend": connection,
      "browser_connections.close": { ...connection, reason: "page" },
    };
    expect(await at.read(human(OWNER), name, items[name]!)).toEqual(refusal(404, "feature_disabled"));
  });

  it("nd ランタイムの頼みも断り、行を作らない", async () => {
    const at = await setup();
    expect(await at.ask([ORIGIN], false)).toEqual({ ok: false, status: 404, reason: "feature_disabled" });
    expect(await at.list()).toEqual([]);
  });
});

describe("AI の頼み", () => {
  it("頼んだだけではつながらず、頼み直しはオリジンを足すだけでカードを増やさない", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    expect(await at.asked(["http://localhost:3000", ORIGIN])).toBe(connection_id);
    expect(await at.list()).toMatchObject([{ state: "requested", origins: [ORIGIN, "http://localhost:3000"] }]);
    expect(await at.deliver()).toEqual([]);
    expect(at.store.rows.size).toBe(0);
  });

  it("つないだ後の頼みは同じ接続に足し、切れた後の頼みは新しい接続になる", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    expect(await at.asked(["https://docs.example.com"])).toBe(connection_id);
    expect(await at.shown(connection_id)).toMatchObject({ state: "open", origins: [ORIGIN, "https://docs.example.com"] });
    await at.drop();
    const next = await at.asked();
    expect(next).not.toBe(connection_id);
    expect(await at.shown(next)).toMatchObject({ state: "requested", origins: [ORIGIN] });
  });

  it("前の世代のセッションと、止まったセッションからは受けない。オリジンは 100 個まで", async () => {
    const at = await setup();
    const missing = { ok: false, status: 404, reason: "not_found" };
    expect(await at.ask([ORIGIN], true, { generation: 2 })).toEqual(missing);
    await at.ask(Array.from({ length: 100 }, (_, n) => `https://a${String(n)}.example.com`));
    expect(await at.ask()).toEqual({ ok: false, status: 409, reason: "browser_origins_limit" });
    at.session({ state: "stopped" });
    expect(await at.ask()).toEqual(missing);
  });
});

describe("切る", () => {
  it("本人が切ると中継の両方の接続が切れ、理由が残る。2 回目も同じ結果で、記録は増えない", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    const closed = { ok: true, item: { connection_id } };
    expect(await at.close(connection_id, "banner")).toEqual(closed);
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "banner" });
    expect(await at.close(connection_id)).toEqual(closed);
    expect(at.events()).toEqual([
      { event: "connected", origins: [ORIGIN], reason: null },
      { event: "disconnected", origins: [ORIGIN], reason: "banner" },
    ]);
    expect(await at.extend(connection_id)).toEqual(refusal(409, "browser_connection_closed"));
  });

  it("つなぐ前に断った頼みは閉じ、つないだ・切った記録を残さない", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    await at.close(connection_id, "refused");
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "refused" });
    expect(at.events()).toEqual([]);
  });

  const machineDelete = async (at: Awaited<ReturnType<typeof setup>>) => {
    const handler = machinesDeleteHandler({ editors: at.access });
    await handler({ machine_id: MCH, removal_kind: "uninstalled" }, { principal: human(OWNER), db: at.db, clock: at.clock } as unknown as Parameters<typeof handler>[1]);
  };
  it.each<[string, string, (at: Awaited<ReturnType<typeof setup>>) => Promise<unknown>]>([
    ["セッションの停止", "session", (at) => at.read(human(OWNER), "session_containers.stop", TARGET)],
    ["セッションの削除", "session", (at) => at.read(human(OWNER), "session_containers.delete", TARGET)],
    [
      "nd ランタイムが知らせた停止",
      "session",
      (at) => {
        at.session({ instruction: "stop", state: "stopping", step: "stop" });
        return sessionReportsCreate(at.db, MCH, [{ session_id: SES as Id<"ses">, generation: 1, kind: "stopped" } as SessionReport], at.now.ms, at.access);
      },
    ],
    [
      "席を外れる",
      "team",
      async (at) => {
        await at.unseat(TEAM, OWNER);
        await containersHeartbeat(at.db, { machineId: MCH, userId: OWNER }, [{ session_id: SES as Id<"ses">, state: "running" }], at.now.ms, at.access);
      },
    ],
    ["使用するチームから外す", "team", (at) => at.read(human(OWNER), "machine_teams.update", { machine_id: MCH, team_id: TEAM, use: "off_keep" })],
    ["サインアウト", "sign_out", (at) => closeLoginLinks({ access: at.access, db: at.db, nowMs: at.now.ms }, OWNER, { cognitoSub: `sub-${OWNER}`, sessionId: "session-1" })],
    ["マシンの登録の解除", "machine", machineDelete],
    ["Chrome の登録の削除", "browser", (at) => at.read(human(OWNER), "local_browsers.delete", { local_browser_id: at.local_browser_id })],
  ])("%s で両方の接続を切り、本人の操作の記録に理由を残す", async (_name, reason, cut) => {
    const at = await setup();
    const connection_id = await at.linked();
    await cut(at);
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
    const last = at.records().find((row) => (row["browser"] as { event: string }).event === "disconnected");
    expect(last).toMatchObject({ pk: `USER#${OWNER}`, operation: "browser_connections.close", browser: { origins: [ORIGIN], reason } });
    expect(last?.["target_ids"]).toEqual(expect.arrayContaining([SES, connection_id]));
  });

  it("操作の記録を書けない定期ジョブからも、マシンのすべての接続を切る", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    const row = at.table.rows("local").find((found) => found["connection_id"] === connection_id)!;
    const other = { connection_id: "bcn_01890a5d-ac96-774b-bcce-0000000000aa", editor_id: "edt_01890a5d-ac96-774b-bcce-0000000000aa" } as const;
    at.table.seed("local", { ...row, sk: `BROWSER#${other.connection_id}`, connection_id: other.connection_id, link: { ...(row["link"] as object), editor_id: other.editor_id } } as never);
    await at.store.create({ editorId: other.editor_id as never, hashes: { browser: "h".repeat(43) }, ticketExpiresAtMs: at.now.ms + EDITOR_TICKET_TTL_MS, linkExpiresAtMs: at.now.ms + EDITOR_LINK_TTL_MS });
    const db = { ...at.db, transactWrite: () => Promise.reject(new Error("AccessDenied")) };
    expect(await closeLinks({ access: at.access, db, nowMs: at.now.ms }, MCH, () => true, "machine")).toBe(2);
    expect(await at.store.editor((row["link"] as { editor_id: never }).editor_id)).toBeNull();
    expect(await at.store.editor(other.editor_id as never)).toBeNull();
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
  });

  it("別のサインインのサインアウトと、別の Chrome の削除では切らない", async () => {
    const at = await setup();
    await at.linked();
    const other = await at.register((await extension()).publicKey);
    await closeLoginLinks({ access: at.access, db: at.db, nowMs: at.now.ms }, OWNER, { cognitoSub: `sub-${OWNER}`, sessionId: "session-2" });
    await at.read(human(OWNER), "local_browsers.delete", { local_browser_id: other });
    expect(at.relay.deleted).toEqual([]);
  });
});

describe("期限", () => {
  const ends = async (at: Awaited<ReturnType<typeof setup>>, connection_id: string, end_reason: string) => {
    // 一覧は、ハートビートの前から切れたと出す
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason });
    expect(await at.extend(connection_id)).toEqual(refusal(409, "browser_connection_closed"));
    expect(await at.settle()).toBe(false);
    expect(at.events()).toEqual(expect.arrayContaining([{ event: "disconnected", origins: [ORIGIN], reason: end_reason }]));
  };

  it("延ばさないまま 15 分たつと切る", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    at.now.ms += EDITOR_LINK_TTL_MS - 1;
    await at.settle();
    expect(at.relay.deleted).toEqual([]);
    at.now.ms += 1;
    await ends(at, connection_id, "idle");
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
  });

  it("延ばし続けても、つないでから 8 時間で切る。最後の延長も 8 時間より先へは延びない", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    const until = at.now.ms + BROWSER_CONNECTION_MAX_MS;
    while (at.now.ms + EDITOR_LINK_TTL_MS < until) {
      at.now.ms += 10 * 60_000;
      expect(await at.extend(connection_id)).toEqual({ ok: true, item: { connection_id, link_expires_at: new Date(Math.min(at.now.ms + EDITOR_LINK_TTL_MS, until)).toISOString() } });
    }
    at.now.ms = until;
    await ends(at, connection_id, "max_duration");
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
  });

  it("中継が切れただけのつなぎ直しでは、8 時間を数え直さない。本人が切った後は数え直す", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    const openedAt = new Date(at.now.ms).toISOString();
    at.now.ms += 60_000;
    await at.drop();
    await ends(at, connection_id, "lost");
    await at.linked(connection_id);
    expect(await at.shown(connection_id)).toMatchObject({ state: "open", opened_at: openedAt });
    await at.close(connection_id);
    await at.open(connection_id);
    expect(await at.shown(connection_id)).toMatchObject({ opened_at: new Date(at.now.ms).toISOString() });
  });

  it("nd ランタイムが 60 秒のうちに受け取らなければ、渡さずに切る", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    await at.open(connection_id);
    at.now.ms += EDITOR_TICKET_TTL_MS;
    expect(await at.deliver()).toEqual([]);
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "unreachable" });
  });
});

describe("エンドポイント machine", () => {
  const CREATE = "/v1/machine/browser_connections/create";
  const environment = async () => {
    const lines: string[] = [];
    const store = fakeEditorStore();
    const editors: EditorAccess = { store, relay: machineSide.fakeConnections(), relayUrl: RELAY_URL };
    const e = await machineSide.newEnv({ local: { flags: { isOn: async () => true }, editors }, logSink: (line) => lines.push(line) });
    const at = new Date(machineSide.NOW).toISOString();
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: machineSide.MCH, session_id: SES, project_id: "prj_01890a5d-ac96-774b-bcce-000000000001", team_id: TEAM, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: at, updated_at: at } as SessionContainerRow));
    // 席が無いと、最初のハートビートがセッションを止める
    e.table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: machineSide.OWNER, role: "member", added_at: at } as never));
    let { token, nonce } = await machineSide.register(e);
    const post = async (path: string, body: unknown) => {
      const response = await machineSide.send(e, { path, token, nonce, body });
      nonce = machineSide.serverNonceOf(response) || nonce;
      const parsed = machineSide.bodyOf(response);
      if (typeof parsed["token"] === "string") token = parsed["token"];
      return { status: response.statusCode, body: parsed };
    };
    return { e, lines, post };
  };

  it("頼みを受けて接続の ID を返し、操作の記録にはオリジンだけを、ログにはどちらも残さない", async () => {
    const { e, lines, post } = await environment();
    const answer = await post(CREATE, { session_id: SES, generation: 1, purpose: PURPOSE, origins: [ORIGIN] });
    expect(answer).toMatchObject({ status: 200, body: { connection_id: expect.stringMatching(/^bcn_/) } });
    const [record] = e.table.rows("audit").filter((row) => row["operation"] === "machine.browser_connections.create");
    expect(record).toMatchObject({ browser: { event: "requested", origins: [ORIGIN], reason: null } });
    expect(record?.["target_ids"]).toEqual(expect.arrayContaining([SES, answer.body["connection_id"]]));
    expect(JSON.stringify(record)).not.toContain(PURPOSE);
    expect(lines.join("\n")).toContain(String(answer.body["connection_id"]));
    for (const secret of [PURPOSE, ORIGIN]) expect(lines.join("\n")).not.toContain(secret);
  });

  it.each([
    ["ページの URL", { origins: [`${ORIGIN}/users/1?token=x`] }],
    ["命令", { command: "Page.navigate" }],
    ["開発者モードの申告", { developer: true }],
  ])("頼みに%sを入れさせず、何も残さない", async (_name, over) => {
    const { e, post } = await environment();
    expect(await post(CREATE, { session_id: SES, generation: 1, purpose: PURPOSE, origins: [ORIGIN], ...over })).toMatchObject({ status: 400, body: { reason: "body_invalid" } });
    expect(e.table.rows("audit").filter((row) => row["operation"] === "machine.browser_connections.create")).toEqual([]);
  });

  it("接続の指示は、受け取れると知らせた nd ランタイムにだけ載せる", async () => {
    const { post } = await environment();
    expect((await post("/v1/machine/session_instructions/list", {})).body).not.toHaveProperty("browsers");
    expect((await post("/v1/machine/session_instructions/list", { browsers: true })).body).toMatchObject({ browsers: [] });
  });
});

describe("操作の記録とログ", () => {
  it("つないだ・切った行に、接続とセッションとオリジンと理由だけを残し、目的の文・値・署名・チケットを残さない", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    const item = await at.openItem(connection_id);
    const opened = await at.send(item);
    await at.close(connection_id, "icon");
    expect(at.records()).toMatchObject([
      { pk: `USER#${OWNER}`, operation: "browser_connections.open", browser: { event: "connected", origins: [ORIGIN], reason: null } },
      { pk: `USER#${OWNER}`, operation: "browser_connections.close", browser: { event: "disconnected", origins: [ORIGIN], reason: "icon" } },
    ]);
    for (const record of at.records()) expect(record["target_ids"]).toEqual(expect.arrayContaining([SES, connection_id]));
    const audits = JSON.stringify(at.table.rows("audit"));
    for (const hidden of [PURPOSE, item.challenge, item.signature, String(opened.item["ticket"])]) expect(audits).not.toContain(hidden);
  });
});

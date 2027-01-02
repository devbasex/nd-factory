import { connectionSignatureText } from "@nd-factory/contracts/browser-extension";
import { BROWSER_CONNECTIONS_MAX, browserConnectionsCreateRequest, type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type LocalSessionRow, type MachineRow, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { BROWSER_CONNECTION_PREFIX, browserConnectionCodec, type BrowserConnectionRow } from "@nd-factory/contracts/rows/local/browser-connections";
import { developerModeCodec, developerModeKey, globalFlagCodec, saasOwnerCodec, saasOwnerKey, saasOwnerMarkCodec } from "@nd-factory/contracts/rows/saas";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { mfaConfirmationCodec, mfaConfirmationKey, mfaMethodCodec, mfaPhoneRequestCodec, mfaPhoneRequestKey, mfaSummaryCodec } from "@nd-factory/contracts/rows/mfa";
import { loginCodec, loginSubjectCodec } from "@nd-factory/contracts/rows/users";
import { createClock } from "@nd-factory/core/clock";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { EDITOR_PROTOCOL, EDITOR_TICKET_HEADER, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { EDITOR_LINK_TTL_MS, EDITOR_TICKET_TTL_MS } from "@nd-factory/core/editor-tickets";
import { beforeEach, describe, expect, it } from "vitest";
import { createEditorRelayHandler } from "../../src/entries/editor-relay-fn.ts";
import { forgetLinkedForTest } from "../../src/modules/editors/relay.ts";
import { browserConnectionsCreate, browserConnectionStatus, browserInstructions, settleBrowserConnections } from "../../src/modules/local/browser-connections.ts";
import { containersHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { type EditorAccess, editorInstructions } from "../../src/modules/local/editors.ts";
import { closeLinks, withDeveloperLinksClosed } from "../../src/modules/local/relay-links.ts";
import { FLAG_CACHE_MS } from "../../src/modules/saas/flags.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { fakePasskey } from "./fake-passkey.ts";
import * as machineSide from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, mission, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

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

async function setup({ isOn = true, hasRelay = true, canReadConnections = true } = {}) {
  const store = fakeEditorStore();
  const relay = machineSide.fakeConnections();
  const access: EditorAccess = { store, relay, relayUrl: RELAY_URL };
  const w = world(hasRelay ? { editors: access } : {});
  if (!canReadConnections) {
    const { query } = w.db;
    const refusing: typeof query = async (table, key, opts) => {
      if (key.sort?.op === "begins_with" && key.sort.value === BROWSER_CONNECTION_PREFIX) throw new Error("接続の行を読めない");
      return query(table, key, opts);
    };
    Object.assign(w.db, { query: refusing });
  }
  w.table.seed("saas", writeRow(globalFlagCodec, { ...FLAG_ON, on: isOn }));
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
  const status = (readsFinished = true) => browserConnectionStatus({ flags: { isOn: async () => true }, editors: access }, w.db, machineRow(), SES, w.now.ms, readsFinished);
  /** 操作の無い間に nd ランタイムが流す、中身の無い通 */
  const keepAlive = () => relayHandler({ headers: {}, body: "d1.1.0:QUJD", requestContext: context("$default", "runtime-conn=") });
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
  return { ...w, store, relay, access, chrome, register, local_browser_id, ask, asked, list, shown, openItem, send, open, close, extend, deliver, settle, link, drop, keepAlive, status, linked, records, events };
}

type At = Awaited<ReturnType<typeof setup>>;
const OTHER_SIGN_IN = { ...human(OWNER), sessionId: "session-2" } as Who;

/** つないだサインインのログインの連携を、同じログインの別のサインインから解除する */
async function unlinkLogin(at: At) {
  const boundAt = "2026-12-01T00:00:00.000Z";
  const login = { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, idp: "google", subject: OWNER, cognito_sub: `sub-${OWNER}`, bound_auth_time: boundAt } as const;
  at.table.seed("users", writeRow(loginCodec, { ...login, linked_at: boundAt, email_verified: true }));
  at.table.seed("users", writeRow(loginSubjectCodec, login));
  at.table.seed("users", { ...at.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })!, login_count: 2 });
  return at.call(OTHER_SIGN_IN, "logins.delete", { idp: login.idp, subject: login.subject, bound_auth_time: login.bound_auth_time });
}

// エディターと同じ、切る条件: 名前・切れた理由・起こす操作
const SHARED_CUTS: [string, string, (at: At) => Promise<unknown>][] = [
  ["サインアウト", "sign_out", (at) => at.read(human(OWNER), "sessions.delete", {})],
  ["ログインの連携の解除", "sign_out", unlinkLogin],
  ["セッションの停止", "session", (at) => at.read(human(OWNER), "session_containers.stop", TARGET)],
  ["セッションの削除", "session", (at) => at.read(human(OWNER), "session_containers.delete", TARGET)],
  ["使用するチームから外す", "team", (at) => at.read(human(OWNER), "machine_teams.update", { machine_id: MCH, team_id: TEAM, use: "off_keep" })],
  ["マシンの登録の解除", "machine", (at) => at.call(human(OWNER), "machines.delete", { machine_id: MCH, removal_kind: "no_longer_used" })],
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
      return containersHeartbeat(at.db, { machineId: MCH, userId: OWNER }, [{ session_id: SES as Id<"ses">, state: "running" }], at.now.ms, at.access);
    },
  ],
];
const deleteChrome = (at: At) => at.read(human(OWNER), "local_browsers.delete", { local_browser_id: at.local_browser_id });
const CUTS = [...SHARED_CUTS, ["Chrome の登録の削除", "browser", deleteChrome] as (typeof SHARED_CUTS)[number]];

beforeEach(() => forgetLinkedForTest());

describe("ほかの端末から Chrome を選ぶ", () => {
  /** フロントを開いている Chrome と、選ぶ・知らせる操作 */
  async function choosing() {
    const at = await setup();
    const connection_id = await at.asked();
    const report = (local_browser_id = at.local_browser_id, state = "ready") => at.read(human(OWNER), "local_browsers.report", { local_browser_id, state });
    await report();
    const choose = (over: object = {}, who: Parameters<typeof at.read>[0] = human(OWNER)) => at.read(who, "browser_connections.choose", { ...TARGET, connection_id, local_browser_id: at.local_browser_id, ...over });
    const chosen = async (local_browser_id?: string) => (await report(local_browser_id)).item["chosen"];
    const chrome = async (id = at.local_browser_id) => (await at.read(human(OWNER), "local_browsers.list", { limit: 100 })).items.find((row) => row["local_browser_id"] === id);
    return { ...at, connection_id, report, choose, chosen, chromeRow: chrome };
  }

  it("選んだ接続が、選んだ Chrome の次の知らせにだけ届き、その Chrome が署名してつなぐ。選んだだけではつながらない", async () => {
    const at = await choosing();
    const other = await at.register((await extension()).publicKey);
    expect(await at.choose()).toMatchObject({ ok: true, item: { connection_id: at.connection_id, local_browser_id: at.local_browser_id } });
    expect(await at.shown(at.connection_id)).toMatchObject({ state: "requested", local_browser_id: null });
    expect([at.store.rows.size, await at.deliver()]).toEqual([0, []]);
    expect(await at.chromeRow()).toMatchObject({ chosen_connection_id: at.connection_id });
    expect(await at.chosen(other)).toBeNull();
    expect(await at.chosen()).toEqual({ ...TARGET, connection_id: at.connection_id });
    // 選ばれても、登録した鍵の署名が無ければつながらない
    expect(await at.open(at.connection_id, { signature: "A".repeat(86) })).toEqual(refusal(409, "browser_signature_invalid"));
    expect(await at.open(at.connection_id)).toMatchObject({ ok: true });
  });

  it.each(["in_use", "not_allowed"])("選べない状態（%s）の Chrome は断り、選んだ後にその状態になれば渡さない", async (state) => {
    const at = await choosing();
    await at.choose();
    expect((await at.report(at.local_browser_id, state)).item["chosen"]).toBeNull();
    at.now.ms += 60_000;
    await at.report(at.local_browser_id, state);
    expect(await at.choose()).toEqual(refusal(409, "local_browser_not_open"));
    expect(await at.chosen()).toBeNull();
  });

  it("フロントを開いていない Chrome と、一度も開いていない Chrome は選べない", async () => {
    const at = await choosing();
    const other = await at.register((await extension()).publicKey);
    expect(await at.choose({ local_browser_id: other })).toEqual(refusal(409, "local_browser_not_open"));
    at.now.ms += 50_000;
    expect(await at.choose()).toEqual(refusal(409, "local_browser_not_open"));
  });

  it("ほかの人の Chrome と、削除した Chrome は選べない", async () => {
    const at = await choosing();
    const theirs = await at.register((await extension()).publicKey, human(MEMBER));
    await at.read(human(MEMBER), "local_browsers.report", { local_browser_id: theirs, state: "ready" });
    expect(await at.choose({ local_browser_id: theirs })).toEqual(refusal(409, "local_browser_not_registered"));
    await deleteChrome(at);
    expect(await at.choose()).toEqual(refusal(409, "local_browser_not_registered"));
  });

  it("本人以外には 404、委任には 403 を返し、何も選ばれない", async () => {
    const at = await choosing();
    expect(await at.choose({}, human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await at.choose({}, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.chosen()).toBeNull();
  });

  it("つながったか終わった頼みは選べない", async () => {
    const at = await choosing();
    await at.open(at.connection_id);
    expect(await at.choose()).toEqual(refusal(409, "browser_connection_closed"));
    await at.close(at.connection_id);
    expect(await at.choose()).toEqual(refusal(409, "browser_connection_closed"));
  });

  it("選び直すと前の Chrome には渡さず、60 秒たつと、選んだことは無くなる", async () => {
    const at = await choosing();
    const other = await at.register((await extension()).publicKey);
    await at.report(other);
    await at.choose();
    await at.choose({ local_browser_id: other });
    expect(await at.chosen()).toBeNull();
    at.now.ms += 30_000;
    expect(await at.chosen(other)).toMatchObject({ connection_id: at.connection_id });
    at.now.ms += 30_000;
    expect(await at.chromeRow(other)).toMatchObject({ presence: "ready", chosen_connection_id: null });
    expect(await at.chosen(other)).toBeNull();
  });
});

describe("つなぐ", () => {
  it("ミッションの証明でも、本人と同じに読み、つなぎ、延ばし、切れる。本人のサインアウトでは切れない", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    const ai = mission(OWNER);
    expect(await at.list(ai)).toEqual(await at.list());
    expect(await at.read(ai, "browser_connections.get_session", TARGET)).toEqual(await at.read(human(OWNER), "browser_connections.get_session", TARGET));
    expect(await at.send(await at.openItem(connection_id), ai)).toMatchObject({ ok: true, item: { connection_id } });
    await at.read(human(OWNER), "sessions.delete", {});
    expect(await at.shown(connection_id)).toMatchObject({ state: "open" });
    expect(await at.extend(connection_id, ai)).toMatchObject({ ok: true });
    expect(await at.close(connection_id, "page", ai)).toMatchObject({ ok: true });
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed" });
  });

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
    expect(at.events()).toEqual(expect.arrayContaining([{ event: "disconnected", origins: [ORIGIN], reason: "replaced", developer_mode: false }]));
  });
});

describe("つなぐ相手のセッションの名前", () => {
  const nameOf = (at: At, who: Parameters<At["read"]>[0] = human(OWNER), over: object = {}) => at.read(who, "browser_connections.get_session", { ...TARGET, ...over });

  it("AI の頼みがまだ無くても、セッションが止まっていても、名前だけを返す", async () => {
    const at = await setup();
    at.session({ name: "ログインの改善" });
    expect(await at.list()).toEqual([]);
    expect(await nameOf(at)).toEqual({ ok: true, item: { session_id: SES, name: "ログインの改善" } });
    at.session({ name: "ログインの改善", state: "stopped" });
    expect(await nameOf(at)).toMatchObject({ ok: true, item: { name: "ログインの改善" } });
  });

  it("名前がまだ付いていなければ null を返す", async () => {
    const at = await setup();
    at.session({ name: undefined });
    expect(await nameOf(at)).toEqual({ ok: true, item: { session_id: SES, name: null } });
  });

  it("同じチームの人と委任には、無いセッションと同じ 404 を返す", async () => {
    const at = await setup();
    at.session({ name: "ログインの改善" });
    const missing = await nameOf(at, human(OWNER), { session_id: "ses_01890a5d-ac96-774b-bcce-0000000000ff" });
    expect(missing).toEqual(refusal(404, "not_found"));
    for (const who of [human(MEMBER), delegation(OWNER)]) expect(await nameOf(at, who)).toEqual(missing);
  });
});

const MODES_UPDATE = "saas_developer_modes.update";
const seedMode = (at: At, user_id: string = OWNER, project_id: string = PRJ) => at.table.seed("saas", writeRow(developerModeCodec, { schema_version: 1, incarnation: INC, user_id, project_id, added_at: "2026-12-01T00:00:00.000Z" }));
/** OWNER と OUTSIDER を SaaS オーナーにする */
function seedOwners(at: At) {
  for (const user_id of [OWNER, OUTSIDER]) at.table.seed("saas", writeRow(saasOwnerCodec, { schema_version: 1, incarnation: INC, user_id, added_at: "2026-12-01T00:00:00.000Z" }));
  at.table.seed("saas", writeRow(saasOwnerMarkCodec, { schema_version: 1, version: 1, incarnation: INC, owners: 2, assigned_at: "2026-12-01T00:00:00.000Z" }));
}
const dropRow = (at: At, table: "saas" | "projects", key: { readonly pk: string; readonly sk: string | null }) => at.db.transactWrite([{ op: "delete", table, key, condition: { kind: "exists", path: "pk" } } as never]);
/** OWNER が PRJ に開発者モードを入れた所から始める */
async function developer() {
  const at = await setup();
  seedOwners(at);
  seedMode(at);
  const isDeveloper = (connection_id: string) => at.table.rows("local").find((row) => row["connection_id"] === connection_id)?.["developer_mode"];
  return { ...at, isDeveloper };
}

describe("開発者モードの判定", () => {
  it("SaaS オーナー本人が入れたプロジェクトの自分のセッションでは、つなぐ・延ばす答えと、接続の行と、つないだ・切った記録が開発者モードになる", async () => {
    const at = await developer();
    const connection_id = await at.asked();
    expect(await at.shown(connection_id)).toMatchObject({ state: "requested", developer_mode: true });
    expect((await at.open(connection_id)).item).toMatchObject({ developer_mode: true });
    expect(await at.shown(connection_id)).toMatchObject({ state: "open", developer_mode: true });
    expect((await at.extend(connection_id)).item).toMatchObject({ developer_mode: true });
    expect(at.isDeveloper(connection_id)).toBe(true);
    await at.close(connection_id);
    // 切れた後の案内に使うので、切れた行にも残る
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", developer_mode: true });
    expect(at.events()).toMatchObject([{ event: "connected", developer_mode: true }, { event: "disconnected", developer_mode: true }]);
  });

  it.each<[string, (at: At) => unknown]>([
    ["SaaS オーナーでない人（行だけが残る）", (at) => (seedMode(at), dropRow(at, "saas", saasOwnerKey({ user_id: OWNER })))],
    ["入れていないプロジェクト", (at) => seedMode(at, OWNER, OTHER_PRJ)],
    ["別の SaaS オーナーが入れたプロジェクト", (at) => (at.seat(TEAM, OUTSIDER, "member"), seedMode(at, OUTSIDER))],
  ])("%s のセッションでは、開発者モードにならない", async (_name, seed) => {
    const at = await setup();
    seedOwners(at);
    await seed(at);
    const connection_id = await at.asked();
    expect(await at.shown(connection_id)).toMatchObject({ developer_mode: false });
    expect((await at.open(connection_id)).item).toMatchObject({ developer_mode: false });
    expect(await at.shown(connection_id)).toMatchObject({ developer_mode: false });
    expect((await at.extend(connection_id)).item).toMatchObject({ developer_mode: false });
    await at.close(connection_id);
    expect(at.events()).toMatchObject([{ event: "connected", developer_mode: false }, { event: "disconnected", developer_mode: false }]);
  });

  it("ほかのメンバーと委任への断り方は、開発者モードを入れていないときと同じになる", async () => {
    const answers = async (at: At) => {
      const connection_id = await at.asked();
      const item = await at.openItem(connection_id);
      return Promise.all([human(MEMBER), delegation(OWNER)].flatMap((who) => [at.send(item, who), at.extend(connection_id, who)]));
    };
    const refused = await answers(await developer());
    expect(refused.map((r) => r.status)).toEqual([404, 404, 403, 403]);
    expect(refused).toEqual(await answers(await setup()));
  });

  it("コンテナの頼みに開発者モードの申告を足しても受けず、開発者モードにならない", async () => {
    const claim = { developer_mode: true };
    expect(browserConnectionsCreateRequest.safeParse({ session_id: SES, generation: 1, purpose: PURPOSE, origins: [ORIGIN] }).success).toBe(true);
    expect(browserConnectionsCreateRequest.safeParse({ session_id: SES, generation: 1, purpose: PURPOSE, origins: [ORIGIN], ...claim }).success).toBe(false);
    const at = await setup();
    const asked = await at.ask([ORIGIN], true, claim);
    if (!asked.ok) throw new Error(asked.reason);
    expect((await at.open(asked.connectionId)).item).toMatchObject({ developer_mode: false });
  });

  it("つないだ後に入れると、次に延ばしたときから開発者モードになる", async () => {
    const at = await setup();
    seedOwners(at);
    const connection_id = await at.linked();
    expect(await at.read(human(OWNER), MODES_UPDATE, { project_id: PRJ, on: true })).toMatchObject({ ok: true });
    expect((await at.extend(connection_id)).item).toMatchObject({ developer_mode: true });
    await at.read(human(OWNER), MODES_UPDATE, { project_id: PRJ, on: false });
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
  });

  it("判定した後、つなぐのが確定する前に切られたら、開発者モードでない接続になる", async () => {
    const at = await developer();
    const item = await at.openItem(await at.asked());
    const { transactWrite } = at.db;
    Object.assign(at.db, {
      transactWrite: async (items: Parameters<typeof transactWrite>[0]) => {
        Object.assign(at.db, { transactWrite });
        expect(await at.read(human(OWNER), MODES_UPDATE, { project_id: PRJ, on: false })).toMatchObject({ ok: true });
        return transactWrite(items);
      },
    });
    expect((await at.send(item)).item).toMatchObject({ developer_mode: false });
    expect(at.isDeveloper(item.connection_id)).toBe(false);
  });
});

describe("開発者モードの承認の決まりを会話へ送る", () => {
  const seedConversations = (at: At) => {
    for (const role of ["organizer", "butler"] as const) {
      const row = { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: `${role}-1`, name: "", role, started_at: "2026-12-01T00:00:00.000Z", files: {}, next_seq: 1, expire_at: 4_102_444_800 };
      at.table.seed("local", writeRow(localSessionCodec, row as unknown as LocalSessionRow));
    }
  };
  const told = (at: At) => at.table.rows("local").filter((row) => String(row["sk"]).startsWith("INPUT#"));
  const RULE = { container_id: SES, question_id: null, origin: "ask_conversation", state: "pending", answers: [expect.stringMatching(/承認.*リリース.*共通原則が人の承認を求める操作は、利用者が会話で名指しして頼んだときだけ押してください/)] };

  it("つながると、オーガナイザーとバトラーの会話へ 1 回だけ送る。延ばしても、自動でつなぎ直しても送り直さず、切ってからつなぐと送る", async () => {
    const at = await developer();
    seedConversations(at);
    const connection_id = await at.asked();
    expect(told(at)).toEqual([]);
    await at.open(connection_id);
    expect(told(at).map((row) => row["session_id"]).sort()).toEqual(["butler-1", "organizer-1"]);
    for (const row of told(at)) expect(row).toMatchObject(RULE);
    expect((await at.extend(connection_id)).ok).toBe(true);
    expect((await at.open(connection_id, { resume: true })).ok).toBe(true);
    expect(told(at)).toHaveLength(2);
    await at.close(connection_id);
    await at.open(await at.asked());
    expect(told(at)).toHaveLength(4);
  });

  it("つないだときに会話が無ければ、次に延ばしたときに送る", async () => {
    const at = await developer();
    const connection_id = await at.asked();
    await at.open(connection_id);
    expect(told(at)).toEqual([]);
    seedConversations(at);
    await at.extend(connection_id);
    await at.extend(connection_id);
    expect(told(at)).toHaveLength(2);
  });

  it("つないだ後に開発者モードを入れると、延ばしたときに送る", async () => {
    const at = await setup();
    seedOwners(at);
    seedConversations(at);
    const connection_id = await at.asked();
    await at.open(connection_id);
    await at.extend(connection_id);
    expect(told(at)).toEqual([]);
    seedMode(at);
    await at.extend(connection_id);
    expect(told(at)).toHaveLength(2);
  });

  it("承認を断るミッションのセッションには送らない", async () => {
    const at = await developer();
    at.session({ consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-000000000031", web: true, mission: true } } as Partial<SessionContainerRow>);
    seedConversations(at);
    const connection_id = await at.asked();
    expect((await at.open(connection_id)).ok).toBe(true);
    expect((await at.extend(connection_id)).ok).toBe(true);
    expect(told(at)).toEqual([]);
  });
});

// 開発者モードの条件が外れる操作
const seatVersion = (at: At, user_id: string) => at.table.row("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${user_id}` })?.["version"];
const projectVersion = (at: At) => at.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" })?.["version"];
const HIDES: [string, (at: At) => Promise<unknown>][] = [
  ["席を外される", (at) => (at.seat(TEAM, MEMBER, "owner"), at.read(human(MEMBER), "seats.delete", { team_id: TEAM, user_id: OWNER, version: seatVersion(at, OWNER) }))],
  ["自分で席を外れる", (at) => (at.seat(TEAM, MEMBER, "owner"), at.read(human(OWNER), "seats.leave", { team_id: TEAM }))],
  ["プロジェクトを永久にアーカイブする", (at) => (at.session({ state: "stopped" }), at.read(human(OWNER), "projects.archive", { project_id: PRJ, version: projectVersion(at) }))],
  [
    "プロジェクトを席の無いチームへ移す",
    async (at) => {
      at.session({ state: "stopped" });
      at.seat(OTHER_TEAM, OWNER, "member");
      const { item } = await at.call(human(OWNER), "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: projectVersion(at) });
      await at.unseat(OTHER_TEAM, OWNER);
      return at.read(human(OUTSIDER), "project_transfers.accept", { transfer_id: item["transfer_id"], team_id: OTHER_TEAM, version: projectVersion(at) });
    },
  ],
];
const REVOKES: typeof HIDES = [
  ["開発者モードを切る", (at) => at.read(human(OWNER), MODES_UPDATE, { project_id: PRJ, on: false })],
  ["SaaS オーナーを外す", (at) => at.read(human(OUTSIDER), "saas_owners.remove", { user_id: OWNER })],
];

describe("開発者モードの接続を切る", () => {
  it.each([...REVOKES, ...HIDES])("%s と、中継の両方の接続が切れ、自動ではつなぎ直せず、開発者モードだった記録が残る", async (_name, end) => {
    const at = await developer();
    const connection_id = await at.linked();
    expect(await end(at)).toMatchObject({ ok: true });
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "developer" });
    expect(at.events().at(-1)).toMatchObject({ event: "disconnected", reason: "developer", developer_mode: true });
    expect(await at.open(connection_id, { resume: true })).toMatchObject({ ok: false });
    // コンテナの AI には、本人が切ったのと同じに返す
    expect((await at.status())?.ended).toMatchObject({ reason: "page" });
  });

  it.each(HIDES)("%s 後は、開発者モードの行が残っていても、開発者モードの接続を開けない", async (_name, end) => {
    const at = await developer();
    await end(at);
    at.session();
    expect(at.table.row("saas", developerModeKey({ user_id: OWNER, project_id: PRJ }) as { pk: string; sk: string })).toBeDefined();
    expect(await at.open(await at.asked())).toEqual(refusal(404, "not_found"));
    expect(at.events()).toEqual([]);
  });

  it.each([...REVOKES, ...HIDES])("%s ときも、開発者モードでない接続は、この条件では切らない", async (_name, end) => {
    const at = await developer();
    await dropRow(at, "saas", developerModeKey({ user_id: OWNER, project_id: PRJ }));
    await at.linked();
    seedMode(at);
    expect(await end(at)).toMatchObject({ ok: true });
    expect(at.relay.deleted).toEqual([]);
  });

  it("ほかのプロジェクトの開発者モードを切っても、切らない", async () => {
    const at = await developer();
    at.seat(OTHER_TEAM, OWNER, "member");
    seedMode(at, OWNER, OTHER_PRJ);
    await at.linked();
    expect(await at.read(human(OWNER), MODES_UPDATE, { project_id: OTHER_PRJ, on: false })).toMatchObject({ ok: true });
    expect(at.relay.deleted).toEqual([]);
  });

  it("同じ PC の、開発者モードでないほかの接続は、開発者モードを切っても残る", async () => {
    const at = await developer();
    const connection_id = await at.linked();
    const row = at.table.rows("local").find((found) => found["connection_id"] === connection_id)!;
    const other = "bcn_01890a5d-ac96-774b-bcce-0000000000aa";
    at.table.seed("local", { ...row, sk: `BROWSER#${other}`, connection_id: other, developer_mode: false, link: { ...(row["link"] as object), editor_id: "edt_01890a5d-ac96-774b-bcce-0000000000aa" } } as never);
    await at.read(human(OWNER), MODES_UPDATE, { project_id: PRJ, on: false });
    const states = at.table.rows("local").filter((found) => String(found["sk"]).startsWith(BROWSER_CONNECTION_PREFIX)).map((found) => [found["connection_id"], found["state"]]);
    expect(Object.fromEntries(states)).toEqual({ [connection_id]: "closed", [other]: "open" });
  });

  it("切りそこねた接続は、延ばすときに切る", async () => {
    const at = await developer();
    const connection_id = await at.linked();
    await dropRow(at, "saas", developerModeKey({ user_id: OWNER, project_id: PRJ }));
    expect(await at.extend(connection_id)).toEqual(refusal(409, "browser_connection_closed"));
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "developer" });
  });

  // 本物の操作は上で通す。ここは、確定の後の続きが、条件を外し得る操作のどれにも付くことだけを見る
  it.each([MODES_UPDATE, "saas_owners.remove", "users.delete", "seats.delete", "seats.leave", "teams.delete", "project_transfers.accept", "projects.archive", "work_repositories.update", "work_repositories.delete"])("%s の確定の後に、外れた接続を切る", async (name) => {
    const at = await developer();
    await at.linked();
    await dropRow(at, "projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" });
    const done = async () => ({ result: { ok: true, item: {} } as const, writes: [] });
    const handlers = withDeveloperLinksClosed({ [name]: done }, (db) => ({ access: at.access, db, nowMs: at.now.ms }));
    const out = await handlers[name]!({ user_id: OWNER }, { db: at.db, principal: human(OWNER) } as never);
    expect(at.relay.deleted).toEqual([]);
    await out.afterCommit?.();
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
  });
});

describe("フィーチャートグル local_browser が Off の間", () => {
  it.each(OPERATIONS.map((op) => op.name).filter((name) => name.startsWith("browser_connections.")))("%s を feature_disabled で断る", async (name) => {
    const at = await setup({ isOn: false });
    // On の間に入れた開発者モードの行が残っていても、答えは変わらない
    seedOwners(at);
    seedMode(at);
    const connection = { ...TARGET, connection_id: "bcn_01890a5d-ac96-774b-bcce-000000000001" };
    const items: Record<string, object> = {
      "browser_connections.list": TARGET,
      "browser_connections.get_session": TARGET,
      "browser_connections.open": { ...connection, local_browser_id: at.local_browser_id, challenge: "a".repeat(43), signature: "a".repeat(86) },
      "browser_connections.choose": { ...connection, local_browser_id: at.local_browser_id },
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

  // 結果は、手元の Chrome の行を読めない（切る処理が何もできない）ときと比べる
  it.each(SHARED_CUTS)("%s の結果と操作の記録は変わらず、エディターも切れる", async (_name, _reason, cut) => {
    const run = async (canRead: boolean) => {
      forgetLinkedForTest();
      const at = await setup({ isOn: false, canReadConnections: canRead });
      at.machine(MCH, OWNER, { containers: "ready", runtime_features: ["editor"] });
      const opened = await at.read(human(OWNER), "session_editors.open", TARGET);
      const [handed] = await editorInstructions(at.access, at.db, at.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow, at.now.ms);
      expect(await at.link(String(opened.item["ticket"]), handed!.ticket)).toEqual([200, 200]);
      const result = await cut(at);
      expect([...at.relay.deleted].sort()).toEqual(BOTH);
      expect(at.records()).toEqual([]);
      return { result, audits: at.table.rows("audit").map((row) => [row["operation"], row["outcome"]]) };
    };
    const off = await run(true);
    expect(off).toEqual(await run(false));
    expect(off.result).not.toMatchObject({ ok: false });
  });

  it("Chrome の登録の削除は断り、何も切らない", async () => {
    const at = await setup({ isOn: false });
    expect(await deleteChrome(at)).toEqual(refusal(404, "feature_disabled"));
    expect(at.relay.deleted).toEqual([]);
  });

  it("つないだ後に Off にしても、サインアウトで切れる", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    at.table.seed("saas", writeRow(globalFlagCodec, { ...FLAG_ON, on: false }));
    at.now.ms += FLAG_CACHE_MS;
    expect(await at.extend(connection_id)).toEqual(refusal(404, "feature_disabled"));
    await at.read(human(OWNER), "sessions.delete", {});
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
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

  it("オリジンを挙げない頼みでもつなげ、後の頼みで足せる", async () => {
    const at = await setup();
    const connection_id = await at.linked(await at.asked([]));
    expect(await at.shown(connection_id)).toMatchObject({ state: "open", origins: [] });
    expect(await at.asked([ORIGIN])).toBe(connection_id);
    expect(await at.shown(connection_id)).toMatchObject({ state: "open", origins: [ORIGIN] });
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

  it("前の世代のセッションと、止まったセッションからは受けない", async () => {
    const at = await setup();
    const missing = { ok: false, status: 404, reason: "not_found" };
    expect(await at.ask([ORIGIN], true, { generation: 2 })).toEqual(missing);
    at.session({ state: "stopped" });
    expect(await at.ask()).toEqual(missing);
  });

  it("オリジンが 100 個を超えても断らず、古いものから外して、新しく頼まれたものを見せる", async () => {
    const at = await setup();
    const many = Array.from({ length: 100 }, (_, n) => `https://a${String(n)}.example.com`);
    const connection_id = await at.asked(many);
    expect(await at.asked([ORIGIN])).toBe(connection_id);
    expect((await at.shown(connection_id))?.["origins"]).toEqual([...many.slice(1), ORIGIN]);
  });

  it("上限で外したオリジンの数を返す。外したものをもう一度頼まれたら、二重に数えない（#4026）", async () => {
    const at = await setup();
    const many = Array.from({ length: 100 }, (_, n) => `https://a${String(n)}.example.com`);
    const connection_id = await at.asked(many);
    expect(await at.shown(connection_id)).not.toHaveProperty("origins_remaining");
    await at.asked([ORIGIN, "https://docs.example.com"]);
    expect(await at.shown(connection_id)).toMatchObject({ origins_remaining: 2 });
    // a0 が戻り、代わりに a2 が外れる。全部で 102 のまま
    await at.asked([many[0]!]);
    const row = await at.shown(connection_id);
    expect(row?.["origins"]).toEqual([...many.slice(3), ORIGIN, "https://docs.example.com", many[0]]);
    expect(row).toMatchObject({ origins_remaining: 2 });
  });

  it("1 回に渡すチケットの上限を超えた接続は、失わずに次の回に渡す（#4026）", async () => {
    const at = await setup();
    await at.open(await at.asked());
    const [first] = at.table.rows("local").filter((row) => String(row["sk"]).startsWith(BROWSER_CONNECTION_PREFIX)) as unknown as BrowserConnectionRow[];
    // 1 つのセッションに開いた接続は 1 つなので、上限を超える分は行を写して作る
    const more = Array.from({ length: BROWSER_CONNECTIONS_MAX + 1 }, (_, n) => ({ ...first!, connection_id: `bcn_${uuid(0xc000 + n)}`, link: { ...first!.link!, editor_id: `edt_${uuid(0xc000 + n)}` } }));
    for (const row of more) {
      at.table.seed("local", writeRow(browserConnectionCodec, row));
      const until = at.now.ms + EDITOR_LINK_TTL_MS;
      await at.store.create({ editorId: row.link.editor_id as Id<"edt">, hashes: {}, ticketExpiresAtMs: until, linkExpiresAtMs: until });
    }
    const turns = [await at.deliver(), await at.deliver(), await at.deliver()];
    expect(turns.map((turn) => turn.length)).toEqual([BROWSER_CONNECTIONS_MAX, 2, 0]);
    expect(turns.flat().map(({ connection_id }) => connection_id).sort()).toEqual([first!, ...more].map(({ connection_id }) => connection_id).sort());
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
      { event: "connected", origins: [ORIGIN], reason: null, developer_mode: false },
      { event: "disconnected", origins: [ORIGIN], reason: "banner", developer_mode: false },
    ]);
    expect(await at.extend(connection_id)).toEqual(refusal(409, "browser_connection_closed"));
  });

  it.each(["refused", "page", "icon", "banner"])("途切れたと書いた後に届いた本人の「切断」（%s）は、時刻を変えずに理由だけを替え、自動ではつなぎ直させない", async (reason) => {
    const at = await setup();
    const connection_id = await at.linked();
    await at.drop();
    await at.settle();
    const lost = await at.shown(connection_id);
    expect(lost).toMatchObject({ state: "closed", end_reason: "lost" });
    const events = at.events();
    at.now.ms += 60_000;
    expect(await at.close(connection_id, reason)).toEqual({ ok: true, item: { connection_id } });
    expect(await at.shown(connection_id)).toEqual({ ...lost, end_reason: reason });
    expect(await at.status()).toEqual({ ended: { reason, ended_at: lost!["updated_at"] }, waiting: false });
    expect(at.events()).toEqual(events);
    expect(await at.open(connection_id, { resume: true })).toEqual(refusal(409, "browser_connection_closed"));
  });

  it("nd ランタイムが受け取れずに切れた後に届いた本人の「切断」も、理由を替える", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    await at.open(connection_id);
    at.now.ms += EDITOR_TICKET_TTL_MS;
    await at.settle();
    await at.close(connection_id);
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "page" });
  });

  it.each(["finished", "busy", "failed"])("途切れた後に届いた、本人の「切断」でない理由（%s）では書き替えない", async (reason) => {
    const at = await setup();
    const connection_id = await at.linked();
    await at.drop();
    await at.settle();
    await at.close(connection_id, reason);
    expect(await at.shown(connection_id)).toMatchObject({ end_reason: "lost" });
  });

  it("つなぐ前に断った頼みは閉じ、つないだ・切った記録を残さない", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    await at.close(connection_id, "refused");
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "refused" });
    expect(at.events()).toEqual([]);
  });

  it.each(CUTS)("%s で両方の接続を切り、本人の操作の記録に理由を残し、つなぎ直さない", async (_name, reason, cut) => {
    const at = await setup();
    const connection_id = await at.linked();
    // フロントは、切られる前に読んだ値でもつなぎ直しを試せる
    const item = await at.openItem(connection_id, { resume: true });
    await cut(at);
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
    const last = at.records().find((row) => (row["browser"] as { event: string }).event === "disconnected");
    expect(last).toMatchObject({ pk: `USER#${OWNER}`, operation: "browser_connections.close", browser: { origins: [ORIGIN], reason } });
    expect(last?.["target_ids"]).toEqual(expect.arrayContaining([SES, connection_id]));
    expect(await at.send(item)).toMatchObject({ ok: false });
    expect(await at.deliver()).toEqual([]);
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
    expect(await at.read(OTHER_SIGN_IN, "sessions.delete", {})).toMatchObject({ ok: true });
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
    expect(at.events()).toEqual(expect.arrayContaining([{ event: "disconnected", origins: [ORIGIN], reason: end_reason, developer_mode: false }]));
  };

  it("フロントが延ばし続ける間は、15 分や 8 時間が過ぎても切れない", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    for (let minutes = 0; minutes < 9 * 60; minutes += 14) {
      at.now.ms += 14 * 60_000;
      await at.keepAlive();
      expect(await at.extend(connection_id)).toEqual({ ok: true, item: { connection_id, link_expires_at: new Date(at.now.ms + EDITOR_LINK_TTL_MS).toISOString(), developer_mode: false } });
    }
    await at.settle();
    expect(at.relay.deleted).toEqual([]);
    expect(await at.shown(connection_id)).toMatchObject({ state: "open", end_reason: null });
  });

  it("延ばされないまま 15 分たったら、残った接続を途切れたものとして切る", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    at.now.ms += EDITOR_LINK_TTL_MS - 1;
    await at.settle();
    expect(at.relay.deleted).toEqual([]);
    at.now.ms += 1;
    await ends(at, connection_id, "lost");
    expect([...at.relay.deleted].sort()).toEqual(BOTH);
  });

  it("途切れただけのつなぎ直しでは、初めにつないだ時刻を変えない。本人が切った後は今の時刻にする", async () => {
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

  it("フロントが中継へつながないままチケットが切れたら、期限を待たずに切れたと出す", async () => {
    const at = await setup();
    const connection_id = await at.asked();
    await at.open(connection_id);
    expect(await at.deliver()).toHaveLength(1);
    at.now.ms += EDITOR_TICKET_TTL_MS - 1;
    expect(await at.shown(connection_id)).toMatchObject({ state: "open" });
    at.now.ms += 1;
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "lost" });
  });
});

describe("自動のつなぎ直し（resume）", () => {
  const RESUME = { resume: true };
  const closed = refusal(409, "browser_connection_closed");

  it("途切れた接続と、つながっている接続を、初めにつないだ時刻を変えずにつなぎ、nd ランタイムへ新しいチケットを渡す", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    const opened_at = new Date(at.now.ms).toISOString();
    // 上限の前のつなぎ替え・途切れたすぐ後・ハートビートが lost と書いた後
    for (const interrupt of [async () => undefined, at.drop, async () => void (await at.drop(), await at.settle())]) {
      at.now.ms += 60_000;
      await interrupt();
      const opened = await at.open(connection_id, RESUME);
      const [handed] = await at.deliver();
      forgetLinkedForTest();
      expect(await at.link(String(opened.item["ticket"]), handed!.ticket)).toEqual([200, 200]);
      expect(await at.shown(connection_id)).toMatchObject({ state: "open", opened_at });
    }
  });

  it("nd ランタイムが受け取れずに切れた接続も、つなぎ直せる", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    const opened_at = new Date(at.now.ms).toISOString();
    await at.drop();
    await at.open(connection_id, RESUME);
    at.now.ms += EDITOR_TICKET_TTL_MS;
    await at.settle();
    expect(await at.shown(connection_id)).toMatchObject({ end_reason: "unreachable" });
    expect(await at.open(connection_id, RESUME)).toMatchObject({ ok: true });
    expect(await at.shown(connection_id)).toMatchObject({ opened_at });
  });

  it.each(["page", "finished", "icon", "banner"])("終わらせた接続（%s）は、つなぎ直さない", async (reason) => {
    const at = await setup();
    const connection_id = await at.linked();
    await at.close(connection_id, reason);
    expect(await at.open(connection_id, RESUME)).toEqual(closed);
  });

  it("本人がまだ許していない頼みは、つながない", async () => {
    const at = await setup();
    expect(await at.open(await at.asked(), RESUME)).toEqual(closed);
  });

  it("つないでから 8 時間が過ぎて途切れ、15 分延ばされなかった接続も、つなぎ直せる", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    at.now.ms += 9 * 60 * 60_000;
    at.machine(MCH, OWNER, { containers: "ready", last_heartbeat_at: new Date(at.now.ms).toISOString() });
    expect(await at.open(connection_id, RESUME)).toMatchObject({ ok: true });
  });

  it.each(["idle", "max_duration"])("前の版が時間で切った行（%s）は読め、自動ではつなぎ直さない", async (end_reason) => {
    const at = await setup();
    const connection_id = await at.linked();
    await at.close(connection_id);
    const row = at.table.rows("local").find((found) => found["connection_id"] === connection_id)!;
    at.table.seed("local", { ...row, end_reason } as never);
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason });
    expect(await at.status()).toMatchObject({ ended: { reason: end_reason } });
    expect(await at.open(connection_id, RESUME)).toEqual(closed);
  });
});

describe("直前に切れた理由", () => {
  it("一度も切れていなければ null で、許可を待つ頼みがあることを添える", async () => {
    const at = await setup();
    expect(await at.status()).toEqual({ ended: null, waiting: false });
    const connection_id = await at.asked();
    expect(await at.status()).toEqual({ ended: null, waiting: true });
    await at.linked(connection_id);
    expect(await at.status()).toEqual({ ended: null, waiting: false });
  });

  it("行に書く前でも後でも、最後に切れた理由と時刻だけを返す", async () => {
    const at = await setup();
    await at.linked();
    at.now.ms += EDITOR_LINK_TTL_MS;
    const lost = { reason: "lost", ended_at: new Date(at.now.ms).toISOString() };
    expect(await at.status()).toEqual({ ended: lost, waiting: false });
    await at.settle();
    at.now.ms += 60_000;
    expect(await at.status()).toEqual({ ended: lost, waiting: false });

    const next = await at.asked();
    expect(await at.status()).toEqual({ ended: lost, waiting: true });
    await at.close(next, "refused");
    expect(await at.status()).toEqual({ ended: { reason: "refused", ended_at: new Date(at.now.ms).toISOString() }, waiting: false });
  });
});

describe("AI が使い終わった理由", () => {
  it("本人の「切断」と見分けて残し、読めない前の版の nd ランタイムには page で返す", async () => {
    const at = await setup();
    const connection_id = await at.linked();
    expect(await at.close(connection_id, "finished")).toMatchObject({ ok: true });
    expect(await at.shown(connection_id)).toMatchObject({ state: "closed", end_reason: "finished" });
    expect((await at.status())?.ended?.reason).toBe("finished");
    expect((await at.status(false))?.ended?.reason).toBe("page");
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
    const post = async (path: string, body: unknown, features?: string) => {
      const response = await machineSide.send(e, { path, token, nonce, body, ...(features === undefined ? {} : { features }) });
      nonce = machineSide.serverNonceOf(response) || nonce;
      const parsed = machineSide.bodyOf(response);
      if (typeof parsed["token"] === "string") token = parsed["token"];
      return { status: response.statusCode, body: parsed };
    };
    return { e, lines, post };
  };

  it("オリジンの無い頼みも受け、操作の記録を残す", async () => {
    const { e, post } = await environment();
    expect(await post(CREATE, { session_id: SES, generation: 1, purpose: PURPOSE, origins: [] })).toMatchObject({ status: 200 });
    expect(e.table.rows("audit").filter((row) => row["operation"] === "machine.browser_connections.create")).toMatchObject([{ browser: { event: "requested", origins: [], reason: null } }]);
  });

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
  ])("頼みに%sを入れさせず、断ったことだけを、頼みの中身を載せずに記録に残す", async (_name, over) => {
    const { e, post } = await environment();
    expect(await post(CREATE, { session_id: SES, generation: 1, purpose: PURPOSE, origins: [ORIGIN], ...over })).toMatchObject({ status: 400, body: { reason: "body_invalid" } });
    const records = e.table.rows("audit").filter((row) => row["operation"] === "machine.browser_connections.create");
    expect(records).toMatchObject([{ result: { outcome: "rejected", status: 400, reasons: ["body_invalid"] } }]);
    expect(records[0]).not.toHaveProperty("browser");
    expect(JSON.stringify(records)).not.toContain(PURPOSE);
  });

  it("切れた理由の読み取りは、目的・オリジン・接続の ID を返さず、フィーチャートグルが Off なら断る", async () => {
    const { post } = await environment();
    await post(CREATE, { session_id: SES, generation: 1, purpose: PURPOSE, origins: [ORIGIN] });
    expect(await post("/v1/machine/browser_connections/get", { session_id: SES })).toEqual({ status: 200, body: { ended: null, waiting: true, request_interval_seconds: expect.any(Number) } });
    const off = await machineSide.newEnv();
    const { token, nonce } = await machineSide.register(off);
    const refused = await machineSide.send(off, { path: "/v1/machine/browser_connections/get", token, nonce, body: { session_id: SES } });
    expect([refused.statusCode, machineSide.bodyOf(refused)["reason"]]).toEqual([404, "feature_disabled"]);
  });

  it("AI が使い終わった理由は、読めると知らせた nd ランタイムにだけ、そのまま返す", async () => {
    const { e, post } = await environment();
    await post(CREATE, { session_id: SES, generation: 1, purpose: PURPOSE, origins: [ORIGIN] });
    const row = e.table.rows("local").find((found) => String(found["sk"]).startsWith(BROWSER_CONNECTION_PREFIX))!;
    e.table.seed("local", { ...row, state: "closed", end_reason: "finished" } as never);
    const read = async (features?: string) => (await post("/v1/machine/browser_connections/get", { session_id: SES }, features)).body["ended"];
    expect(await read("editor")).toMatchObject({ reason: "page" });
    expect(await read("editor,browser_finished")).toMatchObject({ reason: "finished" });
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
      { pk: `USER#${OWNER}`, operation: "browser_connections.open", browser: { event: "connected", origins: [ORIGIN], reason: null, developer_mode: false } },
      { pk: `USER#${OWNER}`, operation: "browser_connections.close", browser: { event: "disconnected", origins: [ORIGIN], reason: "icon", developer_mode: false } },
    ]);
    for (const record of at.records()) expect(record["target_ids"]).toEqual(expect.arrayContaining([SES, connection_id]));
    const audits = JSON.stringify(at.table.rows("audit"));
    for (const hidden of [PURPOSE, item.challenge, item.signature, String(opened.item["ticket"])]) expect(audits).not.toContain(hidden);
  });
});

describe("追加認証（docs/nd-factory/mfa.md の「AI からは通せない」）", () => {
  const METHOD = `mfa_${uuid(0xa1)}`;
  const DELETE = ["mfa_methods.delete", { method_id: METHOD }] as const;
  const signInOf = (who: Who) => { const { cognitoSub, sessionId } = who as Extract<Who, { kind: "human" }>; return { cognito_sub: cognitoSub, session_id: sessionId }; };

  /** トグル mfa が On で、2 つのサインインの両方で、確かめたばかりの人 */
  async function confirmed() {
    const at = await setup();
    const base = { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER } as const;
    at.table.seed("saas", writeRow(globalFlagCodec, { ...FLAG_ON, name: "mfa" }));
    at.now.ms += FLAG_CACHE_MS;
    const seedMethod = () => at.table.seed("users", writeRow(mfaMethodCodec, { ...base, method_id: METHOD, name: "Mac の Chrome", created_at: "2026-12-01T00:00:00.000Z", last_used_at: null, credential: { kind: "totp", secret_ciphertext: "EXAMPLE", last_step: 0 } }));
    seedMethod();
    const confirm = (who: Who) => at.table.seed("users", writeRow(mfaConfirmationCodec, { ...base, ...signInOf(who), method_id: METHOD, last_critical_at: new Date(at.now.ms).toISOString(), expire_at: Math.floor(at.now.ms / 1000) + 7200 }));
    const row = (who: Who) => at.table.row("users", mfaConfirmationKey(signInOf(who)));
    confirm(human(OWNER));
    confirm(OTHER_SIGN_IN);
    // 重要な操作（手段の削除）。認可が通したかは、2 時間を数え直したかで見て、消した手段は次のために戻す
    const act = async (who: Who = human(OWNER)) => {
      const before = row(who)?.["version"];
      const { reason } = await at.read(who, ...DELETE);
      seedMethod();
      return row(who)?.["version"] === before ? reason : PASSED;
    };
    return { ...at, confirm, row, act };
  }
  const PASSED = "通した";

  it("つなぐと、つないだサインインの確認済みだけが消える", async () => {
    const at = await confirmed();
    await at.linked();
    expect(at.row(human(OWNER))).toBeUndefined();
    expect(at.row(OTHER_SIGN_IN)).toBeDefined();
  });

  it("つながっている間は、開発者モードでなくても、同じサインインの印の無い要求を断り、切ると通す。別のサインインは通す", async () => {
    const at = await confirmed();
    expect(await at.act()).toBe(PASSED);
    const connection_id = await at.linked();
    at.confirm(human(OWNER));
    expect(await at.act()).toBe("browser_connected");
    expect(await at.act(OTHER_SIGN_IN)).toBe(PASSED);
    await at.close(connection_id);
    expect(await at.act()).toBe(PASSED);
  });

  it("つながっている間は、同じサインインの印の無い要求から、手段の追加・追加認証・控えのコードの使用を断り、別のサインインでは断らない", async () => {
    const at = await confirmed();
    const connection_id = await at.linked();
    const challenge_id = `mfc_${uuid(0xa2)}`;
    const answer = { kind: "passkey", challenge_id, response_json: "{}" };
    const requests = [
      ["mfa_challenges.create", { purpose: "register_passkey" }],
      ["mfa_challenges.create", { purpose: "confirm_passkey" }],
      ["mfa_methods.create", { ...answer, name: "Mac の Chrome" }],
      ["mfa_confirmations.create", answer],
      ["mfa_recoveries.create", { code: "EXAMPLECODE00000" }],
    ] as const;
    const reasonsOf = async (who: Who) => {
      const reasons = [];
      for (const [operation, item] of requests) reasons.push((await at.call(who, operation, item)).reason);
      return reasons;
    };
    expect(await reasonsOf(human(OWNER))).toEqual(requests.map(() => "browser_connected"));
    expect(await at.call(human(OWNER), "mfa_confirmations.create", answer)).toMatchObject({ status: 403 });
    // 登録の問いは作れる。パスキーは持たず、問いも無いので、残りは中身で断る
    expect(await reasonsOf(OTHER_SIGN_IN)).toEqual([undefined, "not_found", "code_invalid", "code_invalid", "code_invalid"]);
    await at.close(connection_id);
    expect(await reasonsOf(human(OWNER))).not.toContain("browser_connected");
  });

  /** トグル mfa_phone も On で、本人のサインインが、スマートフォンで確かめる依頼を出して、答えも済んだ人 */
  async function phoneAnswered() {
    const at = await confirmed();
    at.table.seed("saas", writeRow(globalFlagCodec, { ...FLAG_ON, name: "mfa_phone" }));
    at.now.ms += FLAG_CACHE_MS;
    const base = { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER } as const;
    const [request_id, me, until] = [`mfp_${uuid(0xa3)}`, signInOf(human(OWNER)), at.now.ms + 300_000];
    at.table.seed("users", writeRow(mfaSummaryCodec, { ...base, method_count: 1, failed_codes: 0, codes_locked_until: null, recovery_code_hashes: [], phone: { current: { ...me, request_id }, failed_requests: 1, locked_until: null } }));
    at.table.seed("users", writeRow(mfaPhoneRequestCodec, { ...base, ...me, request_id, operation: "mfa_methods.delete", os: "macos", browser: "Chrome", number: "07", challenge: "EXAMPLE", state: "answered", method_id: METHOD, created_at: new Date(at.now.ms).toISOString(), expires_at: new Date(until).toISOString(), expire_at: Math.floor(until / 1000) }));
    return { ...at, request_id, redeem: () => at.call(human(OWNER), "mfa_confirmations.create", { kind: "phone", request_id }) };
  }

  it("つなぐと、スマートフォンで答えた依頼も使えなくなり、切った後でも引き換えられない", async () => {
    const at = await phoneAnswered();
    const connection_id = await at.linked();
    expect(at.table.row("users", mfaPhoneRequestKey(signInOf(human(OWNER))))).toBeUndefined();
    await at.close(connection_id);
    expect(await at.redeem()).toMatchObject({ status: 403, reason: "code_invalid" });
    expect(at.row(human(OWNER))).toBeUndefined();
  });

  /** トグル mfa が On で、パスキーを登録し、その後に控えのコードを使って、本人のサインインが登録し直しの途中にある人 */
  async function redoing() {
    const at = await setup();
    at.table.seed("saas", writeRow(globalFlagCodec, { ...FLAG_ON, name: "mfa" }));
    at.now.ms += FLAG_CACHE_MS;
    const ask = (who: Who, purpose: string) => at.call(who, "mfa_challenges.create", { purpose });
    const register = async (who: Who = human(OWNER), key = fakePasskey()) => {
      const asked = await ask(who, "register_passkey");
      if (!asked.ok) return asked;
      return at.call(who, "mfa_methods.create", { kind: "passkey", challenge_id: asked.item["challenge_id"], name: "Mac の Chrome", response_json: key.register(String(asked.item["options_json"])) });
    };
    const first = fakePasskey();
    const [used, next] = (await register(OTHER_SIGN_IN, first)).item["recovery_codes"] as [string, string];
    const recover = (code: string) => at.call(human(OWNER), "mfa_recoveries.create", { code });
    expect(await recover(used)).toMatchObject({ ok: true });
    const confirm = async () => {
      const { item } = await ask(human(OWNER), "confirm_passkey");
      return at.call(human(OWNER), "mfa_confirmations.create", { kind: "passkey", challenge_id: item["challenge_id"], response_json: first.confirm(String(item["options_json"])) });
    };
    return { ...at, next, recover, register, confirm };
  }

  it("登録し直しの途中につなぐと途中が終わり、切った後も続きからは手段を登録できない。残りの控えのコードを使えば始め直せる", async () => {
    const at = await redoing();
    await at.close(await at.linked());
    expect(await at.register()).toMatchObject({ status: 403, reason: "step_up_required" });
    expect(await at.recover(at.next)).toMatchObject({ ok: true });
    const again = await at.register();
    expect(again).toMatchObject({ ok: true });
    expect(again.item["recovery_codes"]).toHaveLength(10);
  });

  it("つないで登録し直しの途中が終わっても、切った後に今の手段で確かめれば、手段を足せる", async () => {
    const at = await redoing();
    await at.close(await at.linked());
    expect(await at.confirm()).toMatchObject({ ok: true });
    // 登録し直しでなく追加なので、控えのコードは新しくならない
    expect(await at.register()).toMatchObject({ ok: true, item: { recovery_codes: null } });
  });

  it("同じ利用者の別のサインインからつないでも、登録し直しの途中は終わらず、15 分のうちは続きから登録できる", async () => {
    const at = await redoing();
    expect(await at.open(await at.asked(), {}, OTHER_SIGN_IN)).toMatchObject({ ok: true });
    at.now.ms += 15 * 60_000 - 1;
    const added = await at.register();
    expect(added).toMatchObject({ ok: true });
    expect(added.item["recovery_codes"]).toHaveLength(10);
  });

  it("つながっていなければ、答えた依頼を引き換えられる", async () => {
    expect(await (await phoneAnswered()).redeem()).toMatchObject({ ok: true });
  });

  it("つながっている間は、同じサインインの印の無い要求から、スマートフォンで確かめる依頼・答え・引き換えを断る", async () => {
    const at = await phoneAnswered();
    await at.linked();
    const { request_id } = at;
    const requests = [
      ["mfa_phone_requests.create", { operation: "mfa_methods.delete", os: "macos", browser: "Chrome" }],
      ["mfa_phone_answers.create", { kind: "approve", request_id, number: "07", response_json: "{}" }],
      ["mfa_phone_answers.create", { kind: "refuse", request_id }],
      ["mfa_confirmations.create", { kind: "phone", request_id }],
    ] as const;
    for (const [operation, item] of requests) {
      expect(await at.call(human(OWNER), operation, item)).toMatchObject({ status: 403, reason: "browser_connected" });
      expect((await at.call(OTHER_SIGN_IN, operation, item)).reason).not.toBe("browser_connected");
    }
  });

  it("つなぐ前の頼みと、途切れて終わった接続では断らない", async () => {
    const at = await confirmed();
    await at.asked();
    expect(await at.act()).toBe(PASSED);
    await at.linked();
    at.now.ms += EDITOR_LINK_TTL_MS;
    at.confirm(human(OWNER));
    expect(await at.act()).toBe(PASSED);
  });

  it("接続を確かめられなければ、通さずに 503 で断る", async () => {
    const at = await setup({ canReadConnections: false });
    at.table.seed("saas", writeRow(globalFlagCodec, { ...FLAG_ON, name: "mfa" }));
    at.now.ms += FLAG_CACHE_MS;
    expect(await at.read(human(OWNER), ...DELETE)).toMatchObject({ status: 503, reason: "unavailable" });
  });
});

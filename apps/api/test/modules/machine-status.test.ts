import { writeRow } from "@nd-factory/contracts/row-codec";
import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { MACHINE_STATUS_LINK_PREFIX } from "@nd-factory/contracts/rows/local/machine-status-links";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { createClock } from "@nd-factory/core/clock";
import { EDITOR_PROTOCOL, EDITOR_TICKET_HEADER, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { EDITOR_LINK_TTL_MS, EDITOR_TICKET_TTL_MS } from "@nd-factory/core/editor-tickets";
import { createLogger } from "@nd-factory/core/log";
import { beforeEach, describe, expect, it } from "vitest";
import { createEditorRelayHandler } from "../../src/entries/editor-relay-fn.ts";
import { forgetLinkedForTest } from "../../src/modules/editors/relay.ts";
import { sessionReportsCreate } from "../../src/modules/local/containers.ts";
import type { EditorAccess } from "../../src/modules/local/editors.ts";
import { machineStatusInstructions } from "../../src/modules/local/machine-status.ts";
import { closeLoginLinks } from "../../src/modules/local/relay-links.ts";
import { machinesDeleteHandler } from "../../src/modules/machines/registry.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { bodyOf, fakeConnections, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, mission, OWNER, refusal, SES, uuid, world } from "./world.ts";

// 「ステータス」パネルのための中継を開く・切る操作と、nd ランタイムへのチケットの受け渡し（docs/nd-factory/detail/machine-status.md）

const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const APP_ORIGIN = "https://app.example.com";
const UNKNOWN_MCH = `mch_${uuid(0x99)}`;
const TICKET = /^[A-Za-z0-9_-]{43}$/;
const CUT = ["browser-conn=", "runtime-conn="];
type Opened = { editor_id: string; ticket: string };

const setup = ({ on = true, features = ["machine_status"], editors = true, machine = {} }: { on?: boolean; features?: string[]; editors?: boolean; machine?: object } = {}) => {
  const store = fakeEditorStore();
  const relay = fakeConnections();
  const access: EditorAccess = { store, relay, relayUrl: RELAY_URL };
  const w = world(editors ? { editors: access } : {});
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: features, ...machine });
  if (on) w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "status_panel", on, updated_at: "2026-12-01T00:00:00.000Z" }));
  const open = (principal = human(OWNER), machine_id: string = MCH) => w.call(principal, "machine_status.open", { machine_id }, false);
  const close = (editor_id: string, principal = human(OWNER), machine_id: string = MCH) => w.call(principal, "machine_status.close", { machine_id, editor_id }, false);
  const opened = async (principal = human(OWNER)): Promise<Opened> => {
    const result = await open(principal);
    expect(result).toMatchObject({ ok: true });
    return result.item as Opened;
  };
  const deliver = () => machineStatusInstructions(access, w.db, MCH, w.now.ms);
  const rows = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith(MACHINE_STATUS_LINK_PREFIX));
  const relayHandler = createEditorRelayHandler({ store, appOrigin: APP_ORIGIN, clock: createClock(() => w.now.ms), log: createLogger({ request_id: "t", fn: "editor-relay-fn", endpoint: "editor-relay" }, () => {}), connectionsFor: () => relay });
  const context = (routeKey: string, connectionId: string) => ({ routeKey, connectionId, domainName: "relay.example.com", stage: "acme-test-ws" });
  const link = async (browserTicket: string, runtimeTicket: string) => {
    const runtime = await relayHandler({ headers: { [EDITOR_TICKET_HEADER]: runtimeTicket }, requestContext: context("$connect", "runtime-conn=") });
    const browser = await relayHandler({ headers: { "Sec-WebSocket-Protocol": `${EDITOR_PROTOCOL}, ${EDITOR_TICKET_PROTOCOL_PREFIX}${browserTicket}`, Origin: APP_ORIGIN }, requestContext: context("$connect", "browser-conn=") });
    return [runtime.statusCode, browser.statusCode];
  };
  /** 開いて両端をつなぎ、中継の ID を返す */
  const linked = async (): Promise<string> => {
    const { editor_id, ticket } = await opened();
    const [handed] = await deliver();
    expect(await link(ticket, handed!.ticket)).toEqual([200, 200]);
    return editor_id;
  };
  /** 片方の接続から、中継へ通を 1 つ送る */
  const relayed = async (connectionId: string, body: string): Promise<void> => void (await relayHandler({ body, requestContext: context("$default", connectionId) }));
  const closing = { access, db: w.db, nowMs: w.now.ms };
  return { ...w, store, relay, access, open, close, opened, deliver, rows, link, linked, relayed, closing };
};

beforeEach(() => forgetLinkedForTest());

describe("中継を開く", () => {
  it("持ち主本人のログインにブラウザー用のチケットを返し、セッションに付かない行を 1 つ置く。チケットはどの表にも残らない", async () => {
    const at = setup();
    const result = await at.open();
    expect(result).toMatchObject({ ok: true, item: { machine_id: MCH, relay_url: RELAY_URL, ticket: expect.stringMatching(TICKET), ticket_expires_at: new Date(at.now.ms + EDITOR_TICKET_TTL_MS).toISOString() } });
    expect(at.rows()).toMatchObject([{ machine_id: MCH, editor_id: result.item["editor_id"], runtime_ticket: "pending", cognito_sub: `sub-${OWNER}`, login_session_id: "session-1" }]);
    expect(at.rows()[0]).not.toHaveProperty("session_id");
    const ticket = result.item["ticket"] as string;
    for (const table of ["local", "audit", "idempotency"] as const) expect(JSON.stringify(at.table.rows(table))).not.toContain(ticket);
    expect(JSON.stringify([...at.store.rows.entries()])).not.toContain(ticket);
  });

  it("ほかの人の所有PC と無い ID には、開く操作も切る操作も、同じ 404 を返す", async () => {
    const at = setup();
    const editorId = await at.linked();
    const missing = await at.open(human(MEMBER), UNKNOWN_MCH);
    expect(missing).toEqual(refusal(404, "not_found"));
    expect(await at.open(human(MEMBER))).toEqual(missing);
    expect(await at.close(editorId, human(MEMBER), UNKNOWN_MCH)).toEqual(missing);
    expect(await at.close(editorId, human(MEMBER))).toEqual(missing);
    expect(at.relay.deleted).toEqual([]);
    expect(at.rows()).toHaveLength(1);
  });

  it("委任とミッションの証明には、開かせず、切らせない", async () => {
    const at = setup();
    const editorId = await at.linked();
    for (const principal of [delegation(OWNER), mission(OWNER)]) {
      expect(await at.open(principal)).toMatchObject({ status: 403, reason: "human_only" });
      expect(await at.close(editorId, principal)).toMatchObject({ status: 403, reason: "human_only" });
    }
    expect(at.relay.deleted).toEqual([]);
    expect(at.rows()).toHaveLength(1);
  });

  it("トグル status_panel が既定（Off）の間は、どちらの操作も feature_disabled で断り、行もチケットも作らない", async () => {
    const at = setup({ on: false });
    expect(await at.open()).toEqual(refusal(404, "feature_disabled"));
    expect(await at.close(`edt_${uuid(0x61)}`)).toEqual(refusal(404, "feature_disabled"));
    expect([at.rows(), at.store.rows.size]).toEqual([[], 0]);
  });

  it.each([
    ["つながっていない", { machine: { last_heartbeat_at: "2026-01-01T00:00:00.000Z" } }, "machine_offline"],
    ["送信を一時停止している", { machine: { paused: true } }, "machine_offline"],
    ["機能を名乗らない版", { features: ["editor"] }, "runtime_outdated"],
    ["中継の無い設置", { editors: false }, "editors_unavailable"],
  ])("%s所有PC では断り、行を作らない", async (_name, options, reason) => {
    const at = setup(options);
    expect(await at.open()).toEqual(refusal(409, reason));
    expect(at.rows()).toEqual([]);
  });
});

describe("nd ランタイムへのチケット", () => {
  it("1 回だけ渡し、2 つのチケットで中継が結べる", async () => {
    const at = setup();
    const { editor_id, ticket } = await at.opened();
    const handed = await at.deliver();
    expect(handed).toEqual([{ editor_id, relay_url: RELAY_URL, ticket: expect.stringMatching(TICKET) }]);
    expect(handed[0]!.ticket).not.toBe(ticket);
    expect(await at.deliver()).toEqual([]);
    expect(await at.link(ticket, handed[0]!.ticket)).toEqual([200, 200]);
  });

  it("ブラウザーのチケットが切れた後は、渡さずに行を消す", async () => {
    const at = setup();
    await at.opened();
    at.now.ms += EDITOR_TICKET_TTL_MS;
    expect(await at.deliver()).toEqual([]);
    expect(at.rows()).toEqual([]);
  });
});

describe("測定の頼みと答え", () => {
  it("相手へそのまま渡すだけで、どの表にも書かない", async () => {
    const at = setup();
    await at.linked();
    const stored = () => JSON.stringify([(["local", "audit", "idempotency"] as const).map((table) => at.table.rows(table)), [...at.store.rows]]);
    const before = stored();
    for (let turn = 1; turn <= 3; turn += 1) {
      at.now.ms += 10_000;
      await at.relayed("browser-conn=", `d${turn}.1.0:QUJD`);
      await at.relayed("runtime-conn=", `d${turn}.1.0:REVG`);
    }
    expect(at.relay.posted.map(({ connectionId }) => connectionId)).toEqual(["runtime-conn=", "browser-conn=", "runtime-conn=", "browser-conn=", "runtime-conn=", "browser-conn="]);
    expect(stored()).toBe(before);
  });
});

describe("中継を切る", () => {
  it("切る操作は、その 1 本だけの両方の接続を切る。もう切れた中継にも同じ結果を返す", async () => {
    const at = setup();
    const editorId = await at.linked();
    const other = await at.opened();
    expect(await at.close(editorId)).toEqual({ ok: true, item: { editor_id: editorId } });
    expect(at.relay.deleted.toSorted()).toEqual(CUT);
    expect(at.rows().map((row) => row["editor_id"])).toEqual([other.editor_id]);
    expect(await at.close(editorId)).toEqual({ ok: true, item: { editor_id: editorId } });
  });

  it("サインアウトでは、そのサインインで開いたものだけを切り、連携の解除では、その主体のものをすべて切る", async () => {
    const at = setup();
    await at.linked();
    const second = await at.opened({ ...human(OWNER), sessionId: "session-2" } as ReturnType<typeof human>);
    expect(await closeLoginLinks(at.closing, OWNER, { cognitoSub: `sub-${OWNER}`, sessionId: "session-1" })).toBe(1);
    expect(at.relay.deleted.toSorted()).toEqual(CUT);
    expect(at.rows().map((row) => row["editor_id"])).toEqual([second.editor_id]);
    expect(await closeLoginLinks(at.closing, OWNER, { cognitoSub: "sub-other" })).toBe(0);
    expect(await closeLoginLinks(at.closing, OWNER, { cognitoSub: `sub-${OWNER}` })).toBe(1);
    expect(at.rows()).toEqual([]);
  });

  it("所有PC の登録の解除で切る", async () => {
    const at = setup();
    await at.linked();
    const handler = machinesDeleteHandler({ editors: at.access });
    const ctx = { principal: human(OWNER), db: at.db, clock: at.clock, requestScope: new Map() } as unknown as Parameters<typeof handler>[1];
    expect((await handler({ machine_id: MCH, removal_kind: "uninstalled" }, ctx)).result).toMatchObject({ ok: true });
    expect(at.relay.deleted.toSorted()).toEqual(CUT);
    expect(at.rows()).toEqual([]);
  });

  it("開いてから 15 分で、結んだ接続の期限が切れる", async () => {
    const at = setup();
    const editorId = await at.linked();
    expect((await at.store.editor(editorId as `edt_${string}`))?.linkExpiresAtMs).toBe(at.now.ms + EDITOR_LINK_TTL_MS);
  });

  it("セッションが止まっても切らない", async () => {
    const at = setup();
    at.session();
    await at.linked();
    expect(await at.call(human(OWNER), "session_containers.stop", { machine_id: MCH, session_id: SES }, false)).toMatchObject({ ok: true });
    await sessionReportsCreate(at.db, MCH, [{ session_id: SES, generation: 1, kind: "stopped", unsaved: null }] as unknown as SessionReport[], at.now.ms, at.access);
    expect(at.relay.deleted).toEqual([]);
    expect(at.rows()).toHaveLength(1);
  });
});

describe("nd ランタイムとの受け渡し", () => {
  const pending = (nowMs: number) => ({ schema_version: 1, version: 1, incarnation: INC, pk: `MACHINE#${ENDPOINT_MCH}`, sk: `${MACHINE_STATUS_LINK_PREFIX}edt_${uuid(0x61)}`, machine_id: ENDPOINT_MCH, editor_id: `edt_${uuid(0x61)}`, cognito_sub: "sub-1", login_session_id: "session-1", runtime_ticket: "pending", created_at: new Date(nowMs).toISOString(), expire_at: 4_000_000_000 });
  const environment = async (features: string) => {
    const store = fakeEditorStore();
    const e = await newEnv({ local: { editors: { store, relay: fakeConnections(), relayUrl: RELAY_URL } } });
    let { token, nonce } = await register(e);
    const post = async (options: Parameters<typeof send>[1]) => {
      const response = await send(e, { ...options, features, token, nonce });
      [token, nonce] = [String(bodyOf(response)["token"] ?? token), serverNonceOf(response)];
      return bodyOf(response);
    };
    const beat = () => post({ body: heartbeatBody() });
    // 使える機能は、ハートビートのヘッダーからマシンの行に書かれる
    await beat();
    e.table.seed("local", pending(e.clock.ms) as never);
    await store.create({ editorId: `edt_${uuid(0x61)}`, hashes: { browser: "a".repeat(64) }, ticketExpiresAtMs: e.clock.ms + EDITOR_TICKET_TTL_MS, linkExpiresAtMs: e.clock.ms + EDITOR_LINK_TTL_MS });
    return { beat, instructions: (body: object) => post({ path: "/v1/machine/session_instructions/list", body: body as Record<string, unknown> }) };
  };

  it("機能を名乗る版には、ハートビートで指示を読ませ、要求に machine_statuses を付けたときだけチケットを渡す", async () => {
    const at = await environment("machine_status");
    expect(await at.beat()).toMatchObject({ has_session_instructions: true });
    expect(await at.instructions({})).not.toHaveProperty("machine_statuses");
    expect(await at.instructions({ machine_statuses: true })).toMatchObject({ machine_statuses: [{ editor_id: `edt_${uuid(0x61)}`, relay_url: RELAY_URL, ticket: expect.stringMatching(TICKET) }] });
    expect(await at.beat()).not.toHaveProperty("has_session_instructions", true);
  });

  it("機能を名乗らない版には、指示を読ませない", async () => {
    const at = await environment("editor");
    expect(await at.beat()).not.toHaveProperty("has_session_instructions", true);
  });
});

import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { TERMINALS_PER_SESSION } from "@nd-factory/contracts/rows/local/session-terminals";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { createClock } from "@nd-factory/core/clock";
import { EDITOR_PROTOCOL, EDITOR_TICKET_HEADER, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { EDITOR_LINK_TTL_MS } from "@nd-factory/core/editor-tickets";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { beforeEach, describe, expect, it } from "vitest";
import { createEditorRelayHandler } from "../../src/entries/editor-relay-fn.ts";
import { forgetLinkedForTest } from "../../src/modules/editors/relay.ts";
import { containersHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { type EditorAccess, editorInstructions } from "../../src/modules/local/editors.ts";
import { closeLoginLinks } from "../../src/modules/local/relay-links.ts";
import { readTerminals, settleTerminals, terminalInstructions } from "../../src/modules/local/terminal-rows.ts";
import { machinesDeleteHandler } from "../../src/modules/machines/registry.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { bodyOf, fakeConnections, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, mission, OWNER, refusal, refusalAtLimit, SES, TEAM, world } from "./world.ts";

// ターミナルパネルを開く・閉じる操作と、切る条件（docs/nd-factory/terminal-panel.md の「API の操作」「変える決まりと代わりの守り」）

const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const APP_ORIGIN = "https://app.example.com";
const TARGET = { machine_id: MCH, session_id: SES };
const NOT_OWNER = refusal(403, "terminal_not_owner");
type Opened = { terminal_id: string; link: { editor_id: string; ticket: string; relay_url: string } | null };

const setup = ({ on = true, features = ["editor", "terminal"], editors = true } = {}) => {
  const store = fakeEditorStore();
  const relay = fakeConnections();
  const access: EditorAccess = { store, relay, relayUrl: RELAY_URL };
  const w = world(editors ? { editors: access } : {});
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: features });
  w.session();
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "terminal_panel", on, updated_at: "2026-12-01T00:00:00.000Z" }));
  const open = (over: object = {}, principal = human(OWNER)) => w.call(principal, "session_terminals.open", { ...TARGET, ...over }, false);
  const opened = async (over: object = {}, principal = human(OWNER)): Promise<Opened> => {
    const result = await open(over, principal);
    expect(result).toMatchObject({ ok: true });
    return result.item as Opened;
  };
  const close = (terminal_id: string, principal = human(OWNER)) => w.call(principal, "session_terminals.close", { ...TARGET, terminal_id }, false);
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const context = (connectionId: string) => ({ routeKey: "$connect", connectionId, domainName: "relay.example.com", stage: "acme-test-ws" });
  const relayHandler = createEditorRelayHandler({ store, appOrigin: APP_ORIGIN, clock: createClock(() => w.now.ms), log: createLogger({ request_id: "t", fn: "editor-relay-fn", endpoint: "editor-relay" }, () => {}), connectionsFor: () => relay });
  /** ターミナルを開き、nd ランタイムが指示を受けて、中継の両端がつながったところまで進める */
  const linked = async (): Promise<string> => {
    const { terminal_id, link } = await opened();
    const [editor] = await editorInstructions(access, w.db, machineRow(), w.now.ms);
    expect(await terminalInstructions(w.db, MCH)).toEqual([{ session_id: SES, terminal_id, action: "open" }]);
    const runtime = await relayHandler({ headers: { [EDITOR_TICKET_HEADER]: editor!.ticket }, requestContext: context("runtime-conn=") });
    const browser = await relayHandler({ headers: { "Sec-WebSocket-Protocol": `${EDITOR_PROTOCOL}, ${EDITOR_TICKET_PROTOCOL_PREFIX}${link!.ticket}`, Origin: APP_ORIGIN }, requestContext: context("browser-conn=") });
    expect([runtime.statusCode, browser.statusCode]).toEqual([200, 200]);
    return terminal_id;
  };
  return { ...w, store, relay, access, open, opened, close, linked, machineRow };
};

beforeEach(() => forgetLinkedForTest());

describe("ターミナルを開く", () => {
  it("持ち主本人が開くと、ターミナルの ID と中継のチケットを返し、nd ランタイムへその ID を 1 回渡す", async () => {
    const at = setup();
    const { terminal_id, link } = await at.opened();
    expect(terminal_id).toMatch(/^trm_/);
    expect(link).toMatchObject({ relay_url: RELAY_URL, ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    expect(await terminalInstructions(at.db, MCH)).toEqual([{ session_id: SES, terminal_id, action: "open" }]);
    expect(await terminalInstructions(at.db, MCH)).toEqual([]);
  });

  it("持ち主でない人・委任・ミッションの証明・席を外れた人では開けず、行もチケットも作らない", async () => {
    const at = setup();
    expect(await at.open({}, human(MEMBER))).toEqual(NOT_OWNER);
    // マシンが無いときも同じ理由にし、ほかの人のマシンがあるかを見せない
    expect(await at.open({ machine_id: MCH.replace(/.$/, "f") }, human(MEMBER))).toEqual(NOT_OWNER);
    expect(await at.open({}, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.open({}, mission(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    await at.unseat(TEAM, OWNER);
    expect(await at.open()).toEqual(NOT_OWNER);
    expect([await readTerminals(at.db, MCH), at.store.rows.size]).toEqual([[], 0]);
  });

  it("つなぎ直すときも持ち主かを確かめ、ほかの人は開いているターミナルを続けることも閉じることもできない", async () => {
    const at = setup();
    const { terminal_id } = await at.opened();
    for (const who of [human(MEMBER), delegation(OWNER), mission(OWNER)]) {
      expect(await at.open({ terminal_id }, who)).toMatchObject({ status: 403 });
      expect(await at.close(terminal_id, who)).toMatchObject({ status: 403 });
    }
    await at.unseat(TEAM, OWNER);
    expect(await at.open({ terminal_id })).toEqual(NOT_OWNER);
    expect(await readTerminals(at.db, MCH)).toMatchObject([{ terminal_id, state: "open" }]);
  });

  it("開けない場面ごとに理由を返す", async () => {
    expect(await setup({ on: false }).open()).toEqual(refusal(404, "feature_disabled"));
    expect(await setup({ features: ["editor"] }).open()).toEqual(refusal(409, "runtime_outdated"));
    expect(await setup({ editors: false }).open()).toEqual(refusal(409, "editors_unavailable"));
    const stopped = setup();
    stopped.session({ state: "stopped" });
    expect(await stopped.open()).toEqual(refusal(409, "session_not_running"));
    expect(await setup().open({ session_id: SES.replace(/.$/, "f") })).toEqual(refusal(409, "session_not_running"));
    const offline = setup();
    offline.machine(MCH, OWNER, { containers: "ready", runtime_features: ["editor", "terminal"], last_heartbeat_at: "2026-01-01T00:00:00.000Z" });
    expect(await offline.open()).toEqual(refusal(409, "machine_offline"));
  });

  it("つないでいる中継があればチケットを作らず、期限を過ぎた中継と別のサインインの中継には新しく作る", async () => {
    const at = setup();
    const editor_id = (await at.opened()).link!.editor_id;
    expect((await at.opened({ editor_id })).link).toBeNull();
    expect((await at.opened({ editor_id }, { ...human(OWNER), sessionId: "session-2" } as ReturnType<typeof human>)).link).not.toBeNull();
    at.now.ms += EDITOR_LINK_TTL_MS + 1_000;
    at.machine(MCH, OWNER, { containers: "ready", runtime_features: ["editor", "terminal"], last_heartbeat_at: new Date(at.now.ms).toISOString() });
    expect((await at.opened({ editor_id })).link).not.toBeNull();
  });

  it("8 つを超えると断り、1 つ閉じると開ける。続きから使うのは数えない", async () => {
    const at = setup();
    const ids: string[] = [];
    for (let i = 0; i < TERMINALS_PER_SESSION; i += 1) ids.push((await at.opened()).terminal_id);
    expect(await at.open()).toEqual(refusalAtLimit("terminal_limit", { now: TERMINALS_PER_SESSION, limit: TERMINALS_PER_SESSION, unit: "items", reduce: "stop" }));
    expect((await at.opened({ terminal_id: ids[0] })).terminal_id).toBe(ids[0]);
    expect(await at.close(ids[1]!)).toMatchObject({ ok: true });
    await at.opened();
  });

  it("続きから使うと同じ ID をもう一度渡す。閉じたものは terminal_closed", async () => {
    const at = setup();
    const { terminal_id } = await at.opened();
    await terminalInstructions(at.db, MCH);
    await at.opened({ terminal_id });
    expect(await terminalInstructions(at.db, MCH)).toEqual([{ session_id: SES, terminal_id, action: "open" }]);
    expect(await at.close(terminal_id)).toEqual({ ok: true, item: { terminal_id } });
    expect(await at.close(terminal_id)).toEqual(refusal(409, "terminal_closed"));
    expect(await at.open({ terminal_id })).toEqual(refusal(409, "terminal_closed"));
  });

  it("中継の期限を延ばすと、ターミナルの行も一緒に残る", async () => {
    const at = setup();
    const editor_id = (await at.opened()).link!.editor_id;
    const [before] = await readTerminals(at.db, MCH);
    at.now.ms += 10 * 60_000;
    expect(await at.call(human(OWNER), "session_editors.extend", { ...TARGET, editor_id }, false)).toMatchObject({ ok: true });
    expect((await readTerminals(at.db, MCH))[0]!.expire_at).toBe(before!.expire_at + 600);
  });
});

describe("切る条件", () => {
  type World = ReturnType<typeof setup>;
  const closing = (at: World) => ({ access: at.access, db: at.db, nowMs: at.now.ms });
  const CONDITIONS: readonly (readonly [string, (at: World, terminalId: string) => Promise<unknown>])[] = [
    ["サインアウト", (at) => closeLoginLinks(closing(at), OWNER, { cognitoSub: `sub-${OWNER}`, sessionId: "session-1" })],
    ["ログインの連携の解除", (at) => closeLoginLinks(closing(at), OWNER, { cognitoSub: `sub-${OWNER}` })],
    ["マシンの登録の解除", (at) => {
      const handler = machinesDeleteHandler({ editors: at.access });
      return handler({ machine_id: MCH, removal_kind: "uninstalled" }, { principal: human(OWNER), db: at.db, clock: at.clock, requestScope: new Map() } as unknown as Parameters<typeof handler>[1]);
    }],
    ["席を外れた", async (at) => {
      await at.unseat(TEAM, OWNER);
      await containersHeartbeat(at.db, { machineId: MCH, userId: OWNER }, [{ session_id: SES as Id<"ses">, state: "running" }], at.now.ms, at.access);
    }],
    ["使用するチームから外した", (at) => at.call(human(OWNER), "machine_teams.update", { machine_id: MCH, team_id: TEAM, use: "off_keep" }, false)],
    ["セッションの停止", (at) => at.call(human(OWNER), "session_containers.stop", TARGET, false)],
    ["セッションの削除", (at) => at.call(human(OWNER), "session_containers.delete", TARGET, false)],
    ["nd ランタイムが知らせたセッションの停止", (at) => {
      at.session({ instruction: "stop", state: "stopping", step: "stop" });
      return sessionReportsCreate(at.db, MCH, [{ session_id: SES as Id<"ses">, generation: 1, kind: "stopped" } as SessionReport], at.now.ms, at.access);
    }],
    // パネルを閉じるフロントは、同じ中継を使うものが無くなったら中継も閉じる
    ["パネルを閉じた", async (at, terminalId) => {
      await at.close(terminalId);
      const [editor] = at.table.rows("local").filter((row) => String(row["sk"]).startsWith("EDITOR#"));
      await at.call(human(OWNER), "session_editors.close", { ...TARGET, editor_id: editor!["editor_id"] }, false);
    }],
  ];

  it.each(CONDITIONS)("%sと、中継の両方の接続が切れ、nd ランタイムにシェルを終えさせる", async (_name, cut) => {
    const at = setup();
    const terminal_id = await at.linked();
    // 切られた nd ランタイムはすぐ指示を読むので、中継を切る時点で、終えさせる指示が置いてある
    const states: string[] = [];
    const remove = at.relay.delete.bind(at.relay);
    at.relay.delete = async (id) => {
      states.push(...(await readTerminals(at.db, MCH)).map((row) => row.state));
      await remove(id);
    };
    await cut(at, terminal_id);
    expect(at.relay.deleted.toSorted()).toEqual(["browser-conn=", "runtime-conn="]);
    expect(states).toEqual(["closed", "closed"]);
    const CLOSE = [{ session_id: SES, terminal_id, action: "close" }];
    expect(await terminalInstructions(at.db, MCH)).toEqual(CLOSE);
    // 応答が届かなかったときのために、終わったと届くまで渡し続ける
    expect(await settleTerminals(at.db, MCH, [terminal_id])).toBe(true);
    expect(await terminalInstructions(at.db, MCH)).toEqual(CLOSE);
    expect(await settleTerminals(at.db, MCH, [])).toBe(false);
    expect(await readTerminals(at.db, MCH)).toEqual([]);
  });

  it("別のサインインとほかの主体のサインアウトでは終えない。続きから使った人のサインアウトで終える", async () => {
    const at = setup();
    const { terminal_id } = await at.opened();
    const states = async () => (await readTerminals(at.db, MCH)).map((row) => row.state);
    await closeLoginLinks(closing(at), OWNER, { cognitoSub: "sub-other" });
    await closeLoginLinks(closing(at), OWNER, { cognitoSub: `sub-${OWNER}`, sessionId: "session-2" });
    expect(await states()).toEqual(["open"]);
    await at.opened({ terminal_id }, { ...human(OWNER), sessionId: "session-2" } as ReturnType<typeof human>);
    await closeLoginLinks(closing(at), OWNER, { cognitoSub: `sub-${OWNER}`, sessionId: "session-1" });
    expect(await states()).toEqual(["open"]);
    await closeLoginLinks(closing(at), OWNER, { cognitoSub: `sub-${OWNER}`, sessionId: "session-2" });
    expect(await states()).toEqual(["closed"]);
  });
});

it("操作の記録には、開いた・閉じたことと ID と結果だけが残り、チケットもほかの列も残らない", async () => {
  const at = setup();
  const { terminal_id, link } = await at.opened();
  await at.open({}, human(MEMBER));
  await at.close(terminal_id);
  const records = at.table.rows("audit").filter((row) => String(row["operation"]).startsWith("session_terminals."));
  const items = records.filter((row) => row["item_index"] !== undefined);
  expect(items.map((row) => [row["operation"], row["target_ids"], row["result"]])).toEqual(
    expect.arrayContaining([
      ["session_terminals.open", [MCH, SES, terminal_id], { outcome: "ok", status: 200, reasons: [] }],
      ["session_terminals.close", [MCH, SES, terminal_id], { outcome: "ok", status: 200, reasons: [] }],
    ]),
  );
  // 断った要求は、要求ごとの要約の行に理由のコードだけが残る
  expect(records.map((row) => row["result"])).toContainEqual({ outcome: "partial", status: 200, reasons: ["terminal_not_owner"] });
  const KNOWN = ["pk", "sk", "schema_version", "audit_id", "request_id", "at", "actor", "channel", "operation", "target_ids", "item_index", "result", "expire_at"];
  expect(records.flatMap((row) => Object.keys(row)).filter((key) => !KNOWN.includes(key))).toEqual([]);
  expect(JSON.stringify(at.table.rows("audit"))).not.toContain(link!.ticket);
});

it("ハートビートの数をマシンの行に置き、終わったターミナルの行を消し、残った指示を読ませる", async () => {
  const e = await newEnv();
  let { token, nonce } = await register(e);
  const row = (n: number, state: "open" | "closed") => ({ schema_version: 1, version: 1, incarnation: INC, pk: `MACHINE#${ENDPOINT_MCH}`, sk: `TERMINAL#${id(n)}`, machine_id: ENDPOINT_MCH, terminal_id: id(n), session_id: SES, team_id: TEAM, cognito_sub: "sub-1", login_session_id: "session-1", state, delivered: true, created_at: "2026-01-01T00:00:00.000Z", expire_at: 1_900_000_000 });
  const id = (n: number): string => `trm_01890a5d-ac96-774b-bcce-00000000000${n}`;
  const beat = async (ids: string[]) => {
    const response = await send(e, { body: heartbeatBody({ terminals: { open: ids.length, ended: 2, end_failed: 1, ids } }), token, nonce });
    [token, nonce] = [String(bodyOf(response)["token"]), serverNonceOf(response)];
    return bodyOf(response);
  };
  e.table.seed("local", row(1, "open") as never);
  e.table.seed("local", row(2, "closed") as never);
  expect(await beat([id(1), id(2)])).toMatchObject({ has_session_instructions: true });
  expect((await readTerminals(e.userDb, ENDPOINT_MCH)).map((r) => r.terminal_id)).toEqual([id(1), id(2)]);
  expect(await beat([id(1)])).not.toHaveProperty("has_session_instructions", true);
  expect((await readTerminals(e.userDb, ENDPOINT_MCH)).map((r) => r.terminal_id)).toEqual([id(1)]);
  expect(e.table.rows("local").find((r) => String(r["sk"]).startsWith("MACHINE#"))).toMatchObject({ terminals: { open: 1, ended: 2, end_failed: 1 } });
});

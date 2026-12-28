import type { SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { createLogger } from "@nd-factory/core/log";
import { createClock } from "@nd-factory/core/clock";
import { EDITOR_LINK_TTL_MS, EDITOR_TICKET_TTL_MS } from "@nd-factory/core/editor-tickets";
import type { Id } from "@nd-factory/core/ids";
import { beforeEach, describe, expect, it } from "vitest";
import { createEditorRelayHandler } from "../../src/entries/editor-relay-fn.ts";
import { forgetLinkedForTest } from "../../src/modules/editors/relay.ts";
import { EDITOR_PROTOCOL, EDITOR_TICKET_HEADER, EDITOR_TICKET_PROTOCOL_PREFIX } from "@nd-factory/core/editor-relay";
import { hashTicket } from "../../src/modules/editors/tickets.ts";
import { containersHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { editorInstructions, hasPendingEditors, readEditors, type EditorAccess } from "../../src/modules/local/editors.ts";
import { closeLoginLinks } from "../../src/modules/local/relay-links.ts";
import { machinesDeleteHandler } from "../../src/modules/machines/registry.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { fakeConnections } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OWNER, refusal, SES, TEAM, world } from "./world.ts";

// セッションのエディターを開く・閉じる操作と、nd ランタイムへのチケットの受け渡し（session-editor.md の「開くまでの流れ」「接続チケット」「切るとき」）

const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const APP_ORIGIN = "https://app.example.com";
const TARGET = { machine_id: MCH, session_id: SES };

const setup = (options: { editors?: boolean; features?: string[] } = {}) => {
  const store = fakeEditorStore();
  const relay = fakeConnections();
  const access: EditorAccess = { store, relay, relayUrl: RELAY_URL };
  const w = world(options.editors === false ? {} : { editors: access });
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: options.features ?? ["editor"] });
  w.session();
  const open = (principal = human(OWNER), item: object = TARGET) => w.call(principal, "session_editors.open", item, false);
  const opened = async (): Promise<{ editor_id: Id<"edt">; ticket: string }> => {
    const result = await open();
    expect(result).toMatchObject({ ok: true });
    return result.item as { editor_id: Id<"edt">; ticket: string };
  };
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const deliver = () => editorInstructions(access, w.db, machineRow(), w.now.ms);
  // 中継の Lambda で両端をつなぎ、結んだ接続の ID を返す
  const relayHandler = createEditorRelayHandler({ store, appOrigin: APP_ORIGIN, clock: createClock(() => w.now.ms), log: createLogger({ request_id: "t", fn: "editor-relay-fn", endpoint: "editor-relay" }, () => {}), connectionsFor: () => relay });
  const context = (routeKey: string, connectionId: string) => ({ routeKey, connectionId, domainName: "relay.example.com", stage: "acme-test-ws" });
  const link = async (browserTicket: string, runtimeTicket: string) => {
    const runtime = await relayHandler({ headers: { [EDITOR_TICKET_HEADER]: runtimeTicket }, requestContext: context("$connect", "runtime-conn=") });
    const browser = await relayHandler({ headers: { "Sec-WebSocket-Protocol": `${EDITOR_PROTOCOL}, ${EDITOR_TICKET_PROTOCOL_PREFIX}${browserTicket}`, Origin: APP_ORIGIN }, requestContext: context("$connect", "browser-conn=") });
    return [runtime.statusCode, browser.statusCode];
  };
  return { ...w, store, relay, access, open, opened, machineRow, deliver, link };
};

beforeEach(() => forgetLinkedForTest());

describe("エディターを開く", () => {
  it("持ち主本人が動いているセッションを開くと、ブラウザー用のチケットを返し、表には要約値だけが残る", async () => {
    const at = setup();
    const result = await at.open();
    expect(result).toMatchObject({ ok: true, item: { session_id: SES, relay_url: RELAY_URL, ticket_expires_at: new Date(at.now.ms + EDITOR_TICKET_TTL_MS).toISOString() } });
    const ticket = result.item["ticket"] as string;
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = JSON.stringify([...at.store.rows.entries()]);
    expect(stored).toContain(hashTicket(ticket));
    expect(stored).not.toContain(ticket);
    // 表 local・操作の記録・冪等の行のどこにも、チケットは残らない
    for (const table of ["local", "audit", "idempotency"] as const) expect(JSON.stringify(at.table.rows(table))).not.toContain(ticket);
    expect(await readEditors(at.db, MCH)).toMatchObject([{ editor_id: result.item["editor_id"], session_id: SES, team_id: TEAM, runtime_ticket: "pending" }]);
  });

  it("ほかの人には 404、委任には 403 を返し、エディターを作らない", async () => {
    const at = setup();
    expect(await at.open(human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await at.open(delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(at.store.rows.size).toBe(0);
    expect(await readEditors(at.db, MCH)).toEqual([]);
  });

  it("持ち主がチームの席を失った・使用するチームから外した・動いていない・つながっていない・受けられない版・中継の無い設置では断る", async () => {
    const seatless = setup();
    await seatless.unseat(TEAM, OWNER);
    expect(await seatless.open()).toEqual(refusal(404, "not_found"));

    const disabled = setup();
    disabled.machine(MCH, OWNER, { containers: "ready", runtime_features: ["editor"], enabled_team_ids: [] });
    expect(await disabled.open()).toEqual(refusal(409, "team_not_enabled"));

    const stopped = setup();
    stopped.session({ state: "stopped" });
    expect(await stopped.open()).toEqual(refusal(409, "state_mismatch"));

    const offline = setup();
    offline.machine(MCH, OWNER, { containers: "ready", runtime_features: ["editor"], last_heartbeat_at: "2026-01-01T00:00:00.000Z" });
    expect(await offline.open()).toEqual(refusal(409, "containers_unavailable"));

    expect(await setup({ features: [] }).open()).toEqual(refusal(409, "runtime_outdated"));
    expect(await setup({ editors: false }).open()).toEqual(refusal(409, "editors_unavailable"));
  });
});

describe("nd ランタイムへのチケット", () => {
  it("指示を受け取るときに nd ランタイム用のチケットを作って 1 回だけ渡し、2 つのチケットで中継が結べる", async () => {
    const at = setup();
    const { editor_id, ticket } = await at.opened();
    expect(await hasPendingEditors(at.db, MCH, at.now.ms)).toBe(true);
    const handed = await at.deliver();
    expect(handed).toEqual([{ session_id: SES, editor_id, repository: "acme/Web", relay_url: RELAY_URL, ticket: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) }]);
    const runtimeTicket = handed[0]!.ticket;
    expect(runtimeTicket).not.toBe(ticket);
    expect(JSON.stringify([...at.store.rows.entries()])).not.toContain(runtimeTicket);
    // 渡すのは 1 回だけ
    expect(await at.deliver()).toEqual([]);
    expect(await hasPendingEditors(at.db, MCH, at.now.ms)).toBe(false);
    expect(await at.link(ticket, runtimeTicket)).toEqual([200, 200]);
    // 使い終えたチケットでは、もうつながらない
    expect(await at.link(ticket, runtimeTicket)).toEqual([401, 401]);
  });

  it("ブラウザーのチケットが切れた後と、止まったセッションのエディターは渡さずに閉じる", async () => {
    const at = setup();
    await at.opened();
    at.now.ms += EDITOR_TICKET_TTL_MS;
    expect(await hasPendingEditors(at.db, MCH, at.now.ms)).toBe(false);
    expect(await at.deliver()).toEqual([]);
    expect(await readEditors(at.db, MCH)).toEqual([]);
    expect(at.store.rows.size).toBe(1); // 残るのはブラウザーの使えないチケット（TTL で消える）だけ
  });
});

describe("移動済みのセッションの一覧だけの接続", () => {
  const FEATURES = ["editor", "carry_list"];
  const movedSetup = ({ on = true, features = FEATURES } = {}) => {
    const at = setup({ features });
    at.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "session_move", on, updated_at: "2026-12-01T00:00:00.000Z" }));
    at.session({ state: "moved" });
    return at;
  };

  it("持ち主本人が開け、一覧だけの接続である印を付けて渡す。動いているセッションには付けない", async () => {
    const at = movedSetup();
    const { editor_id, ticket } = await at.opened();
    const handed = await at.deliver();
    expect(handed).toMatchObject([{ editor_id, session_id: SES, carry_only: true }]);
    expect(await at.link(ticket, handed[0]!.ticket)).toEqual([200, 200]);

    const running = setup({ features: FEATURES });
    await running.opened();
    expect((await running.deliver())[0]).not.toHaveProperty("carry_only");
  });

  it("フィーチャートグル session_move が Off の間は、今までと同じく state_mismatch で断る", async () => {
    const at = movedSetup({ on: false });
    expect(await at.open()).toEqual(refusal(409, "state_mismatch"));
    expect(at.store.rows.size).toBe(0);
  });

  it("移動済みでない止まったセッションは、On でも開けない", async () => {
    const at = movedSetup();
    at.session({ state: "stopped" });
    expect(await at.open()).toEqual(refusal(409, "state_mismatch"));
  });

  it("ほかの人には 404、委任には 403 を返す", async () => {
    const at = movedSetup();
    expect(await at.open(human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await at.open(delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
  });

  it("一覧に答えられない nd ランタイムでは開けず、開いた後に前の版へ戻っていれば、指示を渡さずに閉じる", async () => {
    expect(await movedSetup({ features: ["editor", "session_move"] }).open()).toEqual(refusal(409, "runtime_outdated"));
    const at = movedSetup();
    await at.opened();
    expect(await editorInstructions(at.access, at.db, { ...at.machineRow(), runtime_features: ["editor", "session_move"] }, at.now.ms)).toEqual([]);
    expect(await readEditors(at.db, MCH)).toEqual([]);
  });

  it("期限を延ばせないので、15 分で終わる", async () => {
    const at = movedSetup();
    const { editor_id } = await at.opened();
    expect(await at.call(human(OWNER), "session_editors.extend", { ...TARGET, editor_id }, false)).toEqual(refusal(409, "editor_closed"));
  });
});

describe("切るとき", () => {
  // 開いて両端を結び、中継の 2 つの接続の ID を返す
  const linked = async (at: ReturnType<typeof setup>) => {
    const { editor_id, ticket } = await at.opened();
    const [handed] = await at.deliver();
    expect(await at.link(ticket, handed!.ticket)).toEqual([200, 200]);
    return editor_id;
  };
  const cut = ["runtime-conn=", "browser-conn="];

  it("パネルを閉じると、両方の接続を切り、行を消す。2 回目も同じ結果", async () => {
    const at = setup();
    const editor_id = await linked(at);
    expect(await at.call(human(OWNER), "session_editors.close", { ...TARGET, editor_id }, false)).toEqual({ ok: true, item: { editor_id } });
    expect(at.relay.deleted.sort()).toEqual([...cut].sort());
    expect(await readEditors(at.db, MCH)).toEqual([]);
    expect(await at.call(human(OWNER), "session_editors.close", { ...TARGET, editor_id }, false)).toEqual({ ok: true, item: { editor_id } });
    expect(await at.call(human(MEMBER), "session_editors.close", { ...TARGET, editor_id }, false)).toEqual(refusal(404, "not_found"));
  });

  it("セッションの停止と削除で切る", async () => {
    for (const kind of ["stop", "delete"] as const) {
      const at = setup();
      await linked(at);
      expect(await at.call(human(OWNER), `session_containers.${kind}`, TARGET, false)).toMatchObject({ ok: true });
      expect(at.relay.deleted.sort()).toEqual([...cut].sort());
      expect(await readEditors(at.db, MCH)).toEqual([]);
    }
  });

  it("nd ランタイムがセッションの停止を知らせたときも切る（停止の経路によらない）", async () => {
    const at = setup();
    await linked(at);
    at.session({ instruction: "stop", state: "stopping", step: "stop" });
    const report = { session_id: SES as Id<"ses">, generation: 1, kind: "stopped" } as SessionReport;
    expect(await sessionReportsCreate(at.db, MCH, [report], at.now.ms, at.access)).toEqual(["recorded"]);
    expect(at.relay.deleted.sort()).toEqual([...cut].sort());
  });

  it("持ち主が席を外れたら、次のハートビートで切る", async () => {
    const at = setup();
    await linked(at);
    await at.unseat(TEAM, OWNER);
    await containersHeartbeat(at.db, { machineId: MCH, userId: OWNER }, [{ session_id: SES as Id<"ses">, state: "running" }], at.now.ms, at.access);
    expect(at.relay.deleted.sort()).toEqual([...cut].sort());
  });

  it("使用するチームから外したら切る", async () => {
    const at = setup();
    await linked(at);
    expect(await at.call(human(OWNER), "machine_teams.update", { machine_id: MCH, team_id: TEAM, use: "off_keep" }, false)).toMatchObject({ ok: true });
    expect(at.relay.deleted.sort()).toEqual([...cut].sort());
  });

  it("マシンの登録を解除したら、そのマシンのすべてを切る", async () => {
    const at = setup();
    await linked(at);
    const handler = machinesDeleteHandler({ editors: at.access });
    const ctx = { principal: human(OWNER), db: at.db, clock: at.clock, requestScope: new Map() } as unknown as Parameters<typeof handler>[1];
    expect((await handler({ machine_id: MCH, removal_kind: "uninstalled" }, ctx)).result).toMatchObject({ ok: true });
    expect(at.relay.deleted.sort()).toEqual([...cut].sort());
  });

  it("サインアウトでは、そのサインインで開いたものだけを切り、連携の解除ではその主体で開いたものをすべて切る", async () => {
    const at = setup();
    const other = { ...human(OWNER), sessionId: "session-2" } as ReturnType<typeof human>;
    const first = await linked(at);
    const second = await at.open(other);
    expect(second).toMatchObject({ ok: true });
    expect(await readEditors(at.db, MCH)).toEqual(expect.arrayContaining([expect.objectContaining({ editor_id: first, cognito_sub: `sub-${OWNER}`, login_session_id: "session-1" })]));

    expect(await closeLoginLinks({ access: at.access, db: at.db, nowMs: at.now.ms }, OWNER, { cognitoSub: `sub-${OWNER}`, sessionId: "session-1" })).toBe(1);
    expect(at.relay.deleted.sort()).toEqual([...cut].sort());
    expect((await readEditors(at.db, MCH)).map((row) => row.editor_id)).toEqual([second.item["editor_id"]]);

    // ほかの主体のものは切らない
    expect(await closeLoginLinks({ access: at.access, db: at.db, nowMs: at.now.ms }, OWNER, { cognitoSub: "sub-other" })).toBe(0);
    expect(await closeLoginLinks({ access: at.access, db: at.db, nowMs: at.now.ms }, OWNER, { cognitoSub: `sub-${OWNER}` })).toBe(1);
    expect(await readEditors(at.db, MCH)).toEqual([]);
  });

  it("ほかの人がセッションを止めようとしても、エディターは切れない", async () => {
    const at = setup();
    await linked(at);
    expect(await at.call(human(MEMBER), "session_containers.stop", TARGET, false)).toEqual(refusal(404, "not_found"));
    expect(at.relay.deleted).toEqual([]);
  });
});

describe("期限を延ばす", () => {
  const TEN_MINUTES = 10 * 60_000;
  const extend = (at: ReturnType<typeof setup>, editor_id: string, principal = human(OWNER)) => at.call(principal, "session_editors.extend", { ...TARGET, editor_id }, false);

  it("パネルを開いている間に 10 分ごとに延ばすと、15 分を過ぎても結んだ接続の期限が切れない。表 local の行も同じだけ残る", async () => {
    const at = setup();
    const { editor_id, ticket } = await at.opened();
    const [handed] = await at.deliver();
    expect(await at.link(ticket, handed!.ticket)).toEqual([200, 200]);
    for (let round = 0; round < 3; round += 1) {
      at.now.ms += TEN_MINUTES;
      expect(await extend(at, editor_id)).toEqual({ ok: true, item: { editor_id, link_expires_at: new Date(at.now.ms + EDITOR_LINK_TTL_MS).toISOString() } });
      expect((await at.store.editor(editor_id))?.linkExpiresAtMs).toBe(at.now.ms + EDITOR_LINK_TTL_MS);
      expect(await readEditors(at.db, MCH)).toMatchObject([{ editor_id, expire_at: Math.ceil((at.now.ms + EDITOR_LINK_TTL_MS) / 1000) + 3_600 }]);
    }
    // 開いてから 30 分たっても、中継が切る理由が無い
    expect(at.relay.deleted).toEqual([]);
  });

  it("延ばさなければ 15 分で期限を過ぎ、その後は延ばせない（閉じる合図が届かなかったとき）", async () => {
    const at = setup();
    const { editor_id } = await at.opened();
    at.now.ms += EDITOR_LINK_TTL_MS;
    expect(await extend(at, editor_id)).toEqual(refusal(409, "editor_closed"));
  });

  it("閉じたエディターは延ばさない。ほかの人には 404、委任には 403 を返す", async () => {
    const at = setup();
    const { editor_id } = await at.opened();
    expect(await extend(at, editor_id, human(MEMBER))).toEqual(refusal(404, "not_found"));
    expect(await extend(at, editor_id, delegation(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.call(human(OWNER), "session_editors.close", { ...TARGET, editor_id }, false)).toMatchObject({ ok: true });
    expect(await extend(at, editor_id)).toEqual(refusal(409, "editor_closed"));
  });
});

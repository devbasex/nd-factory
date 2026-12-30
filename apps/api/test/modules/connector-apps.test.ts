import { CONNECTORS, type OauthConnector } from "@nd-factory/contracts/connectors";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorAppCodec, connectorAppKey, type ConnectorAppRow, type ConnectorConnectionRow, connectorConnectionWriterOf, connectorValueKey } from "@nd-factory/contracts/rows/connectors";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { API_FN_CONNECTOR_GRANTS, MACHINE_API_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createConnectorCipher } from "../../src/modules/connectors/cipher.ts";
import { clientOf } from "../../src/modules/connectors/clients.ts";
import { createConnectorStore } from "../../src/modules/connectors/store.ts";
import { type ConnectorCaller, readUsableConnector } from "../../src/modules/local/connector-proofs.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { AT, base, CAP, CNN, fakeKms } from "./connector-harness.ts";
import { delegation, human, MEMBER, mission, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, world } from "./world.ts";

// チームのアプリの登録の操作（docs/nd-factory/connector-connections.md の「チームのアプリの操作」）。偽にするのは表の中身と KMS だけである

// チームの登録が要る種類は、まだ宣言に無い。Notion の宣言を、チームのアプリでつなぐ形に変えて確かめる
const notion = CONNECTORS.find(({ id }) => id === "notion") as { app: OauthConnector["app"] };
const declared = notion.app;
beforeEach(() => void (notion.app = "team"));
afterEach(() => void (notion.app = declared));

const [ME, HIM] = [human(OWNER), human(MEMBER)];
const NOTION = { team_id: TEAM, connector: "notion" } as const;
const FIRST = { client_id: "acme-client-1", client_secret: "acme-secret-1" };
const SECOND = { client_id: "acme-client-2", client_secret: "acme-secret-2" };

function setup({ on = ["connectors", "connectors.notion"] }: { on?: readonly string[] } = {}) {
  const cipher = createConnectorCipher("acme-key", fakeKms());
  const lines: string[] = [];
  const w = world({ sealAppSecret: cipher.sealAppSecret, logSink: (line) => lines.push(line) });
  for (const name of on) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: true, updated_at: AT }));
  // 表 connectors は、スタックが api-fn に許す操作の外を拒む
  const others = Object.fromEntries(["users", "teams", "projects", "saas", "audit", "idempotency", "secrets", "local"].map((name) => [name, [...MACHINE_API_GRANTS.local!]]));
  Object.assign(w.deps, { db: grantedDb(w.db, { ...others, connectors: API_FN_CONNECTOR_GRANTS }) });

  const create = (item: object = FIRST, by: Principal = ME) => w.call(by, "connector_apps.create", { ...NOTION, ...item });
  const update = (item: object, by: Principal = ME) => w.read(by, "connector_apps.update", { ...NOTION, version: 1, ...item });
  const remove = (item: object = {}, by: Principal = ME) => w.read(by, "connector_apps.delete", { ...NOTION, version: 1, ...item });
  const list = (by: Principal = ME) => w.read(by, "connector_apps.list", { team_id: TEAM });
  const rows = () => structuredClone(w.table.rows("connectors"));
  const app = () => w.table.row("connectors", connectorAppKey({ holder_id: TEAM, connector: "notion" })) as unknown as ConnectorAppRow;

  /** 今の登録で接続を結ぶ */
  const connect = () => {
    const connection: ConnectorConnectionRow = { ...base, connection_id: CNN, holder_id: OWNER, connector: "notion", app: { kind: "team", team_id: TEAM, app_id: app().app_id }, access: "read", state: "connected", connected_at: AT, updated_at: AT };
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf(connection), connection));
    return connection;
  };
  // 中継が呼び出しのたびに行う確かめを、2 つのチームのセッションから行う
  const flags = featureFlagsOf(w.db, w.clock, w.log);
  const usable = () =>
    Promise.all(
      [TEAM, OTHER_TEAM].map(async (teamId) => {
        const caller: ConnectorCaller = { userId: OWNER, sessionId: SES, teamId, projectId: PRJ, accountGroup: undefined };
        const found = await readUsableConnector(w.db, flags, caller, "notion", async () => false);
        return found.ok ? "ok" : found.refusal;
      }),
    );
  /** 中継が、接続の token の更新に添えるアプリの ID と秘密 */
  const clientFor = (connection: Parameters<typeof clientOf>[1]) => clientOf({ store: createConnectorStore(w.db), cipher }, connection);
  return { ...w, lines, create, update, remove, list, rows, app, connect, usable, clientFor };
}

describe("チームのアプリの登録", () => {
  it("オーナーが登録すると、メンバーにも登録の有無が見え、秘密は登録とは別の行に暗号化して置かれる", async () => {
    const w = setup();
    expect(await w.list(HIM)).toMatchObject({ ok: true, items: [] });
    const created = await w.create();
    expect(created).toMatchObject({ ok: true, item: { connector: "notion", version: 1 } });
    expect(await w.list(HIM)).toMatchObject({ items: [created.item] });
    expect(w.app()).toMatchObject({ client_id: FIRST.client_id, updated_by: OWNER });
    expect(w.table.row("connectors", connectorValueKey({ holder_id: TEAM, target_id: w.app().app_id }))).toMatchObject({ ciphertext: expect.any(Uint8Array) });
    expect(await w.clientFor(w.connect())).toEqual(FIRST);
  });

  it("メンバーと委任は変えられず、チームの外の人には在ることも見えない", async () => {
    const w = setup();
    await w.create();
    const before = w.rows();
    const refusals = async (by: Principal) => [await w.create(SECOND, by), await w.update(SECOND, by), await w.remove({}, by)];
    const outsider = human(OUTSIDER);
    expect(await refusals(HIM)).toEqual(Array(3).fill(refusal(403, "role_insufficient")));
    expect(await refusals(delegation(OWNER))).toEqual(Array(3).fill(expect.objectContaining({ status: 403, reason: "human_only" })));
    expect([...(await refusals(outsider)), await w.list(outsider)]).toEqual(Array(4).fill(refusal(404, "not_found")));
    expect(w.rows()).toEqual(before);
  });

  it("ミッションのセッションの AI は、本人と同じに登録できる", async () => {
    expect(await setup().create(FIRST, mission(OWNER))).toMatchObject({ ok: true });
  });

  it("登録がある種類を重ねて登録すると 409、チームの登録が要らない種類は 400 で断る", async () => {
    const w = setup();
    await w.create();
    expect(await w.create(SECOND)).toEqual(refusal(409, "connector_app_taken"));
    notion.app = "auto";
    expect(await setup().create()).toEqual(refusal(400, "connector_app_unneeded"));
  });
});

describe("アプリの入れ替え", () => {
  it.each([["省く", {}], ["今と同じにする", { client_id: FIRST.client_id }]])("クライアントの ID を%sと、結んだ接続は新しい秘密で使い続けられる", async (_name, same) => {
    const w = setup();
    await w.create();
    const connection = w.connect();
    expect(await w.update({ ...same, client_secret: SECOND.client_secret })).toMatchObject({ ok: true, item: { version: 2 } });
    expect(await w.usable()).toEqual(["ok", "ok"]);
    expect(await w.clientFor(connection)).toEqual({ client_id: FIRST.client_id, client_secret: SECOND.client_secret });
  });

  it("別のアプリに替えると、前のアプリで結んだ接続は使えず、前の秘密は残らない", async () => {
    const w = setup();
    await w.create();
    const connection = w.connect();
    expect(await w.update(SECOND)).toMatchObject({ ok: true, item: { version: 2 } });
    expect(await w.usable()).toEqual(["not_connected", "not_connected"]);
    expect(await w.clientFor(connection)).toBeNull();
    expect(await w.clientFor(w.connect())).toEqual(SECOND);
    expect(w.rows().filter(({ sk }) => String(sk).startsWith("VALUE#"))).toHaveLength(1);
  });

  it("見ていた版から変わっていれば 409、登録が無ければ 404 で断る", async () => {
    const w = setup();
    expect([await w.update(SECOND), await w.remove()]).toEqual(Array(2).fill(refusal(404, "not_found")));
    await w.create();
    await w.update(SECOND);
    const before = w.rows();
    expect([await w.update(FIRST), await w.remove()]).toEqual(Array(2).fill(refusal(409, "version_mismatch")));
    expect(w.rows()).toEqual(before);
  });
});

describe("アプリの登録の削除", () => {
  it("そのアプリで結んだ接続が、どのセッションでも使えなくなり、登録し直しても戻らない", async () => {
    const w = setup();
    await w.create();
    w.connect();
    expect(await w.usable()).toEqual(["ok", "ok"]);
    expect(await w.remove()).toMatchObject({ ok: true, item: { connector: "notion" } });
    expect(await w.usable()).toEqual(["not_connected", "not_connected"]);
    expect(w.rows().map(({ sk }) => sk)).toEqual([`CONNECTION#${CNN}`]);
    await w.create();
    expect(await w.usable()).toEqual(["not_connected", "not_connected"]);
  });
});

describe("守り", () => {
  it("秘密は、応答・ログ・操作の記録・冪等の記録・表の平文に出ない", async () => {
    const w = setup();
    const results = [await w.create(), await w.update({ client_secret: "acme-secret-3" }), await w.update({ ...SECOND, version: 2 }), await w.update({ client_secret: "with space", version: 3 }), await w.list()];
    expect(results.map(({ ok }) => ok)).toEqual([true, true, true, false, true]);
    expect(w.table.rows("audit").map(({ operation }) => operation)).toContain("connector_apps.create");
    // 暗号文の列は、バイト列のままでは文字を探せないので文字に直す
    const out = JSON.stringify([results, w.lines, ...(["audit", "idempotency", "connectors"] as const).map((name) => w.table.rows(name))], (_key, value: unknown) => (value instanceof Uint8Array ? Buffer.from(value).toString("latin1") : value));
    for (const secret of [FIRST.client_secret, SECOND.client_secret, "acme-secret-3", "with space"]) expect(out).not.toContain(secret);
  });

  it.each([[[]], [["connectors"]], [["connectors.notion"]]])("On のトグルが %j だけなら、登録があっても、どの操作も 404 で断って何も変えない", async (on) => {
    const w = setup({ on });
    w.table.seed("connectors", writeRow(connectorAppCodec, { ...base, app_id: CAP, holder_id: TEAM, connector: "notion", client_id: FIRST.client_id, updated_by: OWNER, updated_at: AT }));
    const before = w.rows();
    expect([await w.list(), await w.create(), await w.update(SECOND), await w.remove()]).toEqual(Array(4).fill(refusal(404, "feature_disabled")));
    expect(w.rows()).toEqual(before);
  });
});

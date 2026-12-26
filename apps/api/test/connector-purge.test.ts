import { Writable } from "node:stream";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectorAppCodec, connectorConnectionCodec, type ConnectorConnectionRow, connectorContextOf, connectorLimitCodec, connectorValueCodec } from "@nd-factory/contracts/rows/connectors";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import type { Db } from "@nd-factory/core/db";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it, vi } from "vitest";
import { CONNECTOR_FN_GRANTS } from "../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../packages/core/test/fakes/granted-db.ts";
import { createConnectorCipher } from "../src/modules/connectors/cipher.ts";
import { featureFlagsOf } from "../src/modules/saas/flags.ts";
import { sealEnvelope } from "../src/modules/secrets/envelope.ts";
import { AT, base, CAP, fakeKms } from "./modules/connector-harness.ts";
import { MEMBER, OTHER_TEAM, OWNER, TEAM, uuid, world } from "./modules/world.ts";

// 退会・席を外れたとき・チームの削除の後の、取り消しと削除（docs/nd-factory/connectors.md の「消し方」）。スケジュールの入力で起点を呼び、
// 偽にするのは表の中身・KMS・相手だけである

vi.hoisted(() => {
  Object.assign(globalThis, { awslambda: { streamifyResponse: (handler: unknown) => handler } });
});
const { createConnectorHandler } = await import("../src/entries/connector-fn.ts");

const REVOKE_URL = "https://mcp.notion.com/token";
const [AUTO, BY_TEAM] = [`cnn_${uuid(0x71)}`, `cnn_${uuid(0x72)}`] as const;
const TEAM_APP = { kind: "team", team_id: TEAM, app_id: CAP } as const;

async function setup(answer: () => Response | Promise<Response> = () => new Response(null, { status: 200 })) {
  const { table, clock } = world();
  const kms = fakeKms();
  const cipher = createConnectorCipher("acme-key", kms);
  table.seed("users", { pk: `USER#${OWNER}`, sk: "USER" });
  table.seed("users", { pk: `USER#${MEMBER}`, sk: "USER" });

  async function connect(connection_id: `cnn_${string}`, over: Partial<ConnectorConnectionRow> = {}) {
    const row = { ...base, connection_id, holder_id: MEMBER, connector: "notion", app: { kind: "auto", client_id: "client-1" }, access: "read", state: "connected", connected_at: AT, updated_at: AT, ...over } as ConnectorConnectionRow;
    table.seed("connectors", writeRow(connectorConnectionCodec, row));
    const ref = { holder_id: row.holder_id, target_id: connection_id } as const;
    const ciphertext = await cipher.seal({ access_token: `access-${connection_id}`, refresh_token: `refresh-${connection_id}` }, { ...ref, connector: "notion" });
    table.seed("connectors", writeRow(connectorValueCodec, { ...base, ...ref, ciphertext, updated_at: AT }));
  }
  await connect(AUTO);
  await connect(BY_TEAM, { app: TEAM_APP });
  const app = { holder_id: TEAM, target_id: CAP } as const;
  table.seed("connectors", writeRow(connectorAppCodec, { ...base, app_id: CAP, holder_id: TEAM, connector: "notion", client_id: "team-client", updated_by: OWNER, updated_at: AT }));
  table.seed("connectors", writeRow(connectorValueCodec, { ...base, ...app, ciphertext: await sealEnvelope("acme-key", kms, Buffer.from("team-secret"), connectorContextOf({ ...app, connector: "notion" })), updated_at: AT }));
  for (const holder_id of [TEAM, OTHER_TEAM]) table.seed("connectors", writeRow(connectorLimitCodec, { ...base, holder_id, connector: "notion", limit: "read_only", updated_by: OWNER, updated_at: AT }));

  const keys = () => table.rows("connectors").map((row) => `${String(row["pk"])} ${String(row["sk"])}`).sort();
  // 相手が受けた取り消しと、そのときに接続の行があったか
  const revoked: { form: Record<string, string>; rowsLeft: number }[] = [];
  const lines: string[] = [];
  const faults: { scan?: Db["scan"] } = {};
  const allowed = grantedDb(table.db, CONNECTOR_FN_GRANTS);
  const db: Db = { ...allowed, scan: (...args) => (faults.scan ?? allowed.scan)(...args) };
  const log = createLogger({ request_id: "-", fn: "connector-fn", endpoint: "mcp" }, (line) => lines.push(line));
  const fetch = async (url: string | URL, init?: RequestInit) => {
    expect(String(url)).toBe(REVOKE_URL);
    revoked.push({ form: Object.fromEntries(new URLSearchParams(String(init?.body))), rowsLeft: keys().length });
    return answer();
  };
  const handler = createConnectorHandler(() => ({ db, flags: featureFlagsOf(db, clock, log), cipher, webOrigin: "https://nd.example.com", clock, logFor: () => log, fetch }));
  let ended = 0;
  const purge = (remainingMs = 300_000) =>
    handler({ scheduled: "purge" }, () => new Writable({ write: (_chunk, _encoding, done) => done(), final: (done) => ((ended += 1), done()) }), () => remainingMs);

  const seat = (added_at: string) => table.seed("teams", writeRow(seatCodec, { ...base, team_id: TEAM, user_id: MEMBER, role: "member", added_at }));
  const leaveSeat = () => table.remove("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${MEMBER}` });
  const deleteTeam = () => table.remove("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" });
  const deleteUser = () => table.remove("users", { pk: `USER#${MEMBER}`, sk: "USER" });
  return { table, connect, keys, revoked, lines, faults, purge, seat, leaveSeat, deleteTeam, deleteUser, ended: () => ended };
}

const rowsOf = (connection: string) => [`HOLDER#${MEMBER} CONNECTION#${connection}`, `HOLDER#${MEMBER} VALUE#${connection}`];
const TEAM_ROWS = [`HOLDER#${TEAM} APP#notion`, `HOLDER#${TEAM} LIMIT#notion`, `HOLDER#${TEAM} VALUE#${CAP}`];
const OTHER_LIMIT = `HOLDER#${OTHER_TEAM} LIMIT#notion`;
const tokensOf = (w: Awaited<ReturnType<typeof setup>>) => w.revoked.map(({ form }) => form["token"]).sort();
const bothOf = (connection: string) => [`access-${connection}`, `refresh-${connection}`];

describe("残せない接続の取り消しと削除", () => {
  it("本人・席・チームがそろっていれば、何も取り消さず、何も消さない", async () => {
    const w = await setup();
    const before = w.keys();
    await w.purge();
    expect([w.keys(), w.revoked, w.lines, w.ended()]).toEqual([before, [], [], 1]);
  });

  it("席を外れたら、チームのアプリで結んだ接続だけを、アプリの ID と秘密を添えて取り消してから消す", async () => {
    const w = await setup();
    const before = w.keys().length;
    w.leaveSeat();
    await w.purge();
    expect(tokensOf(w)).toEqual(bothOf(BY_TEAM));
    expect(w.revoked).toEqual(w.revoked.map(({ form }) => ({ form: { ...form, client_id: "team-client", client_secret: "team-secret" }, rowsLeft: before })));
    expect(w.keys()).toEqual([...rowsOf(AUTO), ...TEAM_ROWS, OTHER_LIMIT].sort());
  });

  it("席を外れてから入り直した人の、外れる前につないだ接続も消し、入り直した後につないだ接続は残す", async () => {
    const w = await setup();
    w.seat("2026-12-12T00:00:00.000Z");
    const after = `cnn_${uuid(0x73)}` as const;
    await w.connect(after, { app: TEAM_APP, connected_at: "2026-12-12T00:00:01.000Z" });
    await w.purge();
    expect(tokensOf(w)).toEqual(bothOf(BY_TEAM));
    expect(w.keys()).toEqual([...rowsOf(AUTO), ...rowsOf(after), ...TEAM_ROWS, OTHER_LIMIT].sort());
  });

  it("チームを消したら、結んだ接続を取り消してから、接続・上限・アプリの登録と秘密を消す。席の行が残っていても消し、ほかのチームの行は残す", async () => {
    const w = await setup();
    w.deleteTeam();
    await w.purge();
    expect(tokensOf(w)).toEqual(bothOf(BY_TEAM));
    expect(w.revoked[0]!.form["client_secret"]).toBe("team-secret");
    expect(w.keys()).toEqual([...rowsOf(AUTO), OTHER_LIMIT].sort());
  });

  it("退会したら、本人の接続をすべて取り消してから消す", async () => {
    const w = await setup();
    w.deleteUser();
    await w.purge();
    expect(tokensOf(w)).toEqual([...bothOf(AUTO), ...bothOf(BY_TEAM)].sort());
    expect(w.revoked.find(({ form }) => form["token"] === `refresh-${AUTO}`)!.form).toEqual({ token: `refresh-${AUTO}`, token_type_hint: "refresh_token", client_id: "client-1" });
    expect(w.keys()).toEqual([...TEAM_ROWS, OTHER_LIMIT].sort());
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["相手が断っても", () => Response.json({ error: "invalid_client", detail: "peer-detail" }, { status: 400 })],
    ["相手につながらなくても", () => Promise.reject(new Error("peer-detail"))],
  ])("取り消しは、%s接続を消し、届かなかった数だけをログに残す", async (_name, answer) => {
    const w = await setup(answer);
    w.deleteUser();
    await w.purge();
    expect(w.revoked.length).toBeGreaterThan(0);
    expect(w.keys()).toEqual([...TEAM_ROWS, OTHER_LIMIT].sort());
    const out = w.lines.join("\n");
    expect(out).toContain('"unrevoked":2');
    expect(out).not.toMatch(/peer-detail|access-cnn|refresh-cnn|team-secret/);
  }, 30_000);

  it("取り消す間に token が更新された接続は消さず、チームの登録も残し、次の回が新しい token を取り消してから消す", async () => {
    let refreshOnce = async () => {};
    const w = await setup(async () => (await refreshOnce(), new Response(null, { status: 200 })));
    refreshOnce = async () => {
      refreshOnce = async () => {};
      const key = { pk: `HOLDER#${MEMBER}`, sk: `VALUE#${BY_TEAM}` };
      w.table.seed("connectors", { ...w.table.row("connectors", key)!, version: 2 });
    };
    w.deleteTeam();
    await w.purge();
    expect(w.keys()).toEqual(expect.arrayContaining([...rowsOf(BY_TEAM), ...TEAM_ROWS]));
    await w.purge();
    expect(w.revoked).toHaveLength(4);
    expect(w.keys()).toEqual([...rowsOf(AUTO), OTHER_LIMIT].sort());
  });

  it("残り時間が足りなければ、何も取り消さず、何も消さない", async () => {
    const w = await setup();
    const before = w.keys();
    w.deleteUser();
    w.deleteTeam();
    await w.purge(59_000);
    expect([w.keys(), w.revoked, w.ended()]).toEqual([before, [], 1]);
  });

  it("表を読めなくても例外を投げず、ログに例外の名前だけを残す", async () => {
    const w = await setup();
    w.faults.scan = () => Promise.reject(Object.assign(new Error("secret-detail"), { name: "ValidationException" }));
    await w.purge();
    expect(w.lines.join()).toContain("ValidationException");
    expect(w.lines.join()).not.toContain("secret-detail");
    expect(w.ended()).toBe(1);
  });
});

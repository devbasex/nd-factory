import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { NdfSettingReportRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, type NdfSettingDefinition, type NdfSettingReading, type NdfSettingRule, type PlaceEntry } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { createDb, TABLE_PURPOSES, type TableNames } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { sessionInstructions, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { ndfSettingReportsCreate, ndfSettingsViewed } from "../../src/modules/local/ndf-settings.ts";
import { bodyOf, fakeConnections, machineRowNow, MCH as ENDPOINT_MCH, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OWNER, PRJ, uuid, world } from "./world.ts";

// ndf設定の受け取りと読み出し（#752。detail/ndf-settings.md）

const DIGEST = "d".repeat(64);
const DEFINITIONS: NdfSettingDefinition[] = [{ key: "sample.limit", description: "見本の上限", description_en: null, unit: "件", class: "normal", scopes: ["user", "pc"], pending: false }];
const reading = (place: string, over: Partial<NdfSettingReading> = {}): NdfSettingReading => ({
  place,
  ndf_version: "12.3.19",
  definitions_digest: DIGEST,
  problem: null,
  values: [{ key: "sample.limit", scope: "pc", value: "3", path: "~/.config/ndf/settings/pc.json", merged: [], unused: [{ scope: "default", value: "5", path: null, reason: "overridden" }] }],
  unknown: [],
  read_at: "2026-12-10T00:00:00.000Z",
  ...over,
});
const delegated = delegation(OWNER);
if (delegated.kind !== "delegation") throw new Error("委任でない");
const withMachines: Principal = { ...delegated, scope: { ...delegated.scope, localMachines: true } };

const setup = () => {
  const connections = fakeConnections();
  const w = world({ connections });
  w.machine(MCH, OWNER, { containers: "ready" });
  w.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(w.now.ms).toISOString(), expire_at: Math.floor(w.now.ms / 1000) + 3600 }));
  const read = async (place: string, principal: Principal = human(OWNER)) => (await w.read(principal, "ndf_settings.list", { machine_id: MCH, place })).items;
  const places: PlaceEntry[] = [];
  const report = (request: NdfSettingReportRequest) => ndfSettingReportsCreate(w.db, { machine_id: MCH, places }, request, w.now.ms);
  const session = async (): Promise<Id<"ses">> => {
    const created = await w.call(human(OWNER), "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web" });
    expect(created).toMatchObject({ ok: true });
    return created.item["session_id"] as Id<"ses">;
  };
  return { w, connections, places, read, report, session };
};

// 本物の文書のクライアントで行を変換し、送る手前で止める Db。認証情報は変換の前に読まれるので、環境に頼らず偽の値を渡す
const marshallingDb = () => {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-west-2", credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret" } }), { marshallOptions: { removeUndefinedValues: true } });
  client.middlewareStack.add(() => async () => ({ output: { $metadata: {} }, response: {} }), { step: "build" });
  return createDb(client, Object.fromEntries(TABLE_PURPOSES.map((purpose) => [purpose, purpose])) as TableNames);
};

describe("読み取りを残して返す", () => {
  it("持ち主と、手元のマシンを選んだ委任だけが、届いた値・定義・時刻を読める。まだ届いていない場所は空", async () => {
    const at = setup();
    expect(await at.read("pc")).toEqual([]);
    expect(await at.report({ reading: reading("pc"), definitions: DEFINITIONS })).toEqual({ result: "recorded", definitions_wanted: false });
    const { definitions_digest: _digest, ...values } = reading("pc");
    const item = { machine_id: MCH, ...values, definitions: DEFINITIONS, received_at: new Date(at.w.now.ms).toISOString() };
    expect(await at.read("pc")).toEqual([item]);
    expect(await at.read("pc", withMachines)).toEqual([item]);
    expect(await at.read("pc", delegated)).toEqual([]);
    expect(await at.read("pc", human(MEMBER))).toEqual([]);
  });

  it("定義の本体は、持っていないときと、期限の半分を過ぎたときだけ求める。届くまでは定義なしで値を返す", async () => {
    const at = setup();
    expect(await at.report({ reading: reading("pc") })).toEqual({ result: "recorded", definitions_wanted: true });
    expect(await at.read("pc")).toMatchObject([{ definitions: null, values: [{ key: "sample.limit" }] }]);
    await at.report({ reading: reading("pc"), definitions: DEFINITIONS });
    expect(await at.report({ reading: reading("pc") })).toMatchObject({ definitions_wanted: false });
    at.w.now.ms += 16 * 86_400_000;
    expect(await at.report({ reading: reading("pc") })).toMatchObject({ definitions_wanted: true });
  });

  it("nd ランタイムが数えた残りの数を、持ち主にだけ返す。数を送らない前の版の読み取りでは付けない", async () => {
    const at = setup();
    const rest = { definitions: 1, values: 2, unknown: 3 };
    const values = reading("pc").values.map((value) => ({ ...value, rest: { unused: 4 } }));
    await at.report({ reading: reading("pc", { values, rest }), definitions: DEFINITIONS.map((d) => ({ ...d, scopes_rest: 5 })) });
    expect(await at.read("pc")).toMatchObject([{ rest, values: [{ rest: { unused: 4 } }], definitions: [{ scopes_rest: 5 }] }]);
    expect(await at.read("pc", human(MEMBER))).toEqual([]);
    await at.report({ reading: reading("pc"), definitions: DEFINITIONS });
    expect((await at.read("pc"))[0]).not.toHaveProperty("rest");
  });

  it("読めなかった場所は、理由と版を返す", async () => {
    const at = setup();
    const problem = { code: "unsupported", text: "" } as const;
    expect(await at.report({ reading: reading("pc", { ndf_version: "12.2.9", definitions_digest: null, problem, values: [] }) })).toEqual({ result: "recorded", definitions_wanted: false });
    expect(await at.read("pc")).toMatchObject([{ ndf_version: "12.2.9", definitions: null, problem, values: [] }]);
  });

  it("知らないセッションと開発コンテナの値は残さない。マシンが知らせた開発コンテナの値は残す", async () => {
    const at = setup();
    for (const place of [`ses_${uuid(0x99)}`, "dev-a1b2c3"]) expect(await at.report({ reading: reading(place) })).toEqual({ result: "closed", definitions_wanted: false });
    at.places.push({ container_id: "dev-a1b2c3", container_name: "dev-1", state: "running", last_seen_at: "2026-12-10T00:00:00.000Z" });
    expect(await at.report({ reading: reading("dev-a1b2c3") })).toMatchObject({ result: "recorded" });
    expect(await at.read("dev-a1b2c3")).toHaveLength(1);
  });

  it("セッションを削除すると、値も消える", async () => {
    const at = setup();
    const id = await at.session();
    const row = () => at.w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as never;
    const done = async (kind: "running" | "deleted") => sessionReportsCreate(at.w.db, MCH, [{ session_id: id, generation: (await sessionInstructions(at.w.db, row(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, nowMs: at.w.now.ms })).instructions[0]?.generation ?? 1, kind }], at.w.now.ms);
    expect(await done("running")).toEqual(["recorded"]);
    await at.report({ reading: reading(id) });
    expect(await at.read(id)).toHaveLength(1);
    await at.w.call(human(OWNER), "session_containers.delete", { machine_id: MCH, session_id: id }, false);
    expect(await done("deleted")).toEqual(["recorded"]);
    expect(await at.read(id)).toEqual([]);
    expect(await at.report({ reading: reading(id) })).toMatchObject({ result: "closed" });
  });
});

describe("見ている間だけ読み直しを頼む", () => {
  it("場所を開くと PC に知らせ、見ている間はその場所を返し、見なくなると返さない。委任の読み出しでは頼まない", async () => {
    const at = setup();
    const viewed = () => ndfSettingsViewed(at.w.db, MCH, at.w.now.ms);
    await at.read("pc", withMachines);
    expect(await viewed()).toBeNull();
    await at.read("pc");
    expect(await viewed()).toBe("pc");
    expect(at.connections.posted.map((p) => JSON.parse(p.data) as unknown)).toEqual([{ type: "settings" }]);
    // 見続けている間は、知らせを重ねない
    for (let i = 0; i < 4; i += 1) {
      at.w.now.ms += 30_000;
      await at.read("pc");
    }
    expect(await viewed()).toBe("pc");
    expect(at.connections.posted).toHaveLength(1);
    const id = await at.session();
    await at.read(id);
    expect(await viewed()).toBe(id);
    expect(at.connections.posted).toHaveLength(2);
    at.w.now.ms += 76_000;
    expect(await viewed()).toBeNull();
  });
});

describe("エンドポイント machine", () => {
  it("読み取りを受けて定義の本体を求める。形の違う本文は 400 にして何も残さない", async () => {
    const e = await newEnv();
    const heartbeat = await register(e);
    const path = "/v1/machine/ndf_setting_reports/create";
    const key = { pk: `MACHINE#${ENDPOINT_MCH}`, sk: "NDF_VALUES#pc" };
    const bad = await send(e, { path, body: { reading: { ...reading("pc"), values: [{ key: "sample.limit", scope: "pc", value: null, path: null, merged: [], unused: [] }] } }, token: heartbeat.token, nonce: heartbeat.nonce });
    expect(bad.statusCode).toBe(400);
    expect(e.table.row("local", key)).toBeUndefined();
    const ok = await send(e, { path, body: { reading: reading("pc") }, token: heartbeat.token, nonce: heartbeat.nonce });
    expect([ok.statusCode, bodyOf(ok)["result"], bodyOf(ok)["definitions_wanted"]]).toEqual([200, "recorded", true]);
    expect(serverNonceOf(ok)).not.toBe("");
    expect(e.table.row("local", key)).toMatchObject({ place: "pc", values: [{ key: "sample.limit" }] });
    expect(machineRowNow(e)).toMatchObject({ state: "online" });
  });
  it("DynamoDB が受けない大きさの数を含む定義も、その数を外して残し 200 を返す。安全な範囲の rule はそのまま残る", async () => {
    const e = await newEnv();
    const heartbeat = await register(e);
    // 偽の表は行を DynamoDB の形に変換しないので、書く件を本物の文書のクライアントの変換にも通す
    const marshaller = marshallingDb();
    const write = e.deps.db.transactWrite.bind(e.deps.db);
    e.deps.db.transactWrite = async (items) => {
      await marshaller.transactWrite(items);
      await write(items);
    };
    const definition = (key: string, rule: NdfSettingRule): NdfSettingDefinition => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["pc"], pending: false, settable: true, rule });
    const safe: NdfSettingRule = { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER, enum: [1, 2] };
    const definitions = [
      definition("review.limits.seconds", { type: "number", exclusiveMinimum: 0, maximum: Number.MAX_VALUE }),
      definition("sample.low", { type: "number", minimum: -Number.MAX_VALUE, exclusiveMinimum: -Number.MAX_VALUE, exclusiveMaximum: Number.MAX_VALUE }),
      definition("sample.choice", { type: "number", enum: [1, Number.MAX_VALUE] }),
      definition("sample.safe", safe),
    ];
    const response = await send(e, { path: "/v1/machine/ndf_setting_reports/create", body: { reading: reading("pc"), definitions }, token: heartbeat.token, nonce: heartbeat.nonce });
    expect([response.statusCode, bodyOf(response)["result"]]).toEqual([200, "recorded"]);
    const stored = e.table.row("local", { pk: `MACHINE#${ENDPOINT_MCH}`, sk: `NDF_SCHEMA#${DIGEST}` })?.["definitions"] as NdfSettingDefinition[];
    expect(stored.map((d) => [d.key, d.rule])).toEqual([
      ["review.limits.seconds", { type: "number", exclusiveMinimum: 0 }],
      ["sample.low", { type: "number" }],
      ["sample.choice", undefined],
      ["sample.safe", safe],
    ]);
    expect(e.table.row("local", { pk: `MACHINE#${ENDPOINT_MCH}`, sk: "NDF_VALUES#pc" })).toMatchObject({ place: "pc" });
  });
});

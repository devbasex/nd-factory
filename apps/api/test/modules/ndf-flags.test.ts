import type { Id } from "@nd-factory/core/ids";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { NdfSettingDefinition, NdfSettingValue } from "@nd-factory/contracts/rows/local";
import { saasOwnerCodec, saasOwnerMarkCodec, userFlagCodec } from "@nd-factory/contracts/rows/saas";
import { describe, expect, it } from "vitest";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { ndfFlagsForMachine, ndfSettingsForMachine } from "../../src/modules/local/ndf-setting-changes.ts";
import { ndfSettingReportsCreate } from "../../src/modules/local/ndf-settings.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { bodyOf, heartbeatBody, newEnv, OWNER as MACHINE_OWNER, register, send } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, OWNER, refusal, world } from "./world.ts";

// SaaS 管理ページで決めた NDF のフラグ（#1701。docs/nd-factory/detail/saas-admin.md の「NDF のフラグ」）。フラグの名前は作り物

const AT = "2026-12-01T00:00:00.000Z";
const definition = (key: string, over: Partial<NdfSettingDefinition> = {}): NdfSettingDefinition => ({ key, description: `${key} を使うか`, description_en: `Use ${key}`, unit: null, class: "normal", scopes: ["user", "pc", "repo"], pending: false, settable: true, rule: { type: "boolean" }, ...over });
const DEFINITIONS = [
  definition("features.digest"),
  definition("features.review"),
  definition("sample.on"),
  // ユーザーのスコープに真偽で書けないものは、フラグとして編集させない
  definition("features.repo_only", { scopes: ["repo"] }),
  definition("features.level", { rule: { type: "integer" } }),
];
const READING: NdfSettingValue = { key: "features.digest", scope: "user", value: "false", path: null, merged: [], unused: [{ scope: "pc", value: "true", path: null, reason: "larger" }] };

async function setup() {
  const w = world();
  w.table.seed("saas", writeRow(saasOwnerMarkCodec, { schema_version: 1, version: 1, incarnation: INC, owners: 1, assigned_at: AT }));
  w.table.seed("saas", writeRow(saasOwnerCodec, { schema_version: 1, incarnation: INC, user_id: OWNER, added_at: AT }));
  const define = (definitions: NdfSettingDefinition[], digest = "a") =>
    ndfSettingReportsCreate(w.db, { machine_id: MCH, places: [] }, { reading: { place: "pc", ndf_version: "12.6.4", definitions_digest: digest.repeat(64), problem: null, values: [READING, { ...READING, key: "sample.on" }], unknown: [], read_at: new Date(w.now.ms).toISOString() }, definitions }, w.now.ms);
  await define(DEFINITIONS);
  const decide = (name: string, value: "on" | "off" | "unset", version: number | null = null, user_id?: Id<"usr">) =>
    w.read(human(OWNER), "saas_flags.update", { name, level: user_id === undefined ? "global" : "user", ...(user_id === undefined ? {} : { user_id }), value, version });
  const flagsOf = async (user_id: Id<"usr"> = MEMBER) => Object.fromEntries((await ndfFlagsForMachine(w.db, { user_id })).map((f) => [f.name, f.on]));
  const listed = async () => ((await w.read(human(OWNER), "saas_flags.list", {})) as unknown as { items: { name: string; kind: string }[] }).items.filter((f) => f.kind === "ndf");
  const own = (key: string, value: string) => w.call(human(OWNER), "ndf_setting_changes.create", { machine_id: MCH, scope: "user", key, value, expected: null });
  return { w, define, decide, flagsOf, listed, own };
}

describe("利用者のユーザーのスコープに渡す NDF のフラグ", () => {
  it("On・Off にしたフラグだけを渡し、決めていないフラグと nd-factory のフラグは入れない。外すと、また入らなくなる", async () => {
    const s = await setup();
    expect(await s.flagsOf()).toEqual({});
    await s.decide("notice.web_push", "on");
    await s.decide("features.digest", "off");
    expect(await s.flagsOf()).toEqual({ "features.digest": false });
    await s.decide("features.review", "on");
    expect(await s.flagsOf()).toEqual({ "features.digest": false, "features.review": true });
    expect(await s.decide("features.digest", "unset", 1)).toMatchObject({ ok: true });
    expect(await s.flagsOf()).toEqual({ "features.review": true });
  });

  it("利用者の段の値は全体の値より先に効き、その利用者の 1 つの値になる。ほかの利用者には全体の値を渡す", async () => {
    const s = await setup();
    await s.decide("features.digest", "off");
    await s.decide("features.digest", "on", null, MEMBER);
    expect([await s.flagsOf(MEMBER), await s.flagsOf(OWNER)]).toEqual([{ "features.digest": true }, { "features.digest": false }]);
  });

  it.each([
    ["on", "true", true],
    ["on", "false", false],
    ["off", "true", false],
  ] as const)("管理で %s・本人がユーザーの値に %s と書いていれば、1 つでも Off なら Off にする", async (decided, written, expected) => {
    const s = await setup();
    await s.own("features.digest", written);
    await s.decide("features.digest", decided);
    expect(await s.flagsOf(OWNER)).toEqual({ "features.digest": expected });
  });

  it("本人が書いた値は、管理で決めていなければそのまま渡す。ユーザーの設定の全体にも、管理で決めた値を合わせて渡す", async () => {
    const s = await setup();
    await s.own("sample.on", "true");
    await s.own("features.review", "true");
    expect(await s.flagsOf(OWNER)).toEqual({ "features.review": true });
    await s.decide("features.digest", "off");
    expect((await ndfSettingsForMachine(s.w.db, { machine_id: MCH, user_id: OWNER } as never, s.w.now.ms)).user).toEqual({
      version: 2,
      values: [
        { key: "features.digest", value: "false" },
        { key: "features.review", value: "true" },
        { key: "sample.on", value: "true" },
      ],
    });
  });
});

describe("SaaS 管理ページの NDF のフラグ", () => {
  it("自分のマシンの NDF の定義にあるフラグだけを、定義の説明と、NDF が答えた値・スコープ・使わなかった値のままで並べる", async () => {
    const s = await setup();
    const base = { kind: "ndf", remove_by: null, global: null, users: [] };
    expect(await s.listed()).toEqual([
      { ...base, name: "features.digest", ndf: { description: "features.digest を使うか", description_en: "Use features.digest", editable: true, readings: [{ machine_id: MCH, machine_name: "acme-pc", setting: READING }] } },
      { ...base, name: "features.review", ndf: { description: "features.review を使うか", description_en: "Use features.review", editable: true, readings: [] } },
    ]);
  });

  it.each(["features.none", "features.repo_only", "features.level", "sample.on"])("マシンの定義に無いか、ユーザーのスコープに真偽で書けない %s は 404 で断り、何も残さない", async (name) => {
    const s = await setup();
    expect(await s.decide(name, "on")).toMatchObject(refusal(404, "not_found"));
    expect(await s.flagsOf()).toEqual({});
  });

  it("定義から無くなったフラグは、変えられない行として残り、値を外すことだけができる", async () => {
    const s = await setup();
    await s.decide("features.digest", "on");
    await s.define([definition("features.review")], "b");
    expect(await s.listed()).toMatchObject([{ name: "features.digest", ndf: { editable: false } }, { name: "features.review", ndf: { editable: true } }]);
    expect(await s.decide("features.digest", "off", 1)).toMatchObject(refusal(404, "not_found"));
    expect(await s.decide("features.digest", "unset", 1)).toMatchObject({ ok: true });
    expect(await s.listed()).toMatchObject([{ name: "features.review" }]);
  });

  it("手元のマシンを範囲に入れていない委任には、マシンの定義と値を返さない", async () => {
    const s = await setup();
    const result = (await s.w.read(delegation(OWNER), "saas_flags.list", {})) as unknown as { items: { kind: string }[] };
    expect(result.items.filter((f) => f.kind === "ndf")).toEqual([]);
  });
});

describe("ハートビートの応答の ndf_features", () => {
  const seed = (e: Awaited<ReturnType<typeof newEnv>>, on: boolean, version: number) =>
    e.table.seed("saas", writeRow(userFlagCodec, { schema_version: 1, version, incarnation: INC, name: "features.digest", user_id: MACHINE_OWNER, on, updated_at: AT }));

  it("持ち主の値を載せ、値が変わると、待たせずに次の応答から新しい値を載せる。一時停止の間は載せない", async () => {
    const e = await newEnv();
    seed(e, true, 1);
    const first = await register(e);
    expect(bodyOf(first.response)["ndf_features"]).toEqual([{ name: "features.digest", on: true }]);
    seed(e, false, 2);
    const second = await send(e, { body: heartbeatBody({}, e.key), token: first.token, nonce: first.nonce });
    expect(bodyOf(second)["ndf_features"]).toEqual([{ name: "features.digest", on: false }]);
    const paused = await send(e, { body: heartbeatBody({ paused: true }, e.key), token: String(bodyOf(second)["token"] ?? first.token), nonce: String(second.headers["DPoP-Nonce"]) });
    expect(paused.statusCode).toBe(200);
    expect(bodyOf(paused)).not.toHaveProperty("ndf_features");
  });

  it("値を読めなければ、空ではなく項目ごと載せない（決めた値を消さない）", async () => {
    const e = await newEnv();
    const local = { ...createLocalMachineRoutes(e.localDeps), ndfFlagsForMachine: async () => Promise.reject(new Error("boom")) };
    const { response } = await register({ ...e, handler: createMachineHandler(e.deps, local, createApprovalMachineRoutes({ github: null })) });
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).not.toHaveProperty("ndf_features");
  });
});

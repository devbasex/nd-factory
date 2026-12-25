import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec, noticeFlagMarkCodec, userFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { FLAG_CACHE_MS, featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { whenFlagOn } from "../../src/modules/saas/index.ts";
import { bodyOf, newEnv, OWNER as MACHINE_OWNER, register } from "./machine-harness.ts";
import { delegation, human, INC, MEMBER, OWNER, refusal, world as emptyWorld } from "./world.ts";

const AT = "2026-12-01T00:00:00.000Z";

// フィーチャートグルの読み出し（feature_flags.get）・Off の機能を断る部品・ハートビートの応答（#1750）。振り分けと本物のハンドラーを偽の表の上で動かす

type World = ReturnType<typeof emptyWorld>;

// 通知のトグルの導入を終えた印
const MARK = writeRow(noticeFlagMarkCodec, { schema_version: 1, incarnation: INC, introduced_at: AT });
const world = (): World => {
  const w = emptyWorld();
  w.table.seed("saas", MARK);
  return w;
};

const putGlobal = (w: World, name: string, on: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, on, updated_at: AT }));
const putUser = (w: World, user_id: typeof OWNER, name: string, on: boolean) =>
  w.table.seed("saas", writeRow(userFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, user_id, on, updated_at: AT }));

const flagsOf = async (w: World, who = human(OWNER)) => (await w.read(who, "feature_flags.get", {})).item as { flags: { name: string; on: boolean }[] };
const onOf = (result: { flags: { name: string; on: boolean }[] }) => Object.fromEntries(result.flags.map((f) => [f.name, f.on]));

describe("feature_flags.get", () => {
  it("値の無い環境では、定義のどのフラグも Off で返す", async () => {
    expect(onOf(await flagsOf(world()))).toEqual({ "notice.web_push": false, "notice.slack": false, onboarding: false, mission_scenarios: false, local_browser: false, session_move: false, context_extension: false, element_pick: false });
  });

  it("導入の時の移行が済むまでは、値の無い通知のフラグを On とみなし、SaaS オーナーが決めた値はそのまま効く", async () => {
    const w = emptyWorld();
    putGlobal(w, "notice.slack", false);
    expect(onOf(await flagsOf(w))).toEqual({ "notice.web_push": true, "notice.slack": false, onboarding: false, mission_scenarios: false, local_browser: false, session_move: false, context_extension: false, element_pick: false });
  });

  it("呼んだ人の利用者の段が全体の値より先に効き、ほかの利用者には全体の値が効く", async () => {
    const w = world();
    putGlobal(w, "notice.web_push", false);
    putGlobal(w, "notice.slack", true);
    putUser(w, OWNER, "notice.web_push", true);
    putUser(w, OWNER, "notice.slack", false);
    expect(onOf(await flagsOf(w))).toEqual({ "notice.web_push": true, "notice.slack": false, onboarding: false, mission_scenarios: false, local_browser: false, session_move: false, context_extension: false, element_pick: false });
    expect(onOf(await flagsOf(w, human(MEMBER)))).toEqual({ "notice.web_push": false, "notice.slack": true, onboarding: false, mission_scenarios: false, local_browser: false, session_move: false, context_extension: false, element_pick: false });
  });

  it("返すのは名前と真偽だけで、ほかの利用者の On/Off と利用者の ID を含まない", async () => {
    const w = world();
    putUser(w, MEMBER, "notice.web_push", true);
    putUser(w, MEMBER, "unknown.flag", true);
    const result = await flagsOf(w);
    expect(onOf(result)).toEqual({ "notice.web_push": false, "notice.slack": false, onboarding: false, mission_scenarios: false, local_browser: false, session_move: false, context_extension: false, element_pick: false });
    for (const flag of result.flags) expect(Object.keys(flag).sort()).toEqual(["name", "on"]);
    expect(JSON.stringify(result)).not.toContain(MEMBER);
  });

  it("委任（AI のエージェント）には、委任した人に効く値を返す", async () => {
    const w = world();
    putUser(w, OWNER, "notice.web_push", true);
    expect(onOf(await flagsOf(w, delegation(OWNER)))["notice.web_push"]).toBe(true);
  });

  it("表を読めないときは、どのフラグも Off にしてログに残す", async () => {
    const w = world();
    putGlobal(w, "notice.web_push", true);
    const lines: string[] = [];
    const broken = { ...w.db, query: async () => Promise.reject(Object.assign(new Error("boom"), { name: "ProvisionedThroughputExceededException" })) };
    const flags = featureFlagsOf(broken, w.clock, createLogger({ request_id: "-", fn: "test", endpoint: "user" }, (line) => lines.push(line)));
    expect(await flags.valuesFor(OWNER)).toEqual([
      { name: "notice.web_push", on: false },
      { name: "notice.slack", on: false },
      { name: "onboarding", on: false },
      { name: "mission_scenarios", on: false },
      { name: "local_browser", on: false },
      { name: "session_move", on: false },
      { name: "context_extension", on: false },
      { name: "element_pick", on: false },
    ]);
    expect(lines.join("\n")).toContain("フィーチャートグルの値を読めず");
  });

  it("読んだ値を 30 秒使い回し、過ぎたら読み直す", async () => {
    const w = world();
    expect(onOf(await flagsOf(w))["notice.web_push"]).toBe(false);
    putGlobal(w, "notice.web_push", true);
    expect(onOf(await flagsOf(w))["notice.web_push"]).toBe(false);
    w.now.ms += FLAG_CACHE_MS;
    expect(onOf(await flagsOf(w))["notice.web_push"]).toBe(true);
  });
});

describe("whenFlagOn（Off の機能の操作を断る部品）", () => {
  const ran = async () => ({ result: { ok: true, item: { ran: true } } as const, writes: [] });
  const ctxOf = (w: World, userId = OWNER) => ({ principal: human(userId), db: w.db, clock: w.clock }) as unknown as HandlerContext;

  it("呼んだ人に Off なら、操作を動かさずに 404 feature_disabled で断る", async () => {
    const w = world();
    putUser(w, MEMBER, "notice.web_push", true);
    const guarded = whenFlagOn(featureFlagsOf(w.db, w.clock, w.log), "notice.web_push", ran);
    expect((await guarded({}, ctxOf(w))).result).toEqual(refusal(404, "feature_disabled"));
  });

  it("呼んだ人に On なら、操作をそのまま動かす", async () => {
    const w = world();
    putUser(w, OWNER, "notice.web_push", true);
    const guarded = whenFlagOn(featureFlagsOf(w.db, w.clock, w.log), "notice.web_push", ran);
    expect((await guarded({}, ctxOf(w))).result).toEqual({ ok: true, item: { ran: true } });
  });
});

describe("ハートビートの応答の feature_flags", () => {
  it("マシンの持ち主に効く値を、名前と真偽で載せる", async () => {
    const e = await newEnv();
    e.table.seed("saas", MARK);
    e.table.seed("saas", writeRow(userFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "notice.web_push", user_id: MACHINE_OWNER, on: true, updated_at: AT }));
    const { response } = await register(e);
    expect(bodyOf(response)["feature_flags"]).toEqual([
      { name: "notice.web_push", on: true },
      { name: "notice.slack", on: false },
      { name: "onboarding", on: false },
      { name: "mission_scenarios", on: false },
      { name: "local_browser", on: false },
      { name: "session_move", on: false },
      { name: "context_extension", on: false },
      { name: "element_pick", on: false },
    ]);
  });

  it("評価の部品を持たない API は載せない", async () => {
    const e = await newEnv();
    const { featureFlags: _omitted, ...withoutFlags } = e.deps;
    const { response } = await register({ ...e, handler: createMachineHandler(withoutFlags, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null })) });
    expect(bodyOf(response)).not.toHaveProperty("feature_flags");
  });
});

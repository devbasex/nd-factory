import { FEATURE_FLAG_NAMES, FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec, userFlagCodec } from "@nd-factory/contracts/rows/saas";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { HandlerContext } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { FLAG_CACHE_MS, featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { whenFlagOn } from "../../src/modules/saas/index.ts";
import { bodyOf, newEnv, OWNER as MACHINE_OWNER, register } from "./machine-harness.ts";
import { delegation, human, INC, MEMBER, OWNER, refusal, world } from "./world.ts";

const AT = "2026-12-01T00:00:00.000Z";

// フィーチャートグルの読み出し（feature_flags.get）・Off の機能を断る部品・ハートビートの応答（#1750）。振り分けと本物のハンドラーを偽の表の上で動かす

type World = ReturnType<typeof world>;

// 誰も値を決めていないときの値
const DEFAULTS = Object.fromEntries(FEATURE_FLAG_NAMES.map((name) => [name, FEATURE_FLAGS[name].defaultValue]));

const putGlobal = (w: World, name: string, on: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, on, updated_at: AT }));
const putUser = (w: World, user_id: typeof OWNER, name: string, on: boolean) =>
  w.table.seed("saas", writeRow(userFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, user_id, on, updated_at: AT }));

const flagsOf = async (w: World, who = human(OWNER)) => (await w.read(who, "feature_flags.get", {})).item as { flags: { name: string; on: boolean }[] };
const onOf = (result: { flags: { name: string; on: boolean }[] }) => Object.fromEntries(result.flags.map((f) => [f.name, f.on]));

describe("feature_flags.get", () => {
  it("値の無い環境では、定義の既定値で返す", async () => {
    expect(onOf(await flagsOf(world()))).toEqual({ "notice.web_push": true, "notice.slack": true, onboarding: true, mission_scenarios: true, local_browser: true, session_move: true, context_extension: true, element_pick: true, mission_token: true, connectors: false, "connectors.notion": false, "connectors.figma": true, "connectors.custom": true, "connectors.hubspot": false, acceptance_tests: true, message_history: true, terminal_panel: true, local_environment: true, machine_detach: true, plugins: true, session_pause: false, problem_report: false, "guide.safety_check": true, "guide.beginner_mode": false, self_diagnosis: true, pc_diagnosis_guide: true, account_groups: true, stopped_session_reading: true, mfa: false, mfa_phone: false, change_marks: true, development_start: true, status_panel: true, secret_shares: true, "connectors.google_workspace": false, first_guide: true, session_settings: true, cloud_setup: false, front_check: true, "local_environment.serve": true });
  });

  it("呼んだ人の利用者の段が全体の値より先に効き、ほかの利用者には全体の値が効く", async () => {
    const w = world();
    putGlobal(w, "notice.web_push", false);
    putGlobal(w, "notice.slack", true);
    putUser(w, OWNER, "notice.web_push", true);
    putUser(w, OWNER, "notice.slack", false);
    expect(onOf(await flagsOf(w))).toEqual({ ...DEFAULTS, "notice.web_push": true, "notice.slack": false });
    expect(onOf(await flagsOf(w, human(MEMBER)))).toEqual({ ...DEFAULTS, "notice.web_push": false, "notice.slack": true });
  });

  it("返すのは名前と真偽だけで、ほかの利用者の On/Off と利用者の ID を含まない", async () => {
    const w = world();
    putUser(w, MEMBER, "notice.web_push", false);
    putUser(w, MEMBER, "unknown.flag", true);
    const result = await flagsOf(w);
    expect(onOf(result)).toEqual(DEFAULTS);
    for (const flag of result.flags) expect(Object.keys(flag).sort()).toEqual(["name", "on"]);
    expect(JSON.stringify(result)).not.toContain(MEMBER);
  });

  it("委任（AI のエージェント）には、委任した人に効く値を返す", async () => {
    const w = world();
    putUser(w, OWNER, "notice.web_push", false);
    expect(onOf(await flagsOf(w, delegation(OWNER)))["notice.web_push"]).toBe(false);
  });

  it("表を読めないときは、既定値が On でも、どのフラグも Off にしてログに残す", async () => {
    const w = world();
    putGlobal(w, "notice.web_push", true);
    const lines: string[] = [];
    const broken = { ...w.db, query: async () => Promise.reject(Object.assign(new Error("boom"), { name: "ProvisionedThroughputExceededException" })) };
    const flags = featureFlagsOf(broken, w.clock, createLogger({ request_id: "-", fn: "test", endpoint: "user" }, (line) => lines.push(line)));
    expect(await flags.valuesFor(OWNER)).toEqual(FEATURE_FLAG_NAMES.map((name) => ({ name, on: false })));
    expect(lines.join("\n")).toContain("フィーチャートグルの値を読めず");
  });

  it("読んだ値を 30 秒使い回し、過ぎたら読み直す", async () => {
    const w = world();
    expect(onOf(await flagsOf(w))["notice.web_push"]).toBe(true);
    putGlobal(w, "notice.web_push", false);
    expect(onOf(await flagsOf(w))["notice.web_push"]).toBe(true);
    w.now.ms += FLAG_CACHE_MS;
    expect(onOf(await flagsOf(w))["notice.web_push"]).toBe(false);
  });
});

describe("whenFlagOn（Off の機能の操作を断る部品）", () => {
  const ran = async () => ({ result: { ok: true, item: { ran: true } } as const, writes: [] });
  const ctxOf = (w: World, userId = OWNER) => ({ principal: human(userId), db: w.db, clock: w.clock }) as unknown as HandlerContext;

  it("呼んだ人に Off なら、操作を動かさずに 404 feature_disabled で断る", async () => {
    const w = world();
    putUser(w, OWNER, "notice.web_push", false);
    const guarded = whenFlagOn(featureFlagsOf(w.db, w.clock, w.log), "notice.web_push", ran);
    expect((await guarded({}, ctxOf(w))).result).toEqual(refusal(404, "feature_disabled"));
  });

  it("呼んだ人に On なら、操作をそのまま動かす", async () => {
    const w = world();
    putUser(w, MEMBER, "notice.web_push", false);
    const guarded = whenFlagOn(featureFlagsOf(w.db, w.clock, w.log), "notice.web_push", ran);
    expect((await guarded({}, ctxOf(w))).result).toEqual({ ok: true, item: { ran: true } });
  });
});

describe("ハートビートの応答の feature_flags", () => {
  it("マシンの持ち主に効く値を、名前と真偽で載せる", async () => {
    const e = await newEnv();
    e.table.seed("saas", writeRow(userFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "notice.web_push", user_id: MACHINE_OWNER, on: false, updated_at: AT }));
    const { response } = await register(e);
    expect(bodyOf(response)["feature_flags"]).toEqual(FEATURE_FLAG_NAMES.map((name) => ({ name, on: name !== "notice.web_push" && FEATURE_FLAGS[name].defaultValue })));
  });

  it("進め方は、トグル guide.beginner_mode と合わせた結果を guide_mode に載せる（#1709）", async () => {
    const guideModeWhen = async (on: boolean): Promise<unknown> => {
      const e = await newEnv();
      e.table.seed("saas", writeRow(userFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "guide.beginner_mode", user_id: MACHINE_OWNER, on, updated_at: AT }));
      e.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 2, incarnation: INC, user_id: MACHINE_OWNER, login_count: 1, display_name: "acme-owner", guide_mode: "beginner", created_at: AT }));
      return bodyOf((await register(e)).response)["guide_mode"];
    };
    expect(await guideModeWhen(true)).toBe("beginner");
    expect(await guideModeWhen(false)).toBe("standard");
  });

  it("評価の部品を持たない API は載せない", async () => {
    const e = await newEnv();
    const { featureFlags: _omitted, ...withoutFlags } = e.deps;
    const { response } = await register({ ...e, handler: createMachineHandler(withoutFlags, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null })) });
    expect(bodyOf(response)).not.toHaveProperty("feature_flags");
    expect(bodyOf(response)).not.toHaveProperty("guide_mode");
  });
});

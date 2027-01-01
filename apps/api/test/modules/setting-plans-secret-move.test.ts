import type { HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import type { SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { SessionSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { FLAG_CACHE_MS, featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { human, INC, MCH, mission, OWNER, PRJ, refusal, SES, uuid, world } from "./world.ts";

// AI が本人のシークレットの届く先を広げる変更の、案と確定（docs/nd-factory/work-teams.md の「今の 2 つの決まりとの両立」）

const [ME, AI] = [human(OWNER), mission(OWNER)];
const NAMES = { team: null, project: null, machine: null };

async function setup() {
  const w = world({ encrypt: async (value: string) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
  const toggle = (on: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "account_groups", on, updated_at: "2026-12-01T00:00:00.000Z" }));
  toggle(true);
  const add = async (name: string) => (await w.call(ME, "account_groups.create", { name })).item["account_group"] as `acg_${string}`;
  const made = async (name: string, account_group?: HeldAccountGroupRef) =>
    (await w.call(ME, "secrets.create", { holder: "user", project_ids: [PRJ], name, kind: "env", delivery: "always", description: "見本の用途", value: "example-value", ...(account_group === undefined ? {} : { account_group }) })).item["secret_id"] as `sec_${string}`;
  const startIn = (account_group: SessionContainerRow["account_group"]) =>
    w.session({ consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true }, ...(account_group === undefined ? {} : { account_group }) });
  const db = grantedDb(w.db);
  const flags = featureFlagsOf(db, w.clock, createLogger({ request_id: "req-1", fn: "test", endpoint: "machine" }, () => {}));
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (secret_id: `sec_${string}`) =>
    settingPlansCreate({ operate: () => Promise.reject(new Error("フロントの操作を呼んだ")), flags }, db, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes: [{ kind: "secret_move", secret_id } as SessionSettingChange] }, audit, { detailed: false, project: false });
  const planned = async (secret_id: `sec_${string}`): Promise<string> => {
    const result = await plan(secret_id);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const list = async (principal = ME) => (await w.read(principal, "setting_plans.list", { machine_id: MCH, session_id: SES })).items;
  const apply = (plan_id: string, secret_id: string, account_group?: string, principal = ME) => w.call(principal, "setting_plans.apply", { plan_id, index: 0, change: { kind: "secret_move", secret_id, ...(account_group === undefined ? {} : { account_group }) } });
  const secrets = () => w.table.rows("secrets");
  const groupOf = (secret_id: string) => secrets().find((row) => row["sk"] === `SECRET#${secret_id}`)!["account_group"];
  const planRows = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("SETTING_PLAN#"));
  return { ...w, toggle, add, made, startIn, plan, planned, list, apply, secrets, groupOf, planRows };
}

/** 取引先 B のセッションの AI と、B・C・「どのグループでも使う」に 1 つずつの鍵 */
async function grouped() {
  const w = await setup();
  const [b, c] = [await w.add("取引先 B"), await w.add("取引先 C")];
  const keys = { b: await w.made("ACME_B", b), c: await w.made("ACME_C", c), any: await w.made("ACME_ANY", "any") };
  w.startIn(b);
  return { ...w, b, c, keys };
}

describe("AI がシークレットを移す案", () => {
  it.each(["c", "any"] as const)("本人が確定するまで変わらず、本人が選んだ先（%s）へ移る。AI は確定できない", async (target) => {
    const w = await grouped();
    const to = target === "any" ? "any" : w.c;
    const before = w.secrets();
    const plan = await w.planned(w.keys.b);
    expect(w.secrets()).toEqual(before);
    expect((await w.list())[0]!["changes"]).toEqual([{ change: { kind: "secret_move", secret_id: w.keys.b }, before: { name: "ACME_B", account_group: w.b }, names: NAMES, state: "open" }]);
    expect(await w.apply(plan, w.keys.b, to, AI)).toMatchObject({ status: 403, reason: "human_only" });
    // 移す先を選んでいない確定は、形で断る
    expect(await w.apply(plan, w.keys.b)).toMatchObject({ ok: false });
    expect(w.secrets()).toEqual(before);

    expect(await w.apply(plan, w.keys.b, to)).toMatchObject({ ok: true, item: { plan_id: plan, index: 0, secret_id: w.keys.b } });
    expect(w.groupOf(w.keys.b)).toBe(to);
    expect((await w.list())[0]!["changes"]).toMatchObject([{ state: "applied" }]);
  });

  it("案にも AI への一覧にも、確定の前も後も、ほかのグループの名前と ID が出ない。移した後は、シークレットの名前も出ない", async () => {
    const w = await grouped();
    const seen = async () => JSON.stringify([w.planRows(), await w.list(AI), (await w.read(AI, "secrets.list", { holder: "user" })).items, (await w.read(AI, "account_groups.list", {})).items]);
    const plan = await w.planned(w.keys.b);
    const others = ["取引先 C", w.c, "ACME_C"];
    for (const other of others) expect(await seen()).not.toContain(other);
    await w.apply(plan, w.keys.b, w.c);
    expect(w.groupOf(w.keys.b)).toBe(w.c);
    for (const other of others) expect(await seen()).not.toContain(other);
    expect(JSON.stringify(await w.list(AI))).not.toContain("ACME_B");
  });

  it("ほかのグループの鍵は、無いものと同じに断る", async () => {
    const w = await grouped();
    for (const secret of [w.keys.c, `sec_${uuid(0x99)}` as const]) expect(await w.plan(secret)).toEqual({ result: "refused", reason: "not_found", index: 0 });
    expect(w.planRows()).toEqual([]);
  });

  it("グループが 1 つの人の案も同じに受け、ほかが無いことを AI に知らせない。確定では移せない", async () => {
    const w = await setup();
    const key = await w.made("ACME_ONE");
    w.startIn(undefined);
    const plan = await w.planned(key);
    expect(await w.apply(plan, key, "any")).toEqual(refusal(404, "not_found"));
    expect(w.groupOf(key)).toBeUndefined();
  });

  it("案の後に本人が別のグループへ移していれば、確定しない。ほかの鍵を指しても確定しない", async () => {
    const w = await grouped();
    const plan = await w.planned(w.keys.b);
    expect(await w.apply(plan, w.keys.any, w.c)).toEqual(refusal(409, "state_mismatch"));
    expect(await w.read(ME, "secrets.update", { holder: "user", secret_id: w.keys.b, account_group: w.c, version: 1 })).toMatchObject({ ok: true });
    expect(await w.apply(plan, w.keys.b, "any")).toEqual(refusal(409, "state_mismatch"));
    expect(w.groupOf(w.keys.b)).toBe(w.c);
  });

  it("移す先に同じ名前があれば、確定を name_taken で断り、何も変えない", async () => {
    const w = await grouped();
    await w.made("ACME_B", w.c);
    const plan = await w.planned(w.keys.b);
    const before = w.secrets();
    expect(await w.apply(plan, w.keys.b, w.c)).toEqual(refusal(409, "name_taken"));
    expect(w.secrets()).toEqual(before);
  });

  it("トグル account_groups が Off なら、案でも直の変更でも断り、案ができず、鍵も移らない。前に出した案の確定も断る", async () => {
    const w = await grouped();
    const plan = await w.planned(w.keys.any);
    const [plans, before] = [w.planRows(), w.secrets()];
    w.toggle(false);
    // 切り替えは、フラグの読み置きの期限が過ぎてから効く
    w.now.ms += FLAG_CACHE_MS + 1;
    expect(await w.plan(w.keys.b)).toEqual({ result: "refused", reason: "feature_disabled", index: 0 });
    for (const account_group of [w.c, "any"]) expect(await w.read(AI, "secrets.update", { holder: "user", secret_id: w.keys.b, account_group, version: 1 })).toEqual(refusal(404, "feature_disabled"));
    expect(await w.apply(plan, w.keys.any, w.c)).toEqual(refusal(404, "feature_disabled"));
    expect(w.planRows()).toEqual(plans);
    expect(w.secrets()).toEqual(before);
  });
});

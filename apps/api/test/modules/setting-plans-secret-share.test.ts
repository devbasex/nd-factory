import type { SessionSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { globalFlagCodec, type UsageCount } from "@nd-factory/contracts/rows/saas";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { createOperate } from "../../src/modules/operate.ts";
import { countFeatureUsage } from "../../src/modules/saas/feature-usage.ts";
import { FLAG_CACHE_MS, featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { createShareHandlers } from "../../src/modules/secrets/shares.ts";
import { delegation, human, id, INC, MCH, mission, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// プロジェクトのシークレットを別のプロジェクトへ渡す案と、その確定（docs/nd-factory/mission-setting-plans.md の「シークレットを別のプロジェクトへ渡す案」）。
// 元は PRJ（TEAM）、渡し先は OTHER_PRJ（OTHER_TEAM）。渡す操作そのものの判定は secret-share-operations が見る

const ME = human(OWNER);
const VALUE = "example-value-3887";
const NAME = "ACME_API_KEY";
const from = { holder: "project", project_id: PRJ };
const to = { holder: "project", project_id: OTHER_PRJ };
const SHARE = { kind: "secret_share", project_id: PRJ, name: NAME, to_project_id: OTHER_PRJ } as const;
const MISMATCH = refusal(409, "state_mismatch");
const THIRD_PRJ = id("prj", 7);

async function setup({ on = true } = {}) {
  const lines: string[] = [];
  const logSink = (line: string) => void lines.push(line);
  const w = world({ encrypt: async (value: string) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }), logSink });
  const toggle = (next: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "secret_shares", on: next, updated_at: "2026-12-01T00:00:00.000Z" }));
  if (!on) toggle(false);
  w.seat(OTHER_TEAM, OWNER, "owner");
  w.project(OTHER_PRJ, OTHER_TEAM, { name: "acme-other" });
  w.project(THIRD_PRJ, OTHER_TEAM, { name: "acme-third" });
  w.session({ consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } });
  const register = async (holder: object, value: string | undefined = VALUE, name = NAME) =>
    (await w.call(ME, "secrets.create", { ...holder, name, kind: "env", delivery: "always", description: "見本の用途", value })).item["secret_id"] as string;
  const secret_id = await register(from);
  // マシンの API の関数。許した表だけに触れる
  const db = grantedDb(w.db);
  const flags = featureFlagsOf(db, w.clock, createLogger({ request_id: "req-1", fn: "test", endpoint: "machine" }, logSink));
  const operate = createOperate({ scope: createApiScope(db), handlers: () => createShareHandlers({ flags, visibleProjects: async () => [PRJ, OTHER_PRJ, THIRD_PRJ] }) });
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (over: object = {}) => settingPlansCreate({ operate, flags }, db, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes: [{ ...SHARE, ...over } as SessionSettingChange] }, audit, { detailed: false, project: false });
  const planned = async (): Promise<string> => {
    const result = await plan();
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const list = async (principal = ME) => (await w.read(principal, "setting_plans.list", { machine_id: MCH, session_id: SES })).items;
  const apply = (plan_id: string, over: object = {}, principal: Parameters<typeof w.call>[0] = ME) => w.call(principal, "setting_plans.apply", { plan_id, index: 0, change: { ...SHARE, ...over } });
  const shareRows = () => w.table.rows("secrets").filter((row) => String(row["sk"]).startsWith("SHARED"));
  const planRows = () => w.table.rows("local").filter((row) => String(row["sk"]).startsWith("SETTING_PLAN#"));
  const audits = (project_id: string) => w.table.rows("audit").filter((row) => row["pk"] === `PROJECT#${project_id}` && row["operation"] === "setting_plans.apply");
  return { ...w, lines, toggle, register, secret_id, plan, planned, list, apply, shareRows, planRows, audits };
}
type World = Awaited<ReturnType<typeof setup>>;

describe("シークレットを別のプロジェクトへ渡す案", () => {
  it("案を受けただけでは渡らず、確かめるための元と渡し先と名前を持つ。本人が確定すると渡る", async () => {
    const w = await setup();
    const plan = await w.planned();
    expect(w.shareRows()).toEqual([]);
    expect((await w.list())[0]!["changes"]).toEqual([
      {
        change: SHARE,
        before: { name: "acme-web", to_name: "acme-other", secret_id: w.secret_id, team_id: TEAM, to_team_id: OTHER_TEAM },
        names: { team: "acme", project: "acme-web", machine: null, to_project: "acme-other" },
        state: "open",
      },
    ]);
    expect(await w.apply(plan)).toEqual({ ok: true, item: { plan_id: plan, index: 0, secret_id: w.secret_id } });
    expect(w.shareRows()).toHaveLength(2);
    expect((await w.read(ME, "secrets.list", to)).items).toEqual([expect.objectContaining({ name: NAME, received: true })]);
    expect((await w.list())[0]!["changes"]).toMatchObject([{ state: "applied" }]);
    expect(await w.apply(plan)).toEqual(MISMATCH);
  });

  it("操作の記録は、元と渡し先の区切りに 1 行ずつ残り、どちらにももう一方のプロジェクトを書かない", async () => {
    const w = await setup();
    await w.apply(await w.planned());
    for (const [mine, other] of [[PRJ, OTHER_PRJ], [OTHER_PRJ, PRJ]] as const) {
      const rows = w.audits(mine);
      expect(rows).toHaveLength(1);
      expect(rows[0]!["target_ids"]).toEqual(expect.arrayContaining([mine, w.secret_id]));
      expect(JSON.stringify(rows)).not.toContain(other);
    }
  });

  it("機能の使われ方では、カードから渡した 1 回を、元と渡し先の記録があっても secret_shares の 1 回と数える（#3913）", async () => {
    const w = await setup();
    await w.apply(await w.planned());
    expect([...w.audits(PRJ), ...w.audits(OTHER_PRJ)]).toHaveLength(2);
    w.now.ms += 86_400_000;
    await countFeatureUsage(w);
    const counted = w.table.rows("saas").filter((row) => String(row["sk"]).startsWith("DAY#")).flatMap((row) => row["flags"] as UsageCount[]);
    expect(counted.filter(({ name, uses }) => name === "secret_shares" && uses > 0)).toEqual([{ name: "secret_shares", uses: 1, people: 1 }]);
  });

  it("登録から案と確定まで、値は案・応答・ログ・操作の記録・冪等の記録のどこにも出ない。記録には名前も用途も書かない", async () => {
    const w = await setup();
    const result = await w.plan();
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    const replies = [result, await w.list(), await w.list(mission(OWNER)), await w.apply(result.plan_id), await w.list()];
    expect(w.shareRows()).toHaveLength(2);
    expect(w.table.rows("audit").length).toBeGreaterThan(0);
    expect(JSON.stringify([replies, w.planRows(), w.shareRows(), w.table.rows("audit"), w.table.rows("idempotency"), w.lines])).not.toContain(VALUE);
    expect(JSON.stringify(w.table.rows("audit"))).not.toMatch(new RegExp(`${NAME}|見本の用途`));
  });
});

describe("断る", () => {
  it.each([["元", TEAM], ["渡し先", OTHER_TEAM]] as const)("%sのチームの持ち主でなければ、案も確定も断り、渡らない", async (_name, team) => {
    const w = await setup();
    const plan = await w.planned();
    w.seat(team, OWNER, "member");
    expect(await w.apply(plan)).toEqual(refusal(403, "role_insufficient"));
    expect(await w.plan()).toEqual({ result: "refused", reason: "role_insufficient", index: 0 });
    expect(w.shareRows()).toEqual([]);
  });

  it.each([["委任", delegation(OWNER)], ["ミッションの証明", mission(OWNER)]])("AI（%s）からの確定は断り、渡らない", async (_name, principal) => {
    const w = await setup();
    expect(await w.apply(await w.planned(), {}, principal)).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.shareRows()).toEqual([]);
  });

  it("渡し先に同じ名前があれば、案も、案の後に登録されたときの確定も name_taken で断り、上書きしない", async () => {
    const w = await setup();
    const plan = await w.planned();
    const own = await w.register(to, "example-own-value");
    const before = w.table.rows("secrets");
    expect(await w.apply(plan)).toEqual(refusal(409, "name_taken"));
    expect(await w.plan()).toEqual({ result: "refused", reason: "name_taken", index: 0 });
    expect(w.table.rows("secrets")).toEqual(before);
    expect((await w.read(ME, "secrets.list", to)).items).toEqual([expect.objectContaining({ secret_id: own })]);
  });

  it.each<[string, object, string]>([
    ["元に無い名前", { name: "ACME_MISSING" }, "not_found"],
    ["見えない渡し先", { to_project_id: id("prj", 99) }, "not_found"],
    ["元と同じ渡し先", { to_project_id: PRJ }, "item_invalid"],
  ])("%sの案は断り、案の行を作らない", async (_name, over, reason) => {
    const w = await setup();
    expect(await w.plan(over)).toEqual({ result: "refused", reason, index: 0 });
    expect(w.planRows()).toEqual([]);
  });

  it.each<[string, (w: World) => unknown]>([
    ["元のシークレットが登録し直された", async (w) => {
      await w.read(ME, "secrets.delete", { ...from, secret_id: w.secret_id, version: 1 });
      expect(await w.register(from)).not.toBe(w.secret_id);
    }],
    ["元のプロジェクトの名前が変わった", (w) => w.project(PRJ, TEAM, { name: "acme-renamed" })],
    ["渡し先のプロジェクトの名前が変わった", (w) => w.project(OTHER_PRJ, OTHER_TEAM, { name: "acme-renamed" })],
    ["渡し先のプロジェクトのチームが変わった", (w) => w.project(OTHER_PRJ, TEAM, { name: "acme-other" })],
    ["元のプロジェクトのチームが変わり、同じ名前が登録された", async (w) => {
      w.project(PRJ, OTHER_TEAM, { name: "acme-web" });
      await w.register(from);
    }],
  ])("案の後に%sら、確定を state_mismatch で断り、渡らない", async (_name, change) => {
    const w = await setup();
    const plan = await w.planned();
    await change(w);
    expect(await w.apply(plan)).toEqual(MISMATCH);
    expect(w.shareRows()).toEqual([]);
  });

  it("案と違う名前か渡し先の確定は断り、渡らない", async () => {
    const w = await setup();
    await w.register(from, VALUE, "ACME_OTHER_KEY");
    const plan = await w.planned();
    for (const over of [{ name: "ACME_OTHER_KEY" }, { to_project_id: THIRD_PRJ }]) expect(await w.apply(plan, over)).toEqual(MISMATCH);
    expect(w.shareRows()).toEqual([]);
  });

  it("トグル secret_shares は既定で On で、Off にすると案を断る。前に出した案も、Off にした後は確定できない", async () => {
    const off = await setup({ on: false });
    expect(await off.plan()).toEqual({ result: "refused", reason: "feature_disabled", index: 0 });
    expect(off.planRows()).toEqual([]);

    const w = await setup();
    const plan = await w.planned();
    w.toggle(false);
    // 切り替えは、フラグの読み置きの期限が過ぎてから効く
    w.now.ms += FLAG_CACHE_MS + 1;
    expect(await w.apply(plan)).toEqual(refusal(404, "feature_disabled"));
    expect(w.shareRows()).toEqual([]);
  });
});

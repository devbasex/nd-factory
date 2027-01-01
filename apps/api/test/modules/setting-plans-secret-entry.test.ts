import { settingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, type LocalSessionRow } from "@nd-factory/contracts/rows/local";
import type { SecretEntryChange, SessionSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { visibleProjectIds } from "@nd-factory/core/authorize";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { createSecretEntryCheck } from "../../src/modules/secrets/index.ts";
import { delegation, human, INC, MCH, MEMBER, mission, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// シークレットの入力のカードの案の受け取りと確定（#2184。docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」と「守り」）。
// 値は作り物で、フロントと同じ secrets.create を通す

const ME = human(OWNER);
const VALUE = "example-secret-value-2184";
const at = (ms: number) => new Date(ms).toISOString();
const NPM: SecretEntryChange = { kind: "secret_entry", place: { holder: "user", project_ids: [PRJ] }, name: "NPM_TOKEN", secret_kind: "env", delivery: "ask", tool: "npm" };

function setup(over: { talking?: boolean } = {}) {
  const logs: string[] = [];
  const w = world({ encrypt: async () => ({ ciphertext: new Uint8Array([1, 2, 3]) }), logSink: (line) => logs.push(line) });
  w.session({ state: "running", consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true as const } });
  if (over.talking !== false) w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: at(T0), files: {}, next_seq: 1, expire_at: T0 / 1000 + 86_400 } as LocalSessionRow));
  // マシンの API の関数に許した表だけに触れて受ける
  const db = grantedDb(w.db);
  const scope = createApiScope(db);
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "machine" }, (line) => logs.push(line));
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  // 案を受けるときに暗号化したら落とす
  const encrypt = () => Promise.reject(new Error("案を受けるときに暗号化した"));
  const checkSecretEntry = createSecretEntryCheck({ visibleProjects: (principal) => visibleProjectIds(principal, scope), encrypt, isPrivateRepository: async () => true });
  const plan = (...changes: SessionSettingChange[]) => settingPlansCreate({ operate: () => Promise.reject(new Error("フロントの操作を呼んだ")), checkSecretEntry, flags: featureFlagsOf(db, w.clock, log) }, db, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes }, audit, { detailed: false, project: false });
  const planned = async (...changes: SessionSettingChange[]): Promise<string> => {
    const result = await plan(...changes);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const register = async (holder: object, name: string, more: object = {}, who = ME) => String(((await w.call(who, "secrets.create", { ...holder, name, kind: "env", delivery: "ask", tool: "npm", value: VALUE, ...more })) as unknown as { item: { secret_id: string } }).item.secret_id);
  const apply = (plan_id: string, index: number, change: object, who = ME) => w.call(who, "setting_plans.apply", { plan_id, index, change });
  const inputs = () => w.table.rows("local").filter((row) => String((row as Record<string, unknown>)["sk"]).startsWith("INPUT#")) as Record<string, unknown>[];
  const states = async () => ((await w.read(ME, "setting_plans.list", { machine_id: MCH, session_id: SES })).items[0]!["changes"] as { state: string }[]).map(({ state }) => state);
  const everywhere = () => JSON.stringify([w.table.rows("local"), w.table.rows("audit"), logs]);
  return { ...w, logs, plan, planned, register, apply, inputs, states, everywhere };
}

describe("案の受け取り", () => {
  it("名前・種類・置き場・渡し方だけの案を残し、登録も会話への文も作らない", async () => {
    const w = setup();
    await w.planned(NPM);
    expect((await w.read(ME, "setting_plans.list", { machine_id: MCH, session_id: SES })).items[0]!["changes"]).toEqual([{ change: NPM, before: {}, names: { team: null, project: null, machine: null }, state: "open" }]);
    expect(w.table.rows("secrets")).toEqual([]);
    expect(w.inputs()).toEqual([]);
  });

  it("値を足した案は、要求の形で受けない", () => {
    const request = (change: object) => settingPlanRequest.safeParse({ session_id: SES, changes: [change] }).success;
    expect(request(NPM)).toBe(true);
    for (const more of [{ value: VALUE }, { place: { ...NPM.place, value: VALUE } }]) expect(request({ ...NPM, ...more })).toBe(false);
  });

  it("本人が登録できない置き場・プロジェクト・名前・用途は、登録と同じ理由で断る。見えないものは、有るか無いかを知らせない", async () => {
    const w = setup();
    const unseen = `prj_${uuid(0x999)}` as typeof PRJ;
    const cases: [SecretEntryChange, string][] = [
      [{ ...NPM, place: { holder: "project", project_id: OTHER_PRJ } }, "not_found"],
      [{ ...NPM, place: { holder: "project", project_id: unseen } }, "not_found"],
      [{ ...NPM, place: { holder: "team", team_id: OTHER_TEAM, project_ids: [] } }, "not_found"],
      [{ ...NPM, place: { holder: "user", project_ids: [OTHER_PRJ] } }, "not_found"],
      [{ ...NPM, place: { holder: "user", project_ids: [unseen] } }, "not_found"],
      [{ ...NPM, name: "PATH" }, "name_not_allowed"],
      [{ ...NPM, name: "AWS_SECRET_ACCESS_KEY" }, "cloud_key_not_allowed"],
      [{ kind: "secret_entry", place: NPM.place, name: "ACME_API_KEY", secret_kind: "env", delivery: "ask" }, "description_required"],
      [{ ...NPM, tool: "github" }, "item_invalid"],
      [{ ...NPM, description: `ghp_${"Z".repeat(36)}` }, "description_looks_secret"],
    ];
    for (const [change, reason] of cases) expect(await w.plan(change), JSON.stringify(change)).toEqual({ result: "refused", reason, index: 0 });
    expect(w.table.rows("local").filter((row) => String((row as Record<string, unknown>)["sk"]).startsWith("SETTING_PLAN#"))).toEqual([]);
  });

  it("名前に秘密の形の文字があっても案を受け、操作の記録とログには残さない（#2823）", async () => {
    const w = setup();
    const name = `ASIA${"Z".repeat(16)}`;
    await w.planned({ ...NPM, name });
    expect(JSON.stringify([w.table.rows("audit"), w.logs])).not.toContain(name);
  });

  it("値が 2 つ以上のツールは 1 つの案に並べられ、登録先・ツール・渡すときの違うものは混ぜられない", async () => {
    const w = setup();
    const slack = (name: string, more: Partial<SecretEntryChange> = {}): SecretEntryChange => ({ ...NPM, tool: "slack", name, ...more });
    await w.planned(slack("SLACK_BOT_TOKEN"), slack("SLACK_TEAM_ID"));
    for (const other of [slack("SLACK_TEAM_ID", { delivery: "always" }), slack("SLACK_TEAM_ID", { place: { holder: "project", project_id: PRJ } }), NPM]) {
      expect(await w.plan(slack("SLACK_BOT_TOKEN"), other)).toEqual({ result: "refused", reason: "item_invalid", index: 1 });
    }
  });

  it("トグル mission_scenarios が Off なら受けない", async () => {
    const w = setup();
    w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mission_scenarios", on: false, updated_at: at(T0) }));
    expect(await w.plan(NPM)).toEqual({ result: "refused", reason: "feature_disabled", index: 0 });
  });
});

describe("登録の確定", () => {
  it("登録から知らせまで通しても、値は会話の入力・案の行・操作の記録・ログのどこにも無い。会話には名前と種類だけが届く", async () => {
    const w = setup();
    const plan = await w.planned(NPM);
    const secret_id = await w.register({ holder: "user", project_ids: [PRJ] }, "NPM_TOKEN");
    expect(await w.apply(plan, 0, { ...NPM, secret_id })).toEqual({ ok: true, item: { plan_id: plan, index: 0, secret_id } });

    expect(await w.states()).toEqual(["applied"]);
    expect(w.inputs()).toEqual([expect.objectContaining({ origin: "secret_entry", container_id: SES, session_id: "organizer-1", question_id: null, state: "pending", answers: ["シークレット「NPM_TOKEN」（npm の アクセストークン。環境変数）が、入力のカードで登録されました。値はここに書きません。接続できるかは、まだ確かめていません。"] })]);
    expect(w.everywhere()).not.toContain(VALUE);
    // 記録には、どのシークレットかが ID で残る
    expect(w.table.rows("audit").filter((row) => (row as Record<string, unknown>)["operation"] === "setting_plans.apply").map((row) => (row as Record<string, unknown>)["target_ids"])).toContainEqual(expect.arrayContaining([plan, secret_id]));
    // 同じ案は 2 回確定できず、知らせも増えない
    expect(await w.apply(plan, 0, { ...NPM, secret_id })).toEqual(refusal(409, "state_mismatch"));
    expect(w.inputs()).toHaveLength(1);
  });

  it("カードで直した名前と登録先でも確定できる", async () => {
    const w = setup();
    const plan = await w.planned(NPM);
    const secret_id = await w.register({ holder: "project", project_id: PRJ }, "ACME_NPM_TOKEN");
    const edited = { ...NPM, place: { holder: "project", project_id: PRJ }, name: "ACME_NPM_TOKEN" };
    expect(await w.apply(plan, 0, { ...edited, secret_id })).toMatchObject({ ok: true });
    expect(w.inputs()[0]!["answers"]).toEqual([expect.stringContaining("ACME_NPM_TOKEN")]);
  });

  it("登録していない ID・違う名前か置き場・値の無い行・違うツールでは確定せず、会話へ知らせない", async () => {
    const w = setup();
    const plan = await w.planned(NPM);
    const secret_id = await w.register({ holder: "user", project_ids: [] }, "NPM_TOKEN");
    const empty = await w.register({ holder: "project", project_id: PRJ }, "NPM_TOKEN", { value: undefined });
    const inProject = { ...NPM, place: { holder: "project", project_id: PRJ } };
    const mismatch = refusal(409, "state_mismatch");
    const notFound = refusal(404, "not_found");
    expect(await w.apply(plan, 0, { ...NPM, secret_id: `sec_${uuid(0x998)}` })).toEqual(notFound);
    expect(await w.apply(plan, 0, { ...NPM, name: "OTHER_TOKEN", secret_id })).toEqual(mismatch);
    expect(await w.apply(plan, 0, { ...inProject, secret_id })).toEqual(notFound);
    expect(await w.apply(plan, 0, { ...inProject, secret_id: empty })).toEqual(mismatch);
    expect(await w.apply(plan, 0, { ...NPM, tool: "pypi", secret_id })).toEqual(mismatch);
    expect(await w.apply(plan, 0, { ...NPM, place: { holder: "team", team_id: OTHER_TEAM, project_ids: [] }, secret_id })).toEqual(notFound);
    expect(await w.states()).toEqual(["open"]);
    expect(w.inputs()).toEqual([]);
  });

  it("値を足した確定と、ほかの人・委任・ミッションの証明からの確定は受けない", async () => {
    const w = setup();
    const plan = await w.planned(NPM);
    const secret_id = await w.register({ holder: "user", project_ids: [] }, "NPM_TOKEN");
    const change = { ...NPM, secret_id };
    expect(await w.apply(plan, 0, { ...change, value: VALUE })).not.toMatchObject({ ok: true });
    expect(await w.apply(plan, 0, change, human(MEMBER))).toEqual(refusal(404, "not_found"));
    for (const ai of [delegation(OWNER), mission(OWNER)]) expect(await w.apply(plan, 0, change, ai)).not.toMatchObject({ ok: true });
    expect(await w.states()).toEqual(["open"]);
    expect(w.everywhere()).not.toContain(VALUE);
  });

  it("会話が無ければ、知らせずに確定だけする", async () => {
    const w = setup({ talking: false });
    const plan = await w.planned(NPM);
    const secret_id = await w.register({ holder: "user", project_ids: [] }, "NPM_TOKEN");
    expect(await w.apply(plan, 0, { ...NPM, secret_id })).toMatchObject({ ok: true });
    expect(w.inputs()).toEqual([]);
  });

  it("案を出した後にチームの持ち主でなくなったら、そのチームの置き場では確定しない", async () => {
    const w = setup();
    const inTeam: SecretEntryChange = { ...NPM, place: { holder: "team", team_id: TEAM, project_ids: [PRJ] } };
    const plan = await w.planned(inTeam);
    const secret_id = await w.register({ holder: "team", team_id: TEAM, project_ids: [PRJ] }, "NPM_TOKEN");
    w.table.remove("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` });
    expect(await w.apply(plan, 0, { ...inTeam, secret_id })).toMatchObject({ ok: false });
    expect(w.inputs()).toEqual([]);
  });
});

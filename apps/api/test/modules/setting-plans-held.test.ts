import type { SecretTransferDeliverRequest, SettingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec } from "@nd-factory/contracts/rows/local";
import type { ProposedSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { SETTING_REFUSAL_CODES } from "@nd-factory/contracts/setting-refusals";
import { visibleProjectIds } from "@nd-factory/core/authorize";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { SECRET_INTAKE_GRANTS } from "../../../../packages/contracts/test/fixtures/machine-tables.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { hasSecretTransfers, secretTransfersDeliver, secretTransfersList } from "../../src/modules/local/secret-transfers.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { FLAG_CACHE_MS, featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { createHeldRegister, createSecretEntryCheck, createTransferRegister } from "../../src/modules/secrets/index.ts";
import { human, INC, MCH, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 預けた値を使うシークレットの登録の、API の側（#3976。issues/3877/design.md の「値を出さずに登録の案へ渡す」）。案 → 確定 → PC への受け渡し → 値の登録 → 結果、を通す。
// 値を預けるコマンドと、値を読んで送る nd ランタイムの側は #4071

const ME = human(OWNER);
const VALUE = "example-held-value-3976";
const NAME = "ACME_SIGNING_KEY";
const PLACE = { holder: "project", project_id: PRJ } as const;
const HELD_ID = `hld_${uuid(1)}`;
const HELD = { kind: "secret_entry", place: PLACE, name: NAME, secret_kind: "env", delivery: "ask", description: "署名に使う", held: HELD_ID, held_bytes: 64 } as const;
const at = (ms: number) => new Date(ms).toISOString();

type Row = Record<string, unknown>;

function setup({ mission = false, on = true, features = ["held_secrets"] }: { mission?: boolean; on?: boolean; features?: string[] } = {}) {
  const logs: string[] = [];
  const logSink = (line: string) => void logs.push(line);
  const encrypted: string[] = [];
  const encrypt = async (value: string) => {
    encrypted.push(value);
    return { ciphertext: new Uint8Array([encrypted.length]) };
  };
  const w = world({ encrypt, logSink });
  const toggle = (next: boolean) => {
    w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "session_settings", on: next, updated_at: at(T0) } as never));
    w.now.ms += FLAG_CACHE_MS + 1;
  };
  toggle(on);
  w.machine(MCH, OWNER, { runtime_features: features });
  const session = (state: "running" | "stopped") => w.session({ state, ...(mission ? { consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true as const } } : {}) });
  session("running");
  w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: at(T0), files: {}, next_seq: 1, expire_at: T0 / 1000 + 864_000, created_at: at(T0), updated_at: at(T0) } as never));

  const db = grantedDb(w.db);
  const scope = createApiScope(w.db);
  const secretDeps = { visibleProjects: (principal: Parameters<typeof visibleProjectIds>[0]) => visibleProjectIds(principal, scope), encrypt, isPrivateRepository: async () => true };
  const flags = featureFlagsOf(db, w.clock, createLogger({ request_id: "req-1", fn: "test", endpoint: "machine" }, logSink));
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (change: object = HELD, { role = "organizer", held = true }: { role?: SettingPlanRequest["role"]; held?: boolean } = {}) =>
    settingPlansCreate(
      { operate: () => Promise.reject(new Error("フロントの操作を呼んだ")), flags, checkSecretEntry: createSecretEntryCheck(secretDeps) },
      db,
      w.clock,
      { machine_id: MCH, user_id: OWNER },
      { session_id: SES, changes: [change as ProposedSettingChange], role },
      audit,
      { detailed: false, project: true, held },
    );
  const planned = async (change: object = HELD): Promise<string> => {
    const result = await plan(change);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const apply = (plan_id: string, change: object = HELD) => w.call(ME, "setting_plans.apply", { plan_id, index: 0, change });
  const confirmed = async (plan_id: string, change: object = HELD): Promise<string> => {
    const result = (await apply(plan_id, change)) as unknown as { ok: boolean; item: { transfer_id: string } };
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.item.transfer_id;
  };
  // 受け取りの関数は、スタックが許した表だけに触れる
  const intakeDb = grantedDb(w.db, SECRET_INTAKE_GRANTS);
  const deliver = (transferId: string, sent: { value: string } | { problem: "held_value_missing" | "unreadable" } = { value: VALUE }) =>
    secretTransfersDeliver(intakeDb, w.clock, { machine_id: MCH, user_id: OWNER }, { transfer_id: transferId, values: [{ index: 0, ...sent }] } as SecretTransferDeliverRequest, createTransferRegister(secretDeps), createHeldRegister(secretDeps));
  const changes = async () => (await w.read(ME, "setting_plans.list", { machine_id: MCH, session_id: SES })).items.flatMap((row) => row["changes"] as Row[]);
  const secrets = async () => (await w.read(ME, "secrets.list", PLACE)).items;
  const notices = () => (w.table.rows("local") as Row[]).filter(({ sk }) => String(sk).startsWith("INPUT#")).map((row) => [row["origin"], ...(row["answers"] as string[])].join(": "));
  const orders = (sendsHeld = true) => secretTransfersList(db, MCH, w.now.ms, sendsHeld);
  return { ...w, logs, encrypted, toggle, session, plan, planned, apply, confirmed, deliver, changes, secrets, notices, orders };
}

describe("案を受ける", () => {
  it("預けた ID と大きさだけを残し、確定まで、値を受け取る行も登録も作らない", async () => {
    const w = setup();
    await w.planned();
    expect(await w.changes()).toEqual([{ change: HELD, before: {}, names: { team: null, project: null, machine: null }, state: "open" }]);
    expect(await hasSecretTransfers(w.db, MCH, w.now.ms)).toBe(false);
    expect(await w.orders()).toEqual({ transfers: [], held_transfers: [] });
    expect(await w.secrets()).toEqual([]);
  });

  it.each([
    ["ミッションのセッション", { mission: true }, {}, "not_in_mission"],
    ["トグル session_settings が Off の間", { on: false }, {}, "not_in_development"],
    ["機能 held_secrets を知らせない nd ランタイム", {}, { held: false }, "runtime_outdated"],
    ["ワーカーとレフェリー", {}, { role: "other" as const }, "role_read_only"],
  ])("%s からは受けず、理由と次にすることのあるコードで断る", async (_, over, from, reason) => {
    const w = setup(over);
    expect(await w.plan(HELD, from)).toMatchObject({ result: "refused", reason });
    expect(SETTING_REFUSAL_CODES).toContain(reason);
    expect(await w.changes()).toEqual([]);
  });

  it("ミッションのセッションでは、本人が値を入れる案は今までどおり受ける", async () => {
    const { held: _, held_bytes: __, ...entered } = HELD;
    expect(await setup({ mission: true }).plan(entered, { role: "other" })).toMatchObject({ result: "planned" });
  });
});

describe("確定して登録する", () => {
  it("確定すると、PC が値の読み方だけを受け取る。届いた値がそのまま登録され、案と会話に結果が出て、値はほかのどこにも出ない", async () => {
    const w = setup();
    const transferId = await w.confirmed(await w.planned());
    expect(await w.changes()).toMatchObject([{ state: "open", registration: { state: "waiting", reason: null } }]);
    expect(w.notices()).toEqual([]);
    expect(await hasSecretTransfers(w.db, MCH, w.now.ms)).toBe(true);
    expect(await w.orders()).toEqual({ transfers: [], held_transfers: [{ transfer_id: transferId, session_id: SES, held: HELD_ID }] });
    expect(await w.orders(false)).toEqual({ transfers: [] });

    expect(await w.deliver(transferId)).toMatchObject({ result: "recorded", entries: [{ status: "registered", reason: null }] });
    expect(w.encrypted).toEqual([VALUE]);
    expect(await w.secrets()).toMatchObject([{ name: NAME, kind: "env", delivery: "ask", description: "署名に使う", has_value: true }]);
    const [done] = await w.changes();
    expect(done).toMatchObject({ change: HELD, state: "applied" });
    expect(done).not.toHaveProperty("registration");
    expect(w.notices()).toEqual([expect.stringMatching(/^secret_entry: シークレット「ACME_SIGNING_KEY」（環境変数）が、預けた値で登録されました/)]);
    expect(JSON.stringify([w.table.rows("local"), w.table.rows("audit"), w.table.rows("secrets"), w.logs, await w.changes()])).not.toContain(VALUE);
    // 2 回目の値は受けない。初めの応答が届かなかった PC が値を消せるよう、登録できたことは返す
    expect(await w.deliver(transferId)).toMatchObject({ result: "closed", entries: [{ status: "registered", reason: null }] });
    expect(w.encrypted).toEqual([VALUE]);
    expect((await w.read(ME, "secret_transfers.list", { machine_id: MCH })).items).toEqual([]);
  });

  it("値が無くなっていれば、登録せずに held_value_missing を返し、hold で作り直して案を出し直すことを会話へ知らせる", async () => {
    const w = setup();
    const transferId = await w.confirmed(await w.planned());
    expect(await w.deliver(transferId, { problem: "held_value_missing" })).toEqual({ result: "recorded", entries: [{ status: "refused", reason: "held_value_missing", secret_id: null }] });
    expect(await w.secrets()).toEqual([]);
    expect(await w.changes()).toMatchObject([{ state: "open", registration: { state: "refused", reason: "held_value_missing" } }]);
    expect(w.notices()).toEqual([expect.stringMatching(/登録できませんでした。.*nd-settings hold で値を作り直して預け、新しい ID で案（secret_entry）を出し直して/)]);
  });

  it("セッションのコンテナが止まっていれば、確定を held_value_missing で断り、PC へ何も頼まない", async () => {
    const w = setup();
    const plan = await w.planned();
    w.session("stopped");
    expect(await w.apply(plan)).toEqual(refusal(409, "held_value_missing"));
    expect(await hasSecretTransfers(w.db, MCH, w.now.ms)).toBe(false);
  });

  it("同じ名前が登録済みなら、置き換えを選ばない確定は登録せず、選び直した確定は値だけを替える", async () => {
    const w = setup();
    await w.call(ME, "secrets.create", { ...PLACE, name: NAME, kind: "env", delivery: "always", description: "前の用途", value: "example-old-value" });
    const plan = await w.planned();
    expect(await w.deliver(await w.confirmed(plan))).toMatchObject({ entries: [{ status: "refused", reason: "name_taken" }] });
    expect(w.encrypted).toEqual(["example-old-value"]);
    expect(await w.deliver(await w.confirmed(plan, { ...HELD, replace: true }))).toMatchObject({ entries: [{ status: "replaced" }] });
    expect(w.encrypted).toEqual(["example-old-value", VALUE]);
    expect(await w.secrets()).toMatchObject([{ name: NAME, delivery: "always", description: "前の用途" }]);
    expect(await w.changes()).toMatchObject([{ change: HELD, state: "applied" }]);
  });

  it.each([
    ["本人", { holder: "user", project_ids: [PRJ] }, { holder: "user" }],
    ["チーム", { holder: "team", team_id: TEAM, project_ids: [PRJ] }, { holder: "team", team_id: TEAM }],
  ])("%sの置き場にも、案のとおりに登録する", async (_, place, holder) => {
    const w = setup();
    const change = { ...HELD, place };
    expect(await w.deliver(await w.confirmed(await w.planned(change), change))).toMatchObject({ entries: [{ status: "registered" }] });
    expect((await w.read(ME, "secrets.list", holder)).items).toMatchObject([{ name: NAME, project_ids: [PRJ] }]);
  });

  it("待っている間は二重に確定できない。期限までに届かなければ expired になり、もう一度確定できる", async () => {
    const w = setup();
    const plan = await w.planned();
    const first = await w.confirmed(plan);
    expect(await w.apply(plan)).toEqual(refusal(409, "state_mismatch"));
    w.now.ms += 10 * 60_000;
    expect(await w.changes()).toMatchObject([{ state: "open", registration: { state: "expired" } }]);
    expect(await w.deliver(first)).toEqual({ result: "closed", entries: [] });
    expect(await w.deliver(await w.confirmed(plan))).toMatchObject({ entries: [{ status: "registered" }] });
  });

  it("案と違う中身・別の預けた値・本人が値を入れる登録としての確定は断る", async () => {
    const w = setup();
    const plan = await w.planned();
    const { held: _, held_bytes: __, ...entered } = HELD;
    for (const change of [{ ...HELD, name: "ACME_OTHER_KEY" }, { ...HELD, held: `hld_${uuid(2)}` }, { ...HELD, held_bytes: 65 }, { ...HELD, place: { holder: "user", project_ids: [PRJ] } }, { ...entered, secret_id: `sec_${uuid(1)}` }])
      expect(await w.apply(plan, change), JSON.stringify(change)).toEqual(refusal(409, "state_mismatch"));
  });

  it("本人が値を入れる案は、登録したシークレットの ID の無い確定を断る", async () => {
    const w = setup();
    const { held: _, held_bytes: __, ...entered } = HELD;
    expect(await w.apply(await w.planned(entered), entered)).toMatchObject({ ok: false, reason: "item_invalid" });
    expect(await w.changes()).toMatchObject([{ state: "open" }]);
  });

  it("確定の前にトグルが Off になるか、PC の nd ランタイムが扱えない版になれば、確定を断る", async () => {
    const off = setup();
    const plan = await off.planned();
    off.toggle(false);
    expect(await off.apply(plan)).toMatchObject({ ok: false, reason: "feature_disabled" });
    const old = setup({ features: [] });
    expect(await old.apply(await old.planned())).toEqual(refusal(409, "runtime_outdated"));
  });

  it("待っている間に案が置き換わっても、本人が読んだとおりに登録し、会話へ知らせる", async () => {
    const w = setup();
    const transferId = await w.confirmed(await w.planned());
    await w.planned({ ...HELD, name: "ACME_NEXT_KEY" });
    expect(await w.deliver(transferId)).toMatchObject({ entries: [{ status: "registered" }] });
    expect(await w.secrets()).toMatchObject([{ name: NAME }]);
    expect(w.notices()).toHaveLength(1);
    expect(await w.changes()).toMatchObject([{ change: { name: "ACME_NEXT_KEY" }, state: "open" }]);
  });
});

import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { cloudSetupCodec, cloudSetupKey, type CloudSetupRow } from "@nd-factory/contracts/rows/local/cloud-setups";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { createOpeningKey, sealCode } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { delegation, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OUTSIDER, OWNER, PRJ, refusal, T0, TEAM, uuid, world } from "./world.ts";

// クラウドの自動設定の、人が呼ぶ操作（docs/nd-factory/detail/secrets.md の「自動設定の操作と行」）。PC からの知らせは、行を直接置いて代える。値はすべて作り物

const ISSUER = "https://api.example.com/oidc/cloud";
const ROLES = ["arn:aws:iam::123456789012:role/example", "arn:aws:iam::123456789012:role/acme-deploy"] as const;
const LOGIN_URL = "https://signin.example.com/authorize?state=EXAMPLE-login-state";
const PLAIN = "example-pasted-code-0123456789";
const MAIL = "ops@example.com";
const iso = (ms: number): string => new Date(ms).toISOString();
const HUMAN_ONLY = { status: 403, reason: "human_only" };
const NOT_FOUND = refusal(404, "not_found");
const NOT_NOW = refusal(409, "state_mismatch");
const IN_PROGRESS = refusal(409, "cloud_setup_in_progress");

const candidate = (value: string) => ({ value, service_account: null, created: false, permissions: ["ReadOnlyAccess"], more_permissions: 0 });
const checkOf = (count: number, revision = 1): NonNullable<CloudSetupRow["check"]> => ({
  revision,
  seen: "a".repeat(64),
  account: { number: "123456789012", id: null },
  candidates: ROLES.slice(0, count).map(candidate),
  more_candidates: 0,
  undecided: 0,
  hidden: false,
});
const choice = (value: string) => ({ value, service_account: null });

function setup({ isOn = true as boolean | null, cloudIssuer = ISSUER as string | null } = {}) {
  const logs: string[] = [];
  const w = world({ ...(cloudIssuer === null ? {} : { cloudIssuer }), logSink: (line) => logs.push(line) });
  if (isOn !== null) w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "cloud_setup", on: isOn, updated_at: iso(T0) }));
  for (const [machine, user] of [[MCH, OWNER], [MCH2, OWNER], [MEMBER_MCH, MEMBER]] as const) w.machine(machine, user, { runtime_version: "1.0.0", runtime_features: ["cloud_setup"] });
  const create = (item: object = {}, who: Principal = human(OWNER)) => {
    const { cloud = "aws" } = item as { cloud?: CloudName };
    return w.call(who, "cloud_setups.create", { project_id: PRJ, machine_id: MCH, cloud, ...(cloud === "aws" ? { portal: null } : {}), ...item });
  };
  const started = async (item: object = {}) => {
    const made = await create(item);
    expect(made).toMatchObject({ ok: true, item: { state: "requested" } });
    return String(made.item["setup_id"]);
  };
  const keyOf = (setup_id: string, machine_id: string = MCH) => cloudSetupKey({ machine_id, setup_id });
  const row = (setup_id: string, machine_id?: string) => w.table.row("local", keyOf(setup_id, machine_id)) as unknown as CloudSetupRow;
  // PC の知らせを受けた後の行
  const told = (setup_id: string, over: Partial<CloudSetupRow>, machine_id?: string) => w.table.seed("local", writeRow(cloudSetupCodec, { ...row(setup_id, machine_id), ...over }));
  const step = (verb: string, setup_id: string, fields: object = {}, who: Principal = human(OWNER)) => w.read(who, `cloud_setups.${verb}`, { project_id: PRJ, cloud: "aws", setup_id, ...fields });
  const get = (who: Principal = human(OWNER)) => w.read(who, "cloud_setups.get", { project_id: PRJ });
  const shown = async (who?: Principal) => ((await get(who)).item["setups"] as Record<string, unknown>[])[0];
  const setups = () => w.table.rows("local").filter((r) => String(r["sk"]).startsWith("CLOUD_SETUP"));
  const audits = (operation: string) => w.table.rows("audit").filter((r) => r["operation"] === `cloud_setups.${operation}`);
  // 貼り付けるコードを待つところ
  const waiting = async () => {
    const id = await started();
    const key = await createOpeningKey();
    told(id, { state: "waiting", waiting: { url: LOGIN_URL, user_code: "ABCD-1234", public_key: key.publicKey, until: iso(w.now.ms + 600_000) }, signed_in_as: MAIL });
    return { id, key, sealed: await sealCode(key.publicKey, PLAIN) };
  };
  const confirming = async (count: number, revision = 1) => {
    const id = await started();
    told(id, { state: "confirming", check: checkOf(count, revision) });
    return id;
  };
  return { ...w, logs, create, started, row, told, step, get, shown, setups, audits, waiting, confirming };
}

// 人だけの操作と、形の合う中身
const SEALED = { epk: `B${"A".repeat(86)}`, iv: "A".repeat(16), data: "A".repeat(40) };
const STEPS: readonly (readonly [string, object])[] = [
  ["code", { sealed: SEALED }],
  ["target", { target_id: "123456789012", role: null }],
  ["confirm", { revision: 1, candidate: null }],
  ["cancel", {}],
];

describe("だれが進められるか", () => {
  it("始められるのは、チームのオーナーで、PC の持ち主でもある人だけ", async () => {
    const at = setup();
    expect(await at.create({ machine_id: MEMBER_MCH }, human(MEMBER))).toEqual(refusal(403, "role_insufficient"));
    expect(await at.create({ machine_id: MEMBER_MCH })).toEqual(NOT_FOUND);
    expect(await at.create({}, human(OUTSIDER))).toEqual(NOT_FOUND);
    expect(at.setups()).toEqual([]);
    await at.started();
  });

  it.each(STEPS)("%s も、PC の持ち主でないオーナーと、オーナーでなくなった PC の持ち主には通さない", async (verb, fields) => {
    const at = setup();
    at.seat(TEAM, MEMBER, "owner");
    const id = await at.started();
    const before = at.row(id);
    expect(await at.step(verb, id, fields, human(MEMBER))).toEqual(NOT_FOUND);
    at.seat(TEAM, OWNER, "member");
    expect(await at.step(verb, id, fields)).toEqual(refusal(403, "role_insufficient"));
    expect(at.row(id)).toEqual(before);
  });

  it("AI のエージェントの委任とミッションの AI からは、人だけの操作をどれも 403 で断る", async () => {
    const at = setup();
    for (const who of [delegation(OWNER), mission(OWNER)]) expect(await at.create({}, who)).toMatchObject(HUMAN_ONLY);
    expect(at.setups()).toEqual([]);
    const id = await at.started();
    const before = at.row(id);
    for (const who of [delegation(OWNER), mission(OWNER)]) for (const [verb, fields] of STEPS) expect(await at.step(verb, id, fields, who), verb).toMatchObject(HUMAN_ONLY);
    expect(at.row(id)).toEqual(before);
  });

  it("進み具合は本人の委任も読めるが、URL・コード・公開鍵・ログインした人の名前は本人のログインにだけ返す", async () => {
    const at = setup();
    const { id, key } = await at.waiting();
    expect(await at.shown()).toMatchObject({ setup_id: id, state: "waiting", url: LOGIN_URL, user_code: "ABCD-1234", public_key: key.publicKey, signed_in_as: MAIL });
    for (const who of [delegation(OWNER), mission(OWNER)]) {
      expect(await at.shown(who)).toMatchObject({ setup_id: id, state: "waiting", url: null, user_code: null, public_key: null, signed_in_as: null });
      const text = JSON.stringify(await at.get(who));
      for (const hidden of [LOGIN_URL, "ABCD-1234", key.publicKey, MAIL]) expect(text).not.toContain(hidden);
    }
  });

  it("ほかのオーナーには、始めた人の準備を返さない。メンバーは読めない", async () => {
    const at = setup();
    await at.waiting();
    expect(await at.get(human(MEMBER))).toEqual(refusal(403, "role_insufficient"));
    at.seat(TEAM, MEMBER, "owner");
    expect((await at.get(human(MEMBER))).item).toEqual({ project_id: PRJ, setups: [] });
  });
});

describe("始める", () => {
  it("始めた人・ログインの形・その時の連携の値を持つ行を作る", async () => {
    const at = setup();
    await at.read(human(OWNER), "cloud_federations.update", { project_id: PRJ, version: 1, cloud: "aws", role_arn: ROLES[0], delivery: "ask" });
    const portal = { start_url: "https://acme.awsapps.com/start", region: "us-west-2" };
    const id = await at.started({ portal });
    expect(at.row(id)).toMatchObject({ user_id: OWNER, project_id: PRJ, cloud: "aws", portal, before: { role_arn: ROLES[0] }, state: "requested", confirmed: null });
    const gcp = await at.started({ cloud: "gcp" });
    expect(at.row(gcp)).toMatchObject({ cloud: "gcp", portal: null, before: null });
  });

  it.each([
    ["機能を知らせない PC", { runtime_version: "1.0.0", runtime_features: [] }],
    ["機能の一覧を持たない古い PC", { runtime_version: "0.12.0" }],
  ])("%s では断り、行を作らない", async (_name, facts) => {
    const at = setup();
    at.machine(MCH, OWNER, facts);
    expect(await at.create()).toEqual(refusal(409, "runtime_outdated"));
    expect(at.setups()).toEqual([]);
  });

  it("連携を使わない設置では断る", async () => {
    expect(await setup({ cloudIssuer: null }).create()).toEqual(refusal(409, "cloud_federation_unconfigured"));
  });

  it("同じプロジェクトの同じクラウドで動いている間は、別の PC からも別のオーナーからも断る。別のクラウドは始められる", async () => {
    const at = setup();
    const id = await at.started();
    at.seat(TEAM, MEMBER, "owner");
    expect(await at.create()).toEqual(IN_PROGRESS);
    expect(await at.create({ machine_id: MCH2 })).toEqual(IN_PROGRESS);
    expect(await at.create({ machine_id: MEMBER_MCH }, human(MEMBER))).toEqual(IN_PROGRESS);
    for (const state of ["preparing", "choosing", "confirming", "running"] as const) {
      at.told(id, { state });
      expect(await at.create(), state).toEqual(IN_PROGRESS);
    }
    await at.started({ cloud: "gcp" });
  });

  it("並んで始めた 2 つは、片方だけが通る", async () => {
    const at = setup();
    const results = await Promise.all([at.create(), at.create({ machine_id: MCH2 })]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results).toContainEqual(IN_PROGRESS);
  });

  it.each(["saved", "failed", "cancelled"] as const)("%s で終わった後は、始められる", async (state) => {
    const at = setup();
    const id = await at.started();
    at.told(id, { state });
    expect(await at.started({ machine_id: MCH2 })).not.toBe(id);
  });

  it("全体の 30 分か、ログインを待つ期限を過ぎると、期限切れと出て、始め直せる", async () => {
    const at = setup();
    await at.started();
    at.now.ms += 30 * 60_000 - 1;
    expect(await at.create()).toEqual(IN_PROGRESS);
    at.now.ms += 1;
    expect(await at.shown()).toMatchObject({ state: "failed", problem: "expired" });

    const { id, sealed } = await at.waiting();
    at.now.ms += 600_000;
    expect(await at.shown()).toMatchObject({ state: "failed", problem: "expired", url: null, user_code: null, public_key: null });
    expect(await at.step("code", id, { sealed })).toEqual(NOT_NOW);
    await at.started();
  });
});

describe("コードと対象", () => {
  it("コードは暗号文だけを 1 回受け、平文は行・記録・ログ・応答のどこにも無い。暗号文は応答と記録に出ない", async () => {
    const at = setup();
    const { id, key, sealed } = await at.waiting();
    expect(await at.step("code", id, { sealed: PLAIN })).toMatchObject({ ok: false, status: 400 });
    const sent = await at.step("code", id, { sealed });
    expect(sent).toMatchObject({ ok: true });
    expect(at.row(id).sealed).toEqual(sealed);
    expect(await key.open(sealed)).toBe(PLAIN);
    expect(await at.step("code", id, { sealed })).toEqual(NOT_NOW);
    const read = await at.get();
    expect(read.item).toMatchObject({ setups: [{ code_sent: true }] });
    expect(JSON.stringify([...at.table.rows("local"), ...at.table.rows("audit"), ...at.table.rows("idempotency"), ...at.logs, sent, read])).not.toContain(PLAIN);
    expect(JSON.stringify([...at.table.rows("audit"), ...at.logs, sent, read])).not.toContain(sealed.data);
  });

  it("公開鍵の無いログインと、待っていない段では、コードを受けない", async () => {
    const at = setup();
    const { id, sealed } = await at.waiting();
    const { waiting } = at.row(id);
    if (waiting === null) throw new Error("待っていない");
    at.told(id, { waiting: { ...waiting, public_key: null } });
    expect(await at.step("code", id, { sealed })).toEqual(NOT_NOW);
    at.told(id, { state: "choosing" });
    expect(await at.step("code", id, { sealed })).toEqual(NOT_NOW);
  });

  it("対象は、出ているものから 1 回だけ選べる", async () => {
    const at = setup();
    const id = await at.started();
    const shown = { target_id: "123456789012", role: "Admin" };
    expect(await at.step("target", id, shown)).toEqual(NOT_NOW);
    at.told(id, { state: "choosing", targets: [{ ...shown, name: "acme" }] });
    expect(await at.step("target", id, { ...shown, role: "Other" })).toEqual(NOT_NOW);
    expect(await at.step("target", id, shown)).toMatchObject({ ok: true });
    expect(at.row(id).target).toEqual(shown);
    expect(await at.step("target", id, shown)).toEqual(NOT_NOW);
  });
});

describe("確かめる", () => {
  it("使えるロールが 2 つ以上なら、出ている 1 つを選んで確かめるまで、実行に進まない", async () => {
    const at = setup();
    const id = await at.confirming(2);
    for (const wrong of [null, choice("arn:aws:iam::123456789012:role/unknown")]) expect(await at.step("confirm", id, { revision: 1, candidate: wrong })).toEqual(refusal(409, "cloud_setup_choice_required"));
    expect(at.row(id)).toMatchObject({ state: "confirming", confirmed: null });
    expect(await at.step("confirm", id, { revision: 1, candidate: choice(ROLES[1]) })).toMatchObject({ ok: true, item: { state: "running" } });
    expect(at.row(id)).toMatchObject({ state: "running", confirmed: { revision: 1, candidate: choice(ROLES[1]) } });
  });

  it.each([
    [0, null, choice(ROLES[0])],
    [1, choice(ROLES[0]), null],
  ])("使えるロールが %i 個でも、人が内容を確かめるまで実行に進まない", async (count, right, wrong) => {
    const at = setup();
    const id = await at.confirming(count);
    expect(await at.shown()).toMatchObject({ state: "confirming", check: { revision: 1 } });
    expect(at.row(id)).toMatchObject({ state: "confirming", confirmed: null });
    expect(await at.step("confirm", id, { revision: 1, candidate: wrong })).toEqual(refusal(409, "cloud_setup_choice_required"));
    expect(await at.step("confirm", id, { revision: 1, candidate: right })).toMatchObject({ ok: true, item: { state: "running" } });
    expect(at.row(id).confirmed).toEqual({ revision: 1, candidate: right });
  });

  it("内容の番号が最新でなければ断る。調べる前と、もう確かめた後も断る", async () => {
    const at = setup();
    const id = await at.confirming(0, 2);
    for (const revision of [1, 3]) expect(await at.step("confirm", id, { revision, candidate: null })).toEqual(refusal(409, "version_mismatch"));
    expect(at.row(id)).toMatchObject({ state: "confirming", confirmed: null });
    at.told(id, { state: "choosing" });
    expect(await at.step("confirm", id, { revision: 2, candidate: null })).toEqual(NOT_NOW);
    at.told(id, { state: "running" });
    expect(await at.step("confirm", id, { revision: 2, candidate: null })).toEqual(NOT_NOW);
  });
});

describe("取り消しと、指す準備", () => {
  it("取り消すと、置いた暗号文と URL が消え、もう進められない", async () => {
    const at = setup();
    const { id, sealed } = await at.waiting();
    await at.step("code", id, { sealed });
    expect(await at.step("cancel", id)).toMatchObject({ ok: true, item: { state: "cancelled" } });
    expect(at.row(id)).toMatchObject({ state: "cancelled", sealed: null, waiting: null });
    expect(await at.step("cancel", id)).toEqual(NOT_NOW);
  });

  it("前の準備の ID と、無い ID では進められない", async () => {
    const at = setup();
    const old = await at.started();
    await at.step("cancel", old);
    const now = await at.started();
    for (const id of [old, `cst_${uuid(0x77)}`]) expect(await at.step("cancel", id)).toEqual(NOT_FOUND);
    expect(at.row(now).state).toBe("requested");
  });
});

describe("トグルと記録", () => {
  it("トグルを決めていなければ On で、始められる", async () => {
    expect(await setup({ isOn: null }).create()).toMatchObject({ ok: true });
  });

  it("トグルが Off なら、どの操作も断り、「管理者に頼む」の保存は通る", async () => {
    const at = setup({ isOn: false });
    const OFF = refusal(404, "feature_disabled");
    expect(await at.get()).toEqual(OFF);
    expect(await at.create()).toEqual(OFF);
    for (const [verb, fields] of STEPS) expect(await at.step(verb, `cst_${uuid(0x77)}`, fields), verb).toEqual(OFF);
    expect(at.setups()).toEqual([]);
    expect(await at.read(human(OWNER), "cloud_federations.update", { project_id: PRJ, version: 1, cloud: "aws", role_arn: ROLES[0], delivery: "always" })).toMatchObject({ ok: true });
  });

  it("始めた・確かめたことが、だれが・どのプロジェクトの・どのクラウドかとともに残る", async () => {
    const at = setup();
    const id = await at.confirming(0);
    await at.step("confirm", id, { revision: 1, candidate: null });
    for (const verb of ["create", "confirm"]) {
      expect(at.audits(verb), verb).toContainEqual(expect.objectContaining({ actor: expect.objectContaining({ kind: "human", user_id: OWNER }), project_id: PRJ, target_ids: expect.arrayContaining([PRJ, id]), clouds: ["aws"], result: { outcome: "ok", status: 200, reasons: [] } }));
    }
  });

  it("断ったことも同じく残る。ハンドラーが断った分も、認可が断った委任とメンバーの分も", async () => {
    const at = setup();
    const { id, sealed } = await at.waiting();
    const refused = async (verb: string, actor: object, reason: string) =>
      expect(at.audits(verb)).toContainEqual(expect.objectContaining({ actor: expect.objectContaining(actor), target_ids: expect.arrayContaining([PRJ]), clouds: ["aws"], result: expect.objectContaining({ reasons: [reason] }) }));
    await at.create();
    await refused("create", { kind: "human", user_id: OWNER }, "cloud_setup_in_progress");
    await at.step("confirm", id, { revision: 1, candidate: null });
    await refused("confirm", { kind: "human", user_id: OWNER }, "state_mismatch");
    await at.step("code", id, { sealed }, delegation(OWNER));
    await refused("code", { kind: "delegation", user_id: OWNER }, "human_only");
    await at.step("cancel", id, {}, human(MEMBER));
    await refused("cancel", { kind: "human", user_id: MEMBER }, "role_insufficient");
    const text = JSON.stringify(at.table.rows("audit"));
    for (const hidden of [PLAIN, sealed.data, LOGIN_URL, "ABCD-1234", MAIL]) expect(text).not.toContain(hidden);
  });
});

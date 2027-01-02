import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { cloudSetupReportResponse, cloudSetupsResponse, heartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec } from "@nd-factory/contracts/rows/local";
import { cloudSetupCodec, cloudSetupKey, type CloudSetupRow } from "@nd-factory/contracts/rows/local/cloud-setups";
import { projectCodec } from "@nd-factory/contracts/rows/projects";
import { createOpeningKey, sealCode } from "@nd-factory/core/sealed-code";
import { describe, expect, it } from "vitest";
import { hasCloudSetups } from "../../src/modules/local/cloud-setup-reports.ts";
import type { LocalDeps } from "../../src/modules/local/index.ts";
import { pcOf } from "./short-heartbeat-harness.ts";
import { human, INC, MCH, MCH2, MEMBER, OTHER_TEAM, OWNER, PRJ, TEAM, uuid, world } from "./world.ts";

// クラウドの自動設定の、PC が指示を受け取り、知らせる側（docs/nd-factory/detail/secrets.md の「自動設定の PC の経路」）。
// 人の操作は振り分けから、PC の要求は署名と照合から通し、同じ偽の表の上で動かす。値はすべて作り物

const ISSUER = "https://api.example.com/oidc/cloud";
const SUBJECT = `${TEAM}:${PRJ}`;
const ROLES = ["arn:aws:iam::123456789012:role/example", "arn:aws:iam::123456789012:role/acme-deploy"] as const;
const PROVIDER = "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/nd-factory-example/providers/nd-factory";
const LOGIN_URL = "https://signin.example.com/authorize?state=EXAMPLE-login-state";
const PLAIN = "example-pasted-code-0123456789";
const MAIL = "ops@example.com";
const SEEN = "a".repeat(64);
const AWS_ACCOUNT = { number: "123456789012", id: null };
const GCP_ACCOUNT = { number: "123456789012", id: "acme-project" };
const ME = human(OWNER);
// トグルの値の控えが切れる長さ
const FLAG_HELD_MS = 120_000;

const candidate = (value: string, over: object = {}) => ({ value, service_account: null, created: false, permissions: ["ReadOnlyAccess"], more_permissions: 0, ...over });
const rest = { more_candidates: 0, undecided: 0, hidden: false };
const checkOf = (count: number, over: object = {}) => ({ seen: SEEN, account: AWS_ACCOUNT, candidates: ROLES.slice(0, count).map((value) => candidate(value)), ...rest, ...over });
const resultOf = (over: object = {}) => ({ cloud: "aws", issuer: ISSUER, subject: SUBJECT, account: AWS_ACCOUNT, candidates: [candidate(ROLES[0])], ...rest, ...over });
const made = (value: string = ROLES[0]) => candidate(value, { created: true });
const refused = (reason: string) => expect.objectContaining({ result: "refused", reason });

async function setup({ isOn = true, features = ["cloud_setup"] }: { readonly isOn?: boolean; readonly features?: readonly string[] } = {}) {
  const logs: string[] = [];
  const logSink = (line: string): void => void logs.push(line);
  const woken: string[] = [];
  const connections = { post: async (_id: string, data: string) => (woken.push(data), "sent" as const), delete: async () => undefined };
  const w = world({ cloudIssuer: ISSUER, logSink, connections });
  const cloudSigner = { config: { issuer: ISSUER, signingKeys: [], activeSlot: "k1" }, signer: {} } as unknown as NonNullable<LocalDeps["cloudSigner"]>;
  const pc = await pcOf(w, { features, logSink, local: { cloudSigner } });
  pc.flag("cloud_setup", isOn);
  w.machine(MCH2, OWNER, { runtime_version: "1.0.0", runtime_features: ["cloud_setup"] });
  // トグルの値の控えが切れてから送る。使える機能は、ハートビートで PC の行に残る
  await pc.beat({}, FLAG_HELD_MS);

  const row = (setup_id: string, machine_id: string = MCH) => w.table.row("local", cloudSetupKey({ machine_id, setup_id })) as unknown as CloudSetupRow;
  const change = (setup_id: string, over: Partial<CloudSetupRow>) => w.table.seed("local", writeRow(cloudSetupCodec, { ...row(setup_id), ...over }));
  const create = (item: { readonly cloud?: CloudName; readonly machine_id?: string; readonly portal?: object | null } = {}) => {
    const { cloud = "aws" } = item;
    return w.call(ME, "cloud_setups.create", { project_id: PRJ, machine_id: MCH, cloud, ...(cloud === "aws" ? { portal: null } : {}), ...item });
  };
  const started = async (item: Parameters<typeof create>[0] = {}) => {
    const begun = await create(item);
    expect(begun).toMatchObject({ ok: true, item: { state: "requested" } });
    return String(begun.item["setup_id"]);
  };
  const step = async (verb: string, setup_id: string, fields: object = {}, cloud: CloudName = "aws") =>
    expect(await w.read(ME, `cloud_setups.${verb}`, { project_id: PRJ, cloud, setup_id, ...fields }), verb).toMatchObject({ ok: true });
  const list = async () => cloudSetupsResponse.parse((await pc.request("cloud_setups/list", {})).body).setups;
  const report = async (setup_id: string, kind: string, fields: object = {}) => {
    const reply = await pc.request("cloud_setup_reports/create", { setup_id, kind, ...fields });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    return cloudSetupReportResponse.parse(reply.body).result;
  };
  const told = async (...args: Parameters<typeof report>) => expect(await report(...args), args[1]).toBe("recorded");
  const waiting = async (setup_id: string) => {
    const key = await createOpeningKey();
    await told(setup_id, "waiting", { url: LOGIN_URL, user_code: null, public_key: key.publicKey });
    return key;
  };
  const shown = async () => ((await w.read(ME, "cloud_setups.get", { project_id: PRJ })).item["setups"] as Record<string, unknown>[])[0];
  // 調べた内容を人が確かめるところ
  const confirming = async (count: number) => {
    const id = await started();
    await waiting(id);
    await told(id, "checked", { signed_in_as: MAIL, check: checkOf(count) });
    return id;
  };
  const choose = (value: string | null) => ({ revision: 1, candidate: value === null ? null : { value, service_account: null } });
  // 人が確かめて、PC が実行しているところ。value が null なら「新しく作る」
  const running = async (value: string | null = ROLES[0]) => {
    const id = await confirming(value === null ? 0 : 1);
    await step("confirm", id, choose(value));
    return id;
  };
  const project = () => w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" })!;
  const changeProject = (over: object) => w.table.seed("projects", writeRow(projectCodec, { ...project(), ...over } as never));
  const federation = () => project()["cloud_federation"];
  const federate = async (fields: object) => expect(await w.read(ME, "cloud_federations.update", { project_id: PRJ, version: project()["version"], ...fields })).toMatchObject({ ok: true });
  const audits = () => w.table.rows("audit").filter((one) => one["operation"] === "machine.cloud_setup_reports.create");
  const isTold = async () => heartbeatResponse.parse((await pc.beat()).body).has_cloud_setups;
  return { ...w, pc, logs, woken, row, change, create, started, step, list, report, told, waiting, shown, confirming, choose, running, changeProject, federation, federate, audits, isTold };
}
type At = Awaited<ReturnType<typeof setup>>;

describe("PC へ知らせる", () => {
  it("始めた準備と、人が進めた準備があると、ハートビートの返事に出て、指示を受け取れる。無ければ出ない", async () => {
    const at = await setup();
    const isQuiet = async () => expect([await at.isTold(), await at.list()]).toEqual([undefined, []]);
    const tells = async (order: object) => {
      expect(await at.isTold()).toBe(true);
      expect(await at.list()).toEqual([order]);
    };
    await isQuiet();

    const id = await at.started();
    await tells({ setup_id: id, kind: "start", cloud: "aws", portal: null, issuer: ISSUER, subject: SUBJECT, expires_at: new Date(at.row(id).expire_at * 1000).toISOString() });
    await at.told(id, "preparing");
    await isQuiet();

    const key = await at.waiting(id);
    await isQuiet();
    const sealed = await sealCode(key.publicKey, PLAIN);
    await at.step("code", id, { sealed });
    await tells({ setup_id: id, kind: "code", sealed });
    await at.told(id, "received");
    await isQuiet();

    const target = { target_id: "123456789012", role: "Admin" };
    await at.told(id, "choosing", { signed_in_as: MAIL, targets: [{ ...target, name: "acme" }] });
    await isQuiet();
    await at.step("target", id, target);
    await tells({ setup_id: id, kind: "check", target });
    await at.told(id, "checked", { signed_in_as: null, check: checkOf(1) });
    await isQuiet();

    await at.step("confirm", id, at.choose(ROLES[0]));
    await tells({ setup_id: id, kind: "apply", seen: SEEN, candidate: { value: ROLES[0], service_account: null } });
    await at.step("cancel", id);
    await tells({ setup_id: id, kind: "stop" });
    await at.told(id, "stopped");
    await isQuiet();
  });

  it("進み具合を読むと、人が進めたばかりで PC がまだ受け取っていない間だけ、PC を起こす", async () => {
    const at = await setup();
    at.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(at.now.ms).toISOString(), expire_at: 1_900_000_000 }));
    at.woken.length = 0;
    const id = await at.started();
    await at.shown();
    expect(at.woken).toEqual([JSON.stringify({ type: "auth" })]);
    at.now.ms += 11_000;
    await at.shown();
    await at.told(id, "preparing");
    await at.shown();
    expect(at.woken).toHaveLength(1);
  });

  it("機能を知らせない PC と、途中でトグルが Off になったときは、知らせない", async () => {
    const at = await setup();
    await at.started();
    expect((await at.pc.beat({}, 2_000, { features: "secret_check" })).body).not.toHaveProperty("has_cloud_setups");
    at.pc.flag("cloud_setup", false);
    at.now.ms += FLAG_HELD_MS;
    expect(await at.isTold()).toBeUndefined();
  });

  it("準備の行を読めないときは、指示が無いと読まず、受け取りに行かせる", async () => {
    const at = await setup();
    const query = async (): Promise<never> => {
      throw new Error("作り物の失敗");
    };
    expect(await hasCloudSetups({ ...at.db, query }, { machine_id: MCH, user_id: OWNER }, at.now.ms)).toBe(true);
  });

  it.each([[1], [2], [0]])("使えるロールが %i 個のとき、人が内容を確かめるまで、実行の指示を渡さない", async (count) => {
    const at = await setup();
    const id = await at.confirming(count);
    expect(await at.list()).toEqual([]);
    const value = ROLES[count - 1] ?? null;
    if (count > 0) expect(await at.read(ME, "cloud_setups.confirm", { project_id: PRJ, cloud: "aws", setup_id: id, ...at.choose(null) })).toMatchObject({ reason: "cloud_setup_choice_required" });
    expect(await at.list()).toEqual([]);
    await at.step("confirm", id, at.choose(value));
    expect(await at.list()).toEqual([expect.objectContaining({ kind: "apply", candidate: value === null ? null : { value, service_account: null } })]);
  });
});

describe("PC からの知らせ", () => {
  it("段・URL・対象・調べた結果が、始めた本人の cloud_setups.get に出る", async () => {
    const at = await setup();
    const id = await at.started();
    await at.told(id, "preparing");
    expect(await at.shown()).toMatchObject({ setup_id: id, state: "preparing" });
    const key = await at.waiting(id);
    expect(await at.shown()).toMatchObject({ state: "waiting", url: LOGIN_URL, public_key: key.publicKey, expires_at: new Date(at.now.ms + 600_000).toISOString() });
    const targets = [{ target_id: "123456789012", role: "Admin", name: "acme" }];
    await at.told(id, "choosing", { signed_in_as: MAIL, targets });
    expect(await at.shown()).toMatchObject({ state: "choosing", url: null, signed_in_as: MAIL, targets });
    await at.step("target", id, { target_id: "123456789012", role: "Admin" });
    await at.told(id, "checked", { signed_in_as: null, check: checkOf(2) });
    const { seen: _seen, ...check } = checkOf(2);
    expect(await at.shown()).toMatchObject({ state: "confirming", signed_in_as: MAIL, check: { ...check, revision: 1 } });
  });

  it("ページで照らすログインのコードも出る。ログインの形と合わない知らせは断る", async () => {
    const at = await setup();
    const id = await at.started({ portal: { start_url: "https://acme.awsapps.com/start", region: "us-west-2" } });
    const { publicKey } = await createOpeningKey();
    expect(await at.report(id, "waiting", { url: LOGIN_URL, user_code: null, public_key: publicKey })).toEqual(refused("state_mismatch"));
    await at.told(id, "waiting", { url: LOGIN_URL, user_code: "ABCD-1234", public_key: null });
    expect(await at.shown()).toMatchObject({ state: "waiting", url: LOGIN_URL, user_code: "ABCD-1234", public_key: null });
  });

  it.each(["denied", "organization", "login", "billing", "other"])("失敗の種類 %s が出て、同じプロジェクトの同じクラウドの準備を始め直せる", async (problem) => {
    const at = await setup();
    const id = await at.running();
    await at.told(id, "failed", { problem });
    expect(await at.shown()).toMatchObject({ setup_id: id, state: "failed", problem });
    expect(at.federation()).toBeUndefined();
    await at.started();
  });

  it.each([
    [{}, 0],
    [{ remaining_targets: 3 }, 3],
  ])("選ぶ欄に出していない対象の件数（%o）が行に残り、本人に出る。欄の無い知らせも受け取る", async (fields, remaining) => {
    const at = await setup();
    const id = await at.started();
    await at.waiting(id);
    await at.told(id, "choosing", { signed_in_as: null, targets: [{ target_id: "123456789012", role: "Admin", name: null }], ...fields });
    expect(at.row(id).remaining_targets).toBe("remaining_targets" in fields ? remaining : undefined);
    expect(await at.shown()).toMatchObject({ state: "choosing", remaining_targets: remaining });
  });

  it("足りない権限の名前の無い失敗の知らせも受け取り、空で出す", async () => {
    const at = await setup();
    const id = await at.running();
    await at.told(id, "failed", { problem: "denied" });
    expect(await at.shown()).toMatchObject({ state: "failed", problem: "denied", step: null, missing_permissions: [] });
  });

  it("実行の段が出て、先へだけ進む。実行していない準備の段は断る。権限が足りなければ、止まった段と足りない権限が残る", async () => {
    const at = await setup();
    const id = await at.confirming(1);
    expect(await at.report(id, "step", { step: "look" })).toEqual(refused("state_mismatch"));
    await at.step("confirm", id, at.choose(ROLES[0]));
    expect(await at.shown()).toMatchObject({ state: "running", step: null, missing_permissions: [] });
    await at.told(id, "step", { step: "role" });
    await at.told(id, "step", { step: "look" });
    expect(await at.shown()).toMatchObject({ state: "running", step: "role" });
    await at.told(id, "failed", { problem: "denied", missing_permissions: ["iam:CreateRole"] });
    expect(await at.shown()).toMatchObject({ state: "failed", problem: "denied", step: "role", missing_permissions: ["iam:CreateRole"] });
    // クラウドの文は、権限の名前として受けない
    expect((await at.pc.request("cloud_setup_reports/create", { setup_id: id, kind: "failed", problem: "denied", missing_permissions: ["User: arn is not authorized"] })).status).toBe(400);
  });

  it("応答が届かずに同じ知らせを送り直しても、進み具合も内容の番号も変わらない。調べ直すと番号が上がる", async () => {
    const at = await setup();
    const id = await at.confirming(1);
    await at.told(id, "checked", { signed_in_as: MAIL, check: checkOf(1) });
    expect(at.row(id).check?.revision).toBe(1);
    await at.told(id, "checked", { signed_in_as: MAIL, check: checkOf(2, { seen: "b".repeat(64) }) });
    expect(at.row(id).check?.revision).toBe(2);
  });

  it("対象を出した後は、人が選ぶまで、調べた結果を受けない", async () => {
    const at = await setup();
    const id = await at.started();
    await at.waiting(id);
    await at.told(id, "choosing", { signed_in_as: null, targets: [{ target_id: "123456789012", role: null, name: null }] });
    expect(await at.report(id, "checked", { signed_in_as: null, check: checkOf(1) })).toEqual(refused("state_mismatch"));
  });

  it("貼り付けたコードの暗号文は、PC が受け取ると行から消え、平文と認証は行・記録・ログのどこにも残らない", async () => {
    const at = await setup();
    const id = await at.started();
    const key = await at.waiting(id);
    const sealed = await sealCode(key.publicKey, PLAIN);
    await at.step("code", id, { sealed });
    const [order] = await at.list();
    expect(order?.kind === "code" ? await key.open(order.sealed) : null).toBe(PLAIN);
    expect(at.row(id).sealed).toEqual(sealed);
    await at.told(id, "received");
    expect(at.row(id).sealed).toBeNull();

    // 認証を入れた知らせは、形で断る
    const SECRET = "EXAMPLE-cloud-credential-0123456789";
    for (const body of [{ setup_id: id, kind: "failed", problem: "other", output: SECRET }, { setup_id: id, kind: "checked", signed_in_as: null, check: { ...checkOf(1), session_token: SECRET } }]) {
      expect((await at.pc.request("cloud_setup_reports/create", body)).status).toBe(400);
    }
    await at.told(id, "checked", { signed_in_as: null, check: checkOf(1) });
    await at.step("confirm", id, at.choose(ROLES[0]));
    await at.told(id, "result", { result: { ...resultOf(), session_token: SECRET } });
    const everything = JSON.stringify([...(["local", "projects", "audit"] as const).map((table) => at.table.rows(table)), at.logs]);
    for (const hidden of [PLAIN, sealed.data, SECRET]) expect(everything).not.toContain(hidden);
  });
});

describe("結果の保存", () => {
  it("確かめたロールを保存し、終わった準備の後に始め直せる。送り直した同じ結果は、もう一度保存しない", async () => {
    const at = await setup();
    const id = await at.running();
    await at.told(id, "result", { result: resultOf({ candidates: [candidate(ROLES[1]), candidate(ROLES[0])] }) });
    expect(at.federation()).toEqual({ aws: { role_arn: ROLES[0], delivery: "always" } });
    // 始めた時の値と、保存したロールの今の権限が出る。フロントが結果と「元に戻す」に使う
    expect(await at.shown()).toMatchObject({ state: "saved", problem: null, before: null, saved: { value: ROLES[0], permissions: ["ReadOnlyAccess"], created: false, hidden: false } });
    await at.told(id, "result", { result: resultOf() });
    expect(at.audits()).toHaveLength(1);
    expect(await at.report(id, "result", { result: resultOf({ candidates: [candidate(ROLES[1])] }) })).toEqual(refused("state_mismatch"));
    expect(at.federation()).toEqual({ aws: { role_arn: ROLES[0], delivery: "always" } });
    await at.started();
  });

  it("「渡すとき」は今の値のままにし、もう一方のクラウドの連携は変えない", async () => {
    const at = await setup();
    await at.federate({ cloud: "aws", role_arn: ROLES[1], delivery: "ask" });
    const id = await at.started({ cloud: "gcp" });
    await at.waiting(id);
    const service_account = "acme-reader@acme-project.iam.gserviceaccount.com";
    const through = candidate(PROVIDER, { service_account });
    await at.told(id, "checked", { signed_in_as: null, check: checkOf(0, { account: GCP_ACCOUNT, candidates: [candidate(PROVIDER), through] }) });
    await at.step("confirm", id, { revision: 1, candidate: { value: PROVIDER, service_account } }, "gcp");
    await at.told(id, "result", { result: resultOf({ cloud: "gcp", account: GCP_ACCOUNT, candidates: [candidate(PROVIDER), through] }) });
    expect(at.federation()).toEqual({ aws: { role_arn: ROLES[1], delivery: "ask" }, gcp: { provider: PROVIDER, service_account, delivery: "always" } });

    const again = await at.running();
    await at.told(again, "result", { result: resultOf() });
    expect((await at.shown())?.["before"]).toEqual({ role_arn: ROLES[1] });
    expect(at.federation()).toMatchObject({ aws: { role_arn: ROLES[0], delivery: "ask" }, gcp: { provider: PROVIDER, service_account, delivery: "always" } });
  });

  it("「新しく作る」と確かめた準備では、この準備が作ったロールだけを保存する", async () => {
    const at = await setup();
    await at.told(await at.running(null), "result", { result: resultOf({ candidates: [made()] }) });
    expect(at.federation()).toEqual({ aws: { role_arn: ROLES[0], delivery: "always" } });
  });

  const OTHER_ACCOUNT = { account: { number: "210987654321", id: null }, candidates: [made(`arn:aws:iam::${"210987654321"}:role/example`)] };
  type Unsaved = { readonly name: string; readonly reason: string; readonly value?: null; readonly over?: object; readonly before?: (at: At, id: string) => unknown };
  const UNSAVED: readonly Unsaved[] = [
    { name: "別の発行者の結果", reason: "project_changed", over: { issuer: "https://other.example.com/oidc/cloud" } },
    { name: "別のプロジェクトの結果", reason: "project_changed", over: { subject: `${TEAM}:prj_${uuid(0x99)}` } },
    { name: "途中でチームを移したプロジェクト", reason: "project_changed", before: (at) => at.changeProject({ current_team_id: OTHER_TEAM }) },
    { name: "確かめたものと違うロール", reason: "result_mismatch", over: { candidates: [candidate(ROLES[1])] } },
    { name: "別のクラウドの結果", reason: "result_mismatch", over: { cloud: "gcp", account: GCP_ACCOUNT, candidates: [candidate(PROVIDER)] } },
    { name: "新しく作ると確かめたのに、既にあったロール", reason: "result_mismatch", value: null },
    { name: "新しく作ると確かめたのに、既にあったものも混ざる結果", reason: "result_mismatch", value: null, over: { candidates: [made(), candidate(ROLES[1])] } },
    { name: "確かめたときと別のアカウントに作ったロール", reason: "result_mismatch", value: null, over: OTHER_ACCOUNT },
    { name: "始めた人がチームのオーナーでなくなった", reason: "owner_changed", before: (at) => at.seat(TEAM, OWNER, "member") },
    { name: "始めた人が PC の持ち主でなくなった", reason: "owner_changed", before: (at, id) => at.change(id, { user_id: MEMBER }) },
  ];
  it.each(UNSAVED)("$name は保存せず、理由 $reason を返して、準備を終える", async ({ reason, value = ROLES[0], over, before }) => {
    const at = await setup();
    const id = await at.running(value);
    await before?.(at, id);
    expect(await at.report(id, "result", { result: resultOf(over) })).toEqual(refused(reason));
    expect(at.federation()).toBeUndefined();
    expect(at.row(id)).toMatchObject({ state: "failed", problem: reason });
  });

  it("始めた時から連携が変わっていれば保存しない。「渡すとき」だけの変更と、もう一方のクラウドの変更は妨げない", async () => {
    const at = await setup();
    const id = await at.running();
    await at.federate({ cloud: "aws", role_arn: ROLES[1], delivery: "ask" });
    expect(await at.report(id, "result", { result: resultOf() })).toEqual(refused("setting_changed"));
    expect(at.federation()).toEqual({ aws: { role_arn: ROLES[1], delivery: "ask" } });
    expect(await at.shown()).toMatchObject({ state: "failed", problem: "setting_changed" });

    const again = await at.running();
    await at.federate({ cloud: "aws", role_arn: ROLES[1], delivery: "always" });
    await at.federate({ cloud: "gcp", provider: PROVIDER, service_account: null, delivery: "ask" });
    await at.told(again, "result", { result: resultOf() });
    expect(at.federation()).toEqual({ aws: { role_arn: ROLES[0], delivery: "always" }, gcp: { provider: PROVIDER, delivery: "ask" } });
  });

  const LATE: readonly (readonly [string, string, (at: At) => Promise<string>])[] = [
    ["取り消した準備", "state_mismatch", async (at) => {
      const id = await at.running();
      await at.step("cancel", id);
      return id;
    }],
    ["期限の切れた準備", "expired", async (at) => {
      const id = await at.running();
      at.now.ms += 1_800_000;
      return id;
    }],
    ["人がまだ確かめていない準備", "state_mismatch", (at) => at.confirming(1)],
  ];
  it.each(LATE)("%s に届いた結果では、連携も準備も変えず、理由を返す", async (_name, reason, prepare) => {
    const at = await setup();
    const id = await prepare(at);
    const before = at.row(id);
    expect(await at.report(id, "result", { result: resultOf() })).toEqual(refused(reason));
    expect(at.federation()).toBeUndefined();
    expect(at.row(id)).toEqual(before);
  });
});

describe("だれの準備か・記録・トグル", () => {
  it("ほかの PC の準備は、指示に出ず、どの知らせも断り、行も連携も変えない", async () => {
    const at = await setup();
    const id = await at.started({ machine_id: MCH2 });
    expect([await at.isTold(), await at.list()]).toEqual([undefined, []]);
    const { publicKey } = await createOpeningKey();
    const before = at.row(id, MCH2);
    const reports: readonly (readonly [string, object])[] = [
      ["preparing", {}],
      ["received", {}],
      ["stopped", {}],
      ["waiting", { url: LOGIN_URL, user_code: null, public_key: publicKey }],
      ["choosing", { signed_in_as: null, targets: [{ target_id: "123456789012", role: null, name: null }] }],
      ["checked", { signed_in_as: null, check: checkOf(1) }],
      ["failed", { problem: "other" }],
      ["result", { result: resultOf() }],
    ];
    for (const [kind, fields] of reports) expect(await at.report(id, kind, fields), kind).toEqual(refused("not_found"));
    expect(at.row(id, MCH2)).toEqual(before);
    expect(at.federation()).toBeUndefined();
  });

  it("保存したことと断ったことが、だれが・どのプロジェクトの・どのクラウドかとともに残る。段の知らせは残さない", async () => {
    const at = await setup();
    const id = await at.running();
    expect(at.audits()).toEqual([]);
    await at.told(id, "result", { result: resultOf() });
    const again = await at.running();
    await at.report(again, "result", { result: resultOf({ candidates: [candidate(ROLES[1])] }) });
    const entry = (setup_id: string, reasons: string[]) =>
      expect.objectContaining({ actor: expect.objectContaining({ kind: "machine", user_id: OWNER }), target_ids: expect.arrayContaining([PRJ, setup_id, MCH]), clouds: ["aws"], result: { outcome: "ok", status: 200, reasons } });
    expect(at.audits()).toHaveLength(2);
    expect(at.audits()).toEqual(expect.arrayContaining([entry(id, []), entry(again, ["result_mismatch"])]));
    expect(JSON.stringify(at.audits())).not.toContain("arn:aws");
  });

  it("トグルが Off なら、PC の経路も断り、「管理者に頼む」の保存は通る", async () => {
    const at = await setup({ isOn: false });
    const setup_id = `cst_${uuid(0x77)}`;
    for (const [path, body] of [["cloud_setups/list", {}], ["cloud_setup_reports/create", { setup_id, kind: "preparing" }]] as const) {
      expect(await at.pc.request(path, body)).toMatchObject({ status: 404, body: { reason: "feature_disabled" } });
    }
    await at.federate({ cloud: "aws", role_arn: ROLES[0], delivery: "always" });
    expect(at.federation()).toEqual({ aws: { role_arn: ROLES[0], delivery: "always" } });
  });
});

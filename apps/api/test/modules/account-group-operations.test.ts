import { writeRow } from "@nd-factory/contracts/row-codec";
import { type AccountGroupRef, accountGroupsCodec, type HeldAccountGroupRef } from "@nd-factory/contracts/rows/account-groups";
import { connectorConnectionWriterOf } from "@nd-factory/contracts/rows/connectors";
import type { MachineRow, SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { sessionSecretsWanted } from "../../src/modules/local/containers.ts";
import { createSecretEntryCheck, createTransferCheck } from "../../src/modules/secrets/index.ts";
import { humanContextOf } from "../../src/modules/operate.ts";
import { delegation, human, INC, MCH, MEMBER, mission, OWNER, PRJ, refusal, refusalAtLimit, TEAM, uuid, world } from "./world.ts";

// アカウントグループを足す・消す操作と、シークレットを入れる・移す操作（docs/nd-factory/work-teams.md の「保存する形と操作」）。
// 渡るものの判定は account-groups.test.ts が確かめる

const [ME, HIM, AI] = [human(OWNER), human(MEMBER), mission(OWNER)];
const AT = "2026-12-01T00:00:00.000Z";
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const SECRET = { holder: "user", project_ids: [PRJ], name: "GOOGLE_APPLICATION_CREDENTIALS", kind: "env", delivery: "always", description: "見本の用途", value: "example-value" };
const NOT_FOUND = refusal(404, "not_found");
const PLAN_REQUIRED = refusal(403, "account_group_plan_required");
const OFF = refusal(404, "feature_disabled");
const encrypt = async (value: string) => ({ ciphertext: new Uint8Array(Buffer.from(value)) });

function setup({ on = true }: { on?: boolean } = {}) {
  const w = world({ encrypt });
  w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "account_groups", on, updated_at: AT }));
  w.machine(MCH, OWNER, { containers: "ready" });
  const add = async (name: string, principal: Principal = ME) => (await w.call(principal, "account_groups.create", { name })).item["account_group"] as `acg_${string}`;
  const groups = async (principal: Principal = ME) => (await w.read(principal, "account_groups.list", {})).items;
  const create = (over: object = {}, principal: Principal = ME) => w.call(principal, "secrets.create", { ...SECRET, ...over });
  const made = async (account_group?: HeldAccountGroupRef, over: object = {}) => {
    const created = await create({ ...(account_group === undefined ? {} : { account_group }), ...over });
    expect(created).toMatchObject({ ok: true });
    return created.item["secret_id"] as string;
  };
  const versionOf = (secret_id: string) => w.table.rows("secrets").find((row) => row["sk"] === `SECRET#${secret_id}`)!["version"];
  const update = (secret_id: string, over: object, principal: Principal = ME) => w.read(principal, "secrets.update", { holder: "user", secret_id, version: versionOf(secret_id), ...over });
  const move = (secret_id: string, account_group: HeldAccountGroupRef, principal: Principal = ME) => update(secret_id, { account_group }, principal);
  const remove = (secret_id: string, principal: Principal = ME) => w.read(principal, "secrets.delete", { holder: "user", secret_id, version: versionOf(secret_id) });
  const listed = async (principal: Principal = ME, over: object = {}) => (await w.read(principal, "secrets.list", { holder: "user", ...over })).items?.map((s) => [s["secret_id"], s["account_group"]]);
  const names = () => w.table.rows("secrets").map((row) => String(row["sk"])).filter((sk) => sk.startsWith("NAME#")).toSorted();
  const wanted = () => sessionSecretsWanted(w.db, { row: w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow }, w.now.ms);
  // AI のセッション。mission(OWNER) の証明が指す
  const aiIn = (account_group: SessionContainerRow["account_group"]) =>
    w.session({ consultation: { theme_id: `thm_${uuid(1)}`, web: false, mission: true } as never, ...(account_group === undefined ? {} : { account_group }) });
  const beforeStart = async (item: { account_group?: AccountGroupRef } = {}, principal: Principal = ME) => {
    const result = await w.read(principal, "session_secrets.list", { project_id: PRJ, repository: "acme/web", ...item });
    return result.ok ? result.items.map((s) => s["secret_id"]) : result;
  };
  return { ...w, add, groups, create, made, update, move, remove, listed, names, wanted, aiIn, beforeStart };
}

describe("アカウントグループを足す・名前を変える・消す", () => {
  it("足すまでは初めのものだけがあり、足すと足した順に並ぶ。名前は初めのものも変えられる", async () => {
    const w = setup();
    expect(await w.groups()).toEqual([{ account_group: "default", name: "default" }]);
    expect(await w.read(ME, "account_groups.update", { account_group: "default", name: "取引先 A" })).toEqual(NOT_FOUND);
    const b = await w.add("取引先 B");
    const c = await w.add("取引先 C");
    expect(await w.read(ME, "account_groups.update", { account_group: "default", name: "取引先 A" })).toMatchObject({ ok: true });
    expect(await w.read(ME, "account_groups.update", { account_group: c, name: "取引先 D" })).toEqual({ ok: true, item: { account_group: c, name: "取引先 D" } });
    expect(await w.groups()).toEqual([{ account_group: "default", name: "取引先 A" }, { account_group: b, name: "取引先 B" }, { account_group: c, name: "取引先 D" }]);
  });

  it("足せるのは 20 までで、次は 409 account_group_limit", async () => {
    const w = setup();
    for (let n = 0; n < 20; n += 1) await w.add(`acme-${n}`);
    expect(await w.call(ME, "account_groups.create", { name: "acme-21" })).toEqual(refusalAtLimit("account_group_limit", { now: 20, limit: 20, unit: "items", reduce: "remove" }));
    expect(await w.groups()).toHaveLength(21);
  });

  it("消せるのは、シークレットも接続も入っていない、追加したものだけ", async () => {
    const w = setup();
    const [b, c] = [await w.add("取引先 B"), await w.add("取引先 C")];
    const drop = (account_group: string) => w.read(ME, "account_groups.delete", { account_group });
    const inUse = refusal(409, "account_group_in_use");
    expect(await drop("default")).toMatchObject({ ok: false });
    const secret = await w.made(b);
    expect(await drop(b)).toEqual(inUse);
    await w.remove(secret);
    w.table.seed("connectors", writeRow(connectorConnectionWriterOf({ account_group: c }), { ...base, schema_version: 2, connection_id: `cnn_${uuid(0xc1)}`, holder_id: OWNER, connector: "notion", app: { kind: "auto", client_id: "client-1" }, access: "read", state: "connected", account_group: c, connected_at: AT, updated_at: AT }));
    expect(await drop(c)).toEqual(inUse);
    expect(await drop(b)).toEqual({ ok: true, item: { account_group: b } });
    expect(await drop(b)).toEqual(NOT_FOUND);
    expect((await w.groups()).map((g) => g["account_group"])).toEqual(["default", c]);
  });

  it("消して 1 つに戻るときに、同じ名前のシークレットが残っていれば 409 name_taken。1 つに戻った後も、同じ名前は 1 つに保つ", async () => {
    const w = setup();
    const b = await w.add("取引先 B");
    const first = await w.made("default");
    await w.made("any");
    const drop = () => w.read(ME, "account_groups.delete", { account_group: b });
    expect(await drop()).toEqual(refusal(409, "name_taken"));
    await w.remove(first);
    expect(await drop()).toMatchObject({ ok: true });
    expect(await w.create()).toEqual(refusal(409, "name_taken"));
    expect(await w.create({ name: "ACME_OTHER", account_group: "any" })).toEqual(NOT_FOUND);
  });

  it("消す操作と並んでシークレットを入れると、組の行の版が進むので、片方だけが通る", async () => {
    const w = setup();
    const b = await w.add("取引先 B");
    const results = await Promise.all([w.create({ account_group: b }), w.read(ME, "account_groups.delete", { account_group: b })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const kept = (await w.groups()).map((g) => g["account_group"]);
    for (const [, group] of (await w.listed())!) expect(kept).toContain(group);
  });
});

describe("シークレットの登録", () => {
  it("同じ名前を、アカウントグループごとと「どのグループでも使う」に 1 つずつ登録でき、同じグループでは渡すプロジェクトが重ならなくても 409 name_taken", async () => {
    const w = setup();
    const b = await w.add("取引先 B");
    const ids = [await w.made("default"), await w.made(b), await w.made("any")];
    expect((await w.listed())!.toSorted()).toEqual([[ids[0], "default"], [ids[1], b], [ids[2], "any"]].toSorted());
    expect(w.names()).toEqual([`NAME#${SECRET.name}`, `NAME#${SECRET.name}#${b}`, `NAME#${SECRET.name}#any`].toSorted());
    for (const account_group of ["default", b, "any"]) expect(await w.create({ account_group, project_ids: [] })).toEqual(refusal(409, "name_taken"));
    expect(await w.listed(ME, { account_group: b })).toEqual([[ids[1], b]]);
    // 消すのは、そのグループの名前の控えだけ
    await w.remove(ids[1]!);
    expect(w.names()).toEqual([`NAME#${SECRET.name}`, `NAME#${SECRET.name}#any`]);
    expect(await w.create({ account_group: b })).toMatchObject({ ok: true });
  });

  it("2 つ以上の人が指定を省くと 400 account_group_required、無いグループを指すと 404。1 つの人は前と同じに登録できる", async () => {
    const w = setup();
    expect((await w.create({ name: "ACME_BEFORE" })).item).toMatchObject({ account_group: "default" });
    await w.add("取引先 B");
    expect(await w.create()).toEqual(refusal(400, "account_group_required"));
    expect(await w.create({ account_group: `acg_${uuid(0x99)}` })).toEqual(NOT_FOUND);
    expect(await w.read(ME, "secrets.list", { holder: "user", account_group: `acg_${uuid(0x99)}` })).toEqual(NOT_FOUND);
    // チームとプロジェクトの置き場には無い
    expect((await w.create({ holder: "team", team_id: TEAM })).item).toMatchObject({ account_group: null });
    expect(await w.create({ holder: "team", team_id: TEAM, account_group: "default" })).toMatchObject({ ok: false, reason: "item_invalid" });
  });

  it("AI が出す案と転送の検査は、アカウントグループを分けていることを断りに書かない", async () => {
    const w = setup();
    await w.add("取引先 B");
    const deps = { visibleProjects: async () => [PRJ], encrypt, isPrivateRepository: async () => true } as never;
    const ctx = humanContextOf(w.db, w.clock, OWNER);
    expect(await createSecretEntryCheck(deps)(ctx, { kind: "secret_entry", place: { holder: "user", project_ids: [PRJ] }, name: "ACME_API_KEY", secret_kind: "env", delivery: "ask", description: "見本" } as never)).toBeNull();
    expect(await createTransferCheck(deps)(ctx, { group: undefined, target: { holder: "user", team_id: null, name: "ACME_API_KEY", project_ids: [PRJ], delivery: "ask", replace: false } as never, description: "見本", kind: "env" })).toBe("not_found");
  });
});

describe("シークレットを移す", () => {
  it("名前の控えも移り、移す先に同じ名前があれば 409 name_taken で何も変わらない", async () => {
    const w = setup();
    const b = await w.add("取引先 B");
    const secret = await w.made("default");
    for (const [to, sk] of [[b, `#${b}`], ["any", "#any"], ["default", ""]] as const) {
      expect((await w.move(secret, to)).item).toMatchObject({ account_group: to });
      expect(w.names()).toEqual([`NAME#${SECRET.name}${sk}`]);
    }
    await w.made(b);
    const before = w.table.rows("secrets");
    expect(await w.move(secret, b)).toEqual(refusal(409, "name_taken"));
    expect(w.table.rows("secrets")).toEqual(before);
    // 今と同じグループを指すのは、移すことにしない
    expect(await w.move(secret, "default")).toMatchObject({ ok: true });
  });

  it("2 つ目を足しただけでは動いているセッションに渡るものが変わらず、鍵を移すと組から外れて、次に始まるシェルから消える", async () => {
    const w = setup();
    const [stays, moves] = [await w.made(undefined, { name: "ACME_STAYS" }), await w.made(undefined, { name: "ACME_MOVES" })];
    w.session({ secret_ids: [stays, moves] as never, live_secrets: true, resumed_at: new Date(w.now.ms).toISOString() });
    const given = () => w.table.rows("local").find((r) => String(r["sk"]).startsWith("CONTAINER#"))!["secret_ids"];
    w.now.ms += 1000;
    const b = await w.add("取引先 B");
    expect(await w.wanted()).toEqual([]);
    expect(given()).toEqual([stays, moves]);
    expect(await w.move(moves, b)).toMatchObject({ ok: true });
    expect(await w.wanted()).toMatchObject([{ revision: 1 }]);
    expect(given()).toEqual([stays]);
  });
});

it("始める前の一覧は、選んだアカウントグループのものと「どのグループでも使う」ものを返し、省くと後のものだけにする", async () => {
  const w = setup();
  const b = await w.add("取引先 B");
  const [first, inB, any] = [await w.made("default", { name: "ACME_A" }), await w.made(b, { name: "ACME_B" }), await w.made("any", { name: "ACME_C" })];
  expect(await w.beforeStart({ account_group: "default" })).toEqual([first, any]);
  expect(await w.beforeStart({ account_group: b })).toEqual([inB, any]);
  expect(await w.beforeStart()).toEqual([any]);
  expect(await w.beforeStart({ account_group: `acg_${uuid(0x99)}` })).toEqual(NOT_FOUND);
});

describe("ミッションのセッションの AI", () => {
  const grouped = async () => {
    const w = setup();
    const [b, c] = [await w.add("取引先 B"), await w.add("取引先 C")];
    const secrets = { first: await w.made("default"), b: await w.made(b), c: await w.made(c), any: await w.made("any", { name: "ACME_SHARED" }) };
    return { ...w, b, c, secrets };
  };

  it("一覧にはそのセッションのものと「どのグループでも使う」ものだけが出て、ほかのグループのものは、無いものと同じに断る", async () => {
    const w = await grouped();
    w.aiIn(w.b);
    expect(await w.groups(AI)).toEqual([{ account_group: w.b, name: "取引先 B" }]);
    expect((await w.listed(AI))!.toSorted()).toEqual([[w.secrets.b, w.b], [w.secrets.any, "any"]].toSorted());
    expect((await w.beforeStart({}, AI) as string[]).toSorted()).toEqual([w.secrets.b, w.secrets.any].toSorted());
    for (const account_group of ["default", w.c, `acg_${uuid(0x99)}`] as const) {
      expect(await w.read(AI, "secrets.list", { holder: "user", account_group })).toEqual(NOT_FOUND);
      expect(await w.beforeStart({ account_group }, AI)).toEqual(NOT_FOUND);
      expect(await w.create({ name: "ACME_NEW", account_group }, AI)).toEqual(NOT_FOUND);
    }
    expect(await w.update(w.secrets.c, { delivery: "ask" }, AI)).toEqual(NOT_FOUND);
    expect(await w.remove(w.secrets.c, AI)).toEqual(NOT_FOUND);
    for (const [operation, item] of [["update", { account_group: w.b, name: "acme" }], ["delete", { account_group: w.c }]] as const) {
      expect(await w.read(AI, `account_groups.${operation}`, item)).toMatchObject({ reason: "human_only" });
    }
  });

  it("接続の確認の一覧にも、ほかのグループのシークレットの名前が出ず、確認も頼めない", async () => {
    const w = await grouped();
    w.machine(MCH, OWNER, { containers: "ready", runtime_features: ["secret_check"] });
    const npm = await w.made(w.c, { name: "NPM_TOKEN" });
    expect(await w.call(ME, "secret_checks.create", { project_id: PRJ, secret_id: npm })).toMatchObject({ ok: true });
    expect((await w.read(ME, "secret_checks.list", {})).items).toHaveLength(1);
    w.aiIn(w.b);
    expect((await w.read(AI, "secret_checks.list", {})).items).toEqual([]);
    expect(await w.call(AI, "secret_checks.create", { project_id: PRJ, secret_id: npm })).toEqual(NOT_FOUND);
  });

  it("鍵を別のグループか「どのグループでも使う」へ直に移す変更は、どれも同じ 403 account_group_plan_required で断り、何も変わらない。自分のセッションのものへ絞る変更は、案にならず、すぐ変わる", async () => {
    const w = await grouped();
    w.aiIn(w.b);
    const before = w.table.rows("secrets");
    for (const to of ["default", w.c, "any", `acg_${uuid(0x99)}`] as const) expect(await w.move(w.secrets.b, to, AI)).toEqual(PLAN_REQUIRED);
    expect(w.table.rows("secrets")).toEqual(before);
    expect((await w.move(w.secrets.any, w.b, AI)).item).toMatchObject({ account_group: w.b });
    expect(await w.listed()).toContainEqual([w.secrets.any, w.b]);
    expect(w.table.rows("local").filter((row) => String(row["sk"]).startsWith("SETTING_PLAN#"))).toEqual([]);
  });

  it("登録は、省いてもそのセッションのものに入る。選ばずに始めたセッションからは登録できない", async () => {
    const w = await grouped();
    w.aiIn(w.b);
    expect((await w.create({ name: "ACME_NEW" }, AI)).item).toMatchObject({ account_group: w.b });
    w.aiIn("none");
    expect(await w.groups(AI)).toEqual([]);
    expect(await w.listed(AI)).toEqual([[w.secrets.any, "any"]]);
    expect(await w.create({ name: "ACME_LATER" }, AI)).toEqual(NOT_FOUND);
  });

  it("アカウントグループが 1 つの人では、セッションが分からなくても前と同じに読み書きできる", async () => {
    const w = setup();
    const secret = await w.made();
    expect(await w.groups(AI)).toEqual([{ account_group: "default", name: "default" }]);
    expect(await w.listed(AI)).toEqual([[secret, "default"]]);
    expect(await w.create({ name: "ACME_NEW" }, AI)).toMatchObject({ ok: true });
    expect(await w.move(secret, "any", AI)).toEqual(PLAN_REQUIRED);
  });
});

it("同じチームの人と委任への応答に、本人のほかのアカウントグループが出ない", async () => {
  const w = setup();
  w.seat(TEAM, MEMBER, "owner");
  const b = await w.add("取引先 B");
  await w.made(b);
  const team = await w.create({ holder: "team", team_id: TEAM });
  expect(team).toMatchObject({ ok: true });
  expect(await w.groups(HIM)).toEqual([{ account_group: "default", name: "default" }]);
  expect(await w.read(HIM, "account_groups.update", { account_group: b, name: "acme" })).toEqual(NOT_FOUND);
  expect(await w.read(HIM, "account_groups.delete", { account_group: b })).toEqual(NOT_FOUND);
  expect(await w.beforeStart({ account_group: b }, HIM)).toEqual(NOT_FOUND);
  const seen = JSON.stringify([await w.read(HIM, "secrets.list", { holder: "team", team_id: TEAM }), await w.read(HIM, "secrets.list", { holder: "user" }), await w.beforeStart({}, HIM), await w.read(HIM, "audit_records.list", { team_id: TEAM })]);
  expect(seen).not.toContain("acg_");
  const agent = delegation(OWNER);
  expect(await w.read(agent, "account_groups.list", {})).toEqual(NOT_FOUND);
  expect(await w.beforeStart({ account_group: b }, agent)).toEqual(NOT_FOUND);
});

it("トグルが Off なら、足す・名前を変える・消す・グループを指す登録と変更を断る。指さない登録と、2 つ以上の人の判定は変わらない", async () => {
  const w = setup({ on: false });
  const b = `acg_${uuid(0xb)}` as const;
  expect(await w.call(ME, "account_groups.create", { name: "取引先 B" })).toEqual(OFF);
  const secret = await w.made();
  w.table.seed("users", writeRow(accountGroupsCodec, { ...base, user_id: OWNER, default_name: "default", groups: [{ group_id: b, name: "取引先 B" }] }));
  expect(await w.read(ME, "account_groups.update", { account_group: b, name: "acme" })).toEqual(OFF);
  expect(await w.read(ME, "account_groups.delete", { account_group: b })).toEqual(OFF);
  expect(await w.create({ name: "ACME_NEW", account_group: b })).toEqual(OFF);
  expect(await w.move(secret, b)).toEqual(OFF);
  expect(await w.update(secret, { delivery: "ask" })).toMatchObject({ ok: true });
  expect(await w.create({ name: "ACME_NEW" })).toEqual(refusal(400, "account_group_required"));
  expect(await w.beforeStart({ account_group: b })).toEqual([]);
});

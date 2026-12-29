import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { delegationCodec } from "@nd-factory/contracts/rows/users";
import { CHILD_CONSENT_VERSION, GUARDIAN_PROMISE_VERSION } from "@nd-factory/contracts/values";
import { newId } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { delegation, human, id, INC, MEMBER, mission, OUTSIDER, OWNER, PRJ, refusal, type Result, T0, TEAM, world } from "./world.ts";

// 子どもの一覧・足す・直す・外す・戻す操作と同意の記録（docs/nd-factory/kids-mode.md の「子どもを足す」）

const DAY = 86_400_000;
const AT = "2026-12-01T00:00:00.000Z";
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const ME = human(OWNER);
// 2026 年 12 月に小学 5 年
const SORA = { nickname: "そら", birth_year: 2015, birth_month: 6 };
const CONSENT = { is_guardian: true, consent_version: CHILD_CONSENT_VERSION };

function setup({ flag = true, childMode = true } = {}) {
  const w = world();
  if (flag) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "guide.kids_mode", on: true, updated_at: AT }));
  // 持ち主が任せた AI のエージェントの委任（world.ts の delegation）
  w.table.seed("users", writeRow(delegationCodec, { ...base, delegation_id: id("usr", 9).replace("usr", "dlg") as `dlg_${string}`, user_id: OWNER, client_name: "acme-agent", scope_project_ids: [PRJ], scope_kind: "manage", secret_sha256: "0".repeat(64), expires_at: "2099-01-01T00:00:00.000Z", created_at: AT }));
  const teamRow = () => w.table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" })!;
  if (childMode) w.table.seed("teams", { ...teamRow(), child_mode: true });
  const allow = () => w.read(ME, "team_child_modes.update", { team_id: TEAM, version: teamRow()["version"], child_mode: true, promise_version: GUARDIAN_PROMISE_VERSION });
  const stop = () => w.read(ME, "team_child_modes.update", { team_id: TEAM, version: teamRow()["version"], child_mode: false });
  const add = (over: object = {}, who = ME) => w.call(who, "children.create", { team_id: TEAM, ...SORA, ...CONSENT, ...over });
  const added = async (over: object = {}) => String((await add(over)).item["user_id"]);
  const list = async (over: object = {}) => (await w.read(ME, "children.list", { team_id: TEAM, ...over })).items;
  const rowOf = (user_id: string) => w.table.row("teams", { pk: `TEAM#${TEAM}`, sk: `CHILD#${user_id}` })!;
  const act = (operation: string, user_id: string, over: object = {}, who = ME) => w.read(who, operation, { team_id: TEAM, user_id, version: rowOf(user_id)["version"], ...over });
  const update = (user_id: string, over: object = {}) => act("children.update", user_id, { ...SORA, stage: "g5", stage_fixed: false, ...over });
  const remove = (user_id: string) => act("children.delete", user_id);
  const restore = (user_id: string) => act("children.restore", user_id);
  const consents = () => w.table.rows("teams").filter((row) => String(row["sk"]).startsWith("CHILD_CONSENT#"));
  const isChildMode = async () => (await w.read(ME, "teams.get", { team_id: TEAM })).item["child_mode"] === true;
  // 次の確定の直前に 1 回だけ、ほかの操作を割り込ませる
  const before = (hook: () => Promise<Result>) => {
    const commit = w.db.transactWrite.bind(w.db);
    let cut: Result | undefined;
    Object.assign(w.db, {
      transactWrite: async (items: Parameters<typeof commit>[0]) => {
        if (items.some((i) => i.table === "teams")) {
          Object.assign(w.db, { transactWrite: commit });
          cut = await hook();
        }
        return commit(items);
      },
    });
    return () => cut;
  };
  return { ...w, allow, stop, add, added, list, rowOf, act, update, remove, restore, consents, isChildMode, before };
}

describe("子どもを足す", () => {
  it("一覧に載り、学年から決まる段が入り、だれが・いつ・どの版の文に同意したかが 1 行残る", async () => {
    const w = setup();
    const user_id = await w.added();
    expect(await w.list()).toEqual([{ user_id, ...SORA, stage: "g5", stage_fixed: false, added_at: new Date(T0).toISOString(), version: 1 }]);
    expect(w.consents()).toEqual([expect.objectContaining({ team_id: TEAM, child_user_id: user_id, agreed_by: OWNER, agreed_at: new Date(T0).toISOString(), is_guardian: true, consent_version: CHILD_CONSENT_VERSION })]);
  });

  it("子どもを直して外しても、同意の行は変わらずに残る", async () => {
    const w = setup();
    const user_id = await w.added();
    const agreed = w.consents();
    await w.update(user_id, { nickname: "うみ" });
    expect(await w.remove(user_id)).toMatchObject({ ok: true });
    expect(w.consents()).toEqual(agreed);
    await w.added();
    expect(w.consents()).toHaveLength(2);
    expect(w.consents()).toContainEqual(agreed[0]);
  });

  it("保護者でないときは、保護者の同意を得たことを選ばないと足せない", async () => {
    const w = setup();
    for (const over of [{ is_guardian: false }, { is_guardian: false, guardian_consent: false }, { is_guardian: undefined }]) expect(await w.add(over)).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.list()).toEqual([]);
    expect(w.consents()).toEqual([]);
    expect(await w.add({ is_guardian: false, guardian_consent: true })).toMatchObject({ ok: true });
    expect(w.consents()).toEqual([expect.objectContaining({ is_guardian: false })]);
  });

  it("今の版でない文への同意では足せない", async () => {
    const w = setup();
    expect(await w.add({ consent_version: CHILD_CONSENT_VERSION + 1 })).toMatchObject(refusal(400, "item_invalid"));
    expect(w.consents()).toEqual([]);
  });

  it.each([
    ["小学 1 年", { birth_year: 2019, birth_month: 4 }],
    ["中学を卒業した後の年度", { birth_year: 2011, birth_month: 3 }],
  ])("%s の子は、対象の外の学年だと分かる理由で断り、何も残さない", async (_who, birth) => {
    const w = setup();
    expect(await w.add(birth)).toMatchObject(refusal(409, "child_grade_out_of_range"));
    expect(await w.list()).toEqual([]);
    expect(w.consents()).toEqual([]);
  });

  it("段は、学年から決まる段の 1 つ上か下まで選べる", async () => {
    const w = setup();
    expect(await w.add({ stage: "g3" })).toMatchObject(refusal(409, "child_stage_out_of_range"));
    expect(await w.add({ stage: "g6", stage_fixed: true })).toMatchObject({ ok: true });
    expect(await w.list()).toEqual([expect.objectContaining({ stage: "g6", stage_fixed: true })]);
  });

  it("残すのは、ニックネーム・生まれた年と月・段と設定だけで、ほかの項目を送ると断って保存しない", async () => {
    const w = setup();
    const extras = { birth_day: 12, real_name: "山田 そら", school: "acme 小学校" };
    for (const [key, value] of Object.entries(extras)) expect(await w.add({ [key]: value })).toMatchObject(refusal(400, "item_invalid"));
    const user_id = await w.added();
    for (const [key, value] of Object.entries(extras)) expect(await w.update(user_id, { [key]: value })).toMatchObject(refusal(400, "item_invalid"));
    const columns = ["pk", "sk", "schema_version", "version", "incarnation", "team_id", "user_id", "added_at", "nickname", "birth_year", "birth_month", "stage", "stage_fixed"];
    expect(Object.keys(w.rowOf(user_id)).sort()).toEqual(columns.sort());
    expect(JSON.stringify([w.consents(), w.table.rows("audit"), w.table.rows("idempotency")])).not.toMatch(/そら|birth|山田|acme 小学校/);
  });
});

describe("子どもの操作を呼べる人", () => {
  const OPERATIONS = ["children.list", "children.create", "children.update", "children.delete", "children.restore"];
  const itemOf = (operation: string, user_id: string): object => {
    if (operation === "children.list") return {};
    if (operation === "children.create") return { ...SORA, ...CONSENT };
    return { user_id, version: 1, ...(operation === "children.update" ? { ...SORA, stage: "g5", stage_fixed: false } : {}) };
  };
  const callAs = (w: ReturnType<typeof setup>, who: Parameters<typeof w.call>[0], operation: string, user_id: string) =>
    w.call(who, operation, { team_id: TEAM, ...itemOf(operation, user_id) }, operation === "children.create");

  it.each(OPERATIONS)("%s は、メンバーには 403、席の無い人と子どもには 404 で断り、何も変えない", async (operation) => {
    const w = setup();
    const user_id = await w.added();
    const before = w.table.rows("teams");
    expect(await callAs(w, human(MEMBER), operation, user_id)).toMatchObject(refusal(403, "role_insufficient"));
    expect(await callAs(w, human(OUTSIDER), operation, user_id)).toMatchObject(refusal(404, "not_found"));
    expect(await callAs(w, human(user_id as typeof OWNER), operation, user_id)).toMatchObject(refusal(404, "not_found"));
    expect(w.table.rows("teams")).toEqual(before);
  });

  it.each(OPERATIONS)("%s は、チャイルドモードが Off のチームでは 409、トグルが Off なら 404 feature_disabled で断る", async (operation) => {
    const user_id = id("usr", 0x30);
    expect(await callAs(setup({ childMode: false }), ME, operation, user_id)).toMatchObject(refusal(409, "child_mode_off"));
    expect(await callAs(setup({ flag: false }), ME, operation, user_id)).toMatchObject(refusal(404, "feature_disabled"));
  });

  it("足す操作は、持ち主の委任とミッションの証明からは 403 で、同意も残らない", async () => {
    const w = setup();
    for (const who of [delegation(OWNER), mission(OWNER)]) expect(await w.add({}, who)).toMatchObject({ status: 403, reason: "human_only" });
    expect(await w.list()).toEqual([]);
    expect(w.consents()).toEqual([]);
  });

  it("同意を伴わない操作は、持ち主の委任から呼べる", async () => {
    const w = setup();
    const user_id = await w.added();
    const agent = delegation(OWNER);
    expect(await w.act("children.update", user_id, { ...SORA, nickname: "うみ", stage: "g5", stage_fixed: false }, agent)).toMatchObject({ ok: true });
    expect(await w.act("children.delete", user_id, {}, agent)).toMatchObject({ ok: true });
    expect(await w.act("children.restore", user_id, {}, agent)).toMatchObject({ ok: true });
    expect((await w.read(agent, "children.list", { team_id: TEAM })).items).toMatchObject([{ user_id, nickname: "うみ" }]);
  });
});

describe("ニックネーム", () => {
  it.each([["空", ""], ["13 文字", "あ".repeat(13)], ["空白だけ", "　"], ["前後に空白", " そら"]])("%s なら、足すのも直すのも断る", async (_what, nickname) => {
    const w = setup();
    const user_id = await w.added();
    expect(await w.add({ nickname })).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.update(user_id, { nickname })).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.list()).toMatchObject([{ nickname: "そら" }]);
  });

  it("1 文字と 12 文字は足せる。絵文字も 1 文字と数える", async () => {
    const w = setup();
    for (const nickname of ["a", "あ".repeat(12), "🐈".repeat(12)]) expect(await w.add({ nickname })).toMatchObject({ ok: true });
  });

  it("チームのほかの子どもと重なると、足す・直す・戻すのどれも断る。全角と半角・大文字と小文字だけの違いも重なりとみなす", async () => {
    const w = setup();
    const removed = await w.added({ nickname: "Sora" });
    await w.remove(removed);
    await w.added({ nickname: "sora" });
    const other = await w.added({ nickname: "うみ" });
    const taken = refusal(409, "child_nickname_taken");
    expect(await w.add({ nickname: "ＳＯＲＡ" })).toMatchObject(taken);
    expect(await w.update(other, { nickname: "SORA" })).toMatchObject(taken);
    expect(await w.restore(removed)).toMatchObject(taken);
    expect((await w.list()).map((c) => c["nickname"]).sort()).toEqual(["sora", "うみ"]);
  });

  it("保存してあるニックネームが 12 文字を超えていれば、戻さない", async () => {
    const w = setup();
    const user_id = await w.added();
    await w.remove(user_id);
    const broken = { ...w.rowOf(user_id), nickname: "あ".repeat(13) };
    w.table.seed("teams", broken);
    expect(await w.restore(user_id).catch(() => ({ ok: false }))).not.toMatchObject({ ok: true });
    expect(w.rowOf(user_id)).toEqual(broken);
  });

  it("同じニックネームを同時に足すと、後の方を断る", async () => {
    const w = setup();
    const first = w.before(() => w.add());
    expect(await w.add()).toMatchObject(refusal(409, "child_nickname_taken"));
    expect(first()).toMatchObject({ ok: true });
    expect(await w.list()).toHaveLength(1);
    expect(w.consents()).toHaveLength(1);
  });
});

describe("子どもを直す", () => {
  it("送った項目に変わる。古い版なら 409 で変えない", async () => {
    const w = setup();
    const user_id = await w.added();
    expect(await w.update(user_id, { nickname: "うみ", birth_month: 7, stage: "g4", stage_fixed: true })).toMatchObject({ ok: true, item: { user_id, version: 2 } });
    expect(await w.list()).toMatchObject([{ nickname: "うみ", birth_month: 7, stage: "g4", stage_fixed: true, version: 2 }]);
    expect(await w.update(user_id, { nickname: "そら", version: 1 })).toMatchObject(refusal(409, "version_mismatch"));
  });

  it("対象の外の学年になる生まれた年と、学年に合わない段には直せない", async () => {
    const w = setup();
    const user_id = await w.added();
    expect(await w.update(user_id, { birth_year: 2020 })).toMatchObject(refusal(409, "child_grade_out_of_range"));
    expect(await w.update(user_id, { stage: "g2" })).toMatchObject(refusal(409, "child_stage_out_of_range"));
    expect(await w.list()).toMatchObject([{ ...SORA, stage: "g5", version: 1 }]);
  });

  it("学年が進んで段と離れた後も、ニックネームだけなら直せる", async () => {
    const w = setup();
    const user_id = await w.added({ stage_fixed: true });
    w.now.ms += 3 * 365 * DAY;
    expect(await w.update(user_id, { nickname: "うみ", stage_fixed: true })).toMatchObject({ ok: true });
  });
});

describe("子どもを外して戻す", () => {
  it("外すと一覧から消えて、戻せる子どもの一覧にだけ載り、直せない。戻すと元の内容になる", async () => {
    const w = setup();
    const user_id = await w.added({ stage: "g6" });
    const [original] = await w.list();
    const restore_until = new Date(T0 + 30 * DAY).toISOString();
    expect(await w.remove(user_id)).toMatchObject({ ok: true, item: { restore_until } });
    expect(await w.list()).toEqual([]);
    expect(await w.list({ removed: true })).toEqual([{ ...original, version: 2, restore_until }]);
    expect(await w.update(user_id)).toMatchObject(refusal(404, "not_found"));
    expect(await w.remove(user_id)).toMatchObject(refusal(404, "not_found"));
    w.now.ms = T0 + 30 * DAY - 1;
    expect(await w.restore(user_id)).toMatchObject({ ok: true });
    expect(await w.list()).toEqual([{ ...original, version: 3 }]);
    expect(await w.list({ removed: true })).toEqual([]);
    expect(await w.restore(user_id)).toMatchObject(refusal(409, "state_mismatch"));
  });

  it("30 日を過ぎると、戻せず、戻せる子どもの一覧にも載らない", async () => {
    const w = setup();
    const user_id = await w.added();
    await w.remove(user_id);
    w.now.ms = T0 + 30 * DAY;
    expect(await w.restore(user_id)).toMatchObject(refusal(409, "child_restore_expired"));
    expect(await w.list({ removed: true })).toEqual([]);
  });

  it("外した子どもには自分の作品も見えず、チームも作れない。戻すとまた見える", async () => {
    const w = setup();
    const user_id = (await w.added()) as typeof OWNER;
    const own = newId("prj", w.clock);
    w.project(own, TEAM, { child_user_id: user_id });
    const get = () => w.read(human(user_id), "projects.get", { project_id: own });
    expect(await get()).toMatchObject({ ok: true });
    await w.remove(user_id);
    expect(await get()).toMatchObject(refusal(404, "not_found"));
    expect(await w.call(human(user_id), "teams.create", { name: "acme-kids" })).toMatchObject(refusal(403, "role_insufficient"));
    await w.restore(user_id);
    expect(await get()).toMatchObject({ ok: true });
  });
});

describe("子どもがいる間のチャイルドモード", () => {
  it("1 人でもいる間はやめられず、全員を外すとやめられる。やめている間は戻せない", async () => {
    const w = setup();
    const user_id = await w.added();
    expect(await w.stop()).toMatchObject(refusal(409, "team_has_children"));
    expect(await w.isChildMode()).toBe(true);
    await w.remove(user_id);
    expect(await w.stop()).toMatchObject({ ok: true });
    expect(await w.restore(user_id)).toMatchObject(refusal(409, "child_mode_off"));
    await w.allow();
    expect(await w.restore(user_id)).toMatchObject({ ok: true });
  });

  // 足す操作と戻す操作のそれぞれで、どちらが先に確定しても、Off のチームに子どもがいる状態にならない
  const JOIN = {
    足す: async (w: ReturnType<typeof setup>) => () => w.add(),
    戻す: async (w: ReturnType<typeof setup>) => {
      const user_id = await w.added();
      await w.remove(user_id);
      return () => w.restore(user_id);
    },
  };
  it.each(Object.entries(JOIN))("やめる途中で子どもを%s操作が先に確定すると、やめる方を断る", async (_name, prepare) => {
    const w = setup();
    const joined = w.before(await prepare(w));
    expect(await w.stop()).toMatchObject(refusal(409, "version_mismatch"));
    expect(joined()).toMatchObject({ ok: true });
    expect(await w.isChildMode()).toBe(true);
    expect(await w.list()).toHaveLength(1);
  });

  it.each(Object.entries(JOIN))("子どもを%s途中でやめる操作が先に確定すると、子どもの方を断る", async (_name, prepare) => {
    const w = setup();
    const join = await prepare(w);
    const consents = w.consents();
    const stopped = w.before(w.stop);
    expect(await join()).toMatchObject(refusal(409, "child_mode_off"));
    expect(stopped()).toMatchObject({ ok: true });
    expect(await w.isChildMode()).toBe(false);
    expect(w.consents()).toEqual(consents);
    await w.allow();
    expect(await w.list()).toEqual([]);
  });
});

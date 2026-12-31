import { OPERATIONS } from "@nd-factory/contracts/operations";
import { readRow, writeRow } from "@nd-factory/contracts/row-codec";
import { auditCodec, SAAS_AUDIT_PK } from "@nd-factory/contracts/rows/audit";
import { settingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { globalFlagCodec, saasOwnerCodec, saasOwnerMarkCodec } from "@nd-factory/contracts/rows/saas";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Principal } from "@nd-factory/core/auth";
import { writeHttpResponse } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { releaseSaasOwnerOf } from "../src/modules/saas/index.ts";
import { AT, issued, setupSessions, signedIn } from "./modules/mission-world.ts";
import { delegation, human, id, INC, MEMBER, mission, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, refusalAtLimit, TEAM } from "./modules/world.ts";

// 開発者モードの切り替え（docs/nd-factory/local-browser.md の「開発者モード」）の守り。dispatch と HTTP の入口から、本物のハンドラーを偽の表の上で呼ぶ

const LIST = "saas_developer_modes.list";
const UPDATE = "saas_developer_modes.update";
const ME = human(OWNER);
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const mode = (user_id: string, project_id: string, before: boolean) => ({ kind: "developer_mode", user_id, project_id, before, after: !before });

/** OWNER と OUTSIDER が SaaS オーナー。OUTSIDER は PRJ のチームに席が無く、OTHER_PRJ だけが見える。MEMBER は PRJ の見える、SaaS オーナーでない人 */
async function setup(localBrowser = true) {
  const w = await setupSessions();
  w.project(OTHER_PRJ, OTHER_TEAM);
  w.seat(OTHER_TEAM, OUTSIDER, "owner");
  for (const user_id of [MEMBER, OUTSIDER]) w.table.seed("users", writeRow(userCodec, { ...base, user_id, login_count: 1, display_name: `name-${user_id.slice(-1)}`, created_at: AT }));
  for (const user_id of [OWNER, OUTSIDER]) w.table.seed("saas", writeRow(saasOwnerCodec, { schema_version: 1, incarnation: INC, user_id, added_at: AT }));
  w.table.seed("saas", writeRow(saasOwnerMarkCodec, { ...base, owners: 2, assigned_at: AT }));
  w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name: "local_browser", on: localBrowser, updated_at: AT }));
  const update = (who: Principal, on: boolean, project_id: string = PRJ) => w.read(who, UPDATE, { project_id, on });
  const rows = () => w.table.rows("saas").filter((r) => String(r["sk"]).startsWith("DEVELOPER#")).map((r) => [r["user_id"], r["project_id"]]);
  const saasRecords = () =>
    w.table.rows("audit").filter((r) => r["pk"] === SAAS_AUDIT_PK).map((raw) => {
      const read = readRow(auditCodec, raw);
      if (!read.ok) throw new Error(read.reason);
      return read.row;
    });
  return { ...w, update, rows, saasRecords };
}

describe("開発者モードを入れる・切る", () => {
  it("本人の見えるプロジェクトだけが一覧に出て、入れた・切ったが前と後の値で SaaS 管理の操作の記録に残る", async () => {
    const w = await setup();
    expect(await w.update(ME, true)).toEqual({ ok: true, item: { project_id: PRJ, on: true } });
    const listed = (await w.read(ME, LIST, {})).items;
    expect(listed.find((p) => p["project_id"] === PRJ)).toMatchObject({ on: true });
    expect(listed.filter((p) => p["on"] === true)).toHaveLength(1);
    expect(listed.map((p) => p["project_id"])).not.toContain(OTHER_PRJ);
    expect(await w.update(ME, false)).toEqual({ ok: true, item: { project_id: PRJ, on: false } });
    expect(w.rows()).toEqual([]);
    expect(w.saasRecords().map((r) => [r.actor.user_id, r.operation, r.saas])).toEqual([
      [OWNER, UPDATE, [mode(OWNER, PRJ, false)]],
      [OWNER, UPDATE, [mode(OWNER, PRJ, true)]],
    ]);
  });

  it("今と同じ値を送り直しても、行も記録も増えない", async () => {
    const w = await setup();
    await w.update(ME, true);
    expect(await w.update(ME, true)).toMatchObject({ ok: true });
    expect(w.rows()).toEqual([[OWNER, PRJ]]);
    expect(w.saasRecords()).toHaveLength(1);
  });

  it("別の SaaS オーナーが入れた開発者モードは、自分の一覧に入った印を付けない", async () => {
    const w = await setup();
    w.seat(TEAM, OUTSIDER, "member");
    await w.update(ME, true);
    expect((await w.read(human(OUTSIDER), LIST, {})).items.find((p) => p["project_id"] === PRJ)).toMatchObject({ on: false });
  });

  it("1 人が入れられる数の上限を越えると 409 で断る", async () => {
    const w = await setup();
    const projects = Array.from({ length: 21 }, (_, n) => id("prj", 0x100 + n));
    for (const project of projects) w.project(project, TEAM);
    for (const project of projects.slice(0, 20)) expect(await w.update(ME, true, project)).toMatchObject({ ok: true });
    expect(await w.update(ME, true, projects[20])).toEqual(refusalAtLimit("developer_mode_limit", { now: 20, limit: 20, unit: "items", reduce: "stop" }));
    // 上限まで入れていても、SaaS オーナーを外せる
    expect(await w.read(human(OUTSIDER), "saas_owners.remove", { user_id: OWNER })).toMatchObject({ ok: true });
    expect(w.rows()).toEqual([]);
  });
});

describe("開発者モードの守り", () => {
  it("SaaS オーナーでない人には、プロジェクトが見えても、トグルが Off でも 404 not_found を返す", async () => {
    for (const on of [true, false]) {
      const w = await setup(on);
      expect(await w.update(human(MEMBER), true)).toEqual(refusal(404, "not_found"));
      expect(await w.read(human(MEMBER), LIST, {})).toEqual(refusal(404, "not_found"));
      expect(w.rows()).toEqual([]);
    }
  });

  it("本人に見えないプロジェクトは、無いプロジェクトと同じ 404 not_found", async () => {
    const w = await setup();
    expect(await w.update(ME, true, OTHER_PRJ)).toEqual(refusal(404, "not_found"));
    expect(await w.update(ME, true, id("prj", 0x999))).toEqual(refusal(404, "not_found"));
    expect(w.rows()).toEqual([]);
  });

  it("委任からは切り替えられず、一覧は委任の範囲のプロジェクトだけになる", async () => {
    const w = await setup();
    expect(await w.update(delegation(OWNER), true)).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.rows()).toEqual([]);
    expect((await w.read(delegation(OWNER), LIST, {})).items.map((p) => p["project_id"])).toEqual([PRJ]);
  });

  it("つないだタブの印のある要求と、ミッションの証明の要求は、入れることも切ることもできない", async () => {
    const w = await setup();
    const tab = signedIn(w, ME, "bcn_unknown");
    const token = await issued(w);
    for (const call of [tab, token]) expect(await call(UPDATE, { project_id: PRJ, on: true })).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.rows()).toEqual([]);
    // 同じ入口から、印の無い本人の要求は通る
    expect(await signedIn(w, ME)(UPDATE, { project_id: PRJ, on: true })).toMatchObject({ status: 200, item: { on: true } });
    for (const call of [tab, token]) expect(await call(UPDATE, { project_id: PRJ, on: false })).toMatchObject({ status: 403, reason: "human_only" });
    expect(await w.update(mission(OWNER), false)).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.rows()).toEqual([[OWNER, PRJ]]);
  });

  it("設定の案は、開発者モードの種類を受けない", () => {
    expect(settingChange.options.map((option) => option.shape.kind.value).filter((kind) => kind.includes("developer"))).toEqual([]);
  });

  it("ground を持つ理由で断っても、応答の本文に ground が載らない", async () => {
    const w = await setup(false);
    expect(OPERATIONS.find((op) => op.name === UPDATE)?.reasons.find((r) => r.code === "feature_disabled")).toMatchObject({ ground: "off" });
    const { body } = writeHttpResponse({ kind: "items", items: [await w.update(ME, true)] });
    expect(JSON.parse(body)).toEqual([{ ok: false, status: 404, reason: "feature_disabled" }]);
  });

  it("local_browser が Off の間は、読むことも切り替えることも feature_disabled で断る", async () => {
    const w = await setup(false);
    expect(await w.update(ME, true)).toEqual(refusal(404, "feature_disabled"));
    expect(await w.read(ME, LIST, {})).toEqual(refusal(404, "feature_disabled"));
    expect(w.rows()).toEqual([]);
  });

  it("通った要求も断った要求も、プロジェクトの監査ログの区切りに記録を残さない（ほかのメンバーに伝えない）", async () => {
    const w = await setup();
    await w.update(ME, true);
    await w.update(human(MEMBER), true);
    await w.update(delegation(OWNER), true);
    expect(w.table.rows("audit").filter((r) => r["operation"] === UPDATE && String(r["pk"]).startsWith("PROJECT#"))).toEqual([]);
  });
});

describe("SaaS オーナーを外れる・退会する", () => {
  it("SaaS オーナーを外すと、その人の行だけを消し、切ったことを同じ記録に残す", async () => {
    const w = await setup();
    await w.update(ME, true);
    await w.update(human(OUTSIDER), true, OTHER_PRJ);
    expect(await w.read(human(OUTSIDER), "saas_owners.remove", { user_id: OWNER })).toMatchObject({ ok: true });
    expect(w.rows()).toEqual([[OUTSIDER, OTHER_PRJ]]);
    expect(w.saasRecords().find((r) => r.operation === "saas_owners.remove")?.saas).toEqual([{ kind: "owner", user_id: OWNER, action: "remove" }, mode(OWNER, PRJ, true)]);
  });

  it("確定の直前に SaaS オーナーを外された人は、入れられない（404）", async () => {
    const w = await setup();
    const db = w.deps.db as { -readonly [K in keyof typeof w.deps.db]: (typeof w.deps.db)[K] };
    const { transactWrite } = db;
    db.transactWrite = async (items) => {
      db.transactWrite = transactWrite;
      expect(await w.read(human(OUTSIDER), "saas_owners.remove", { user_id: OWNER })).toMatchObject({ ok: true });
      return db.transactWrite(items);
    };
    expect(await w.update(ME, true)).toEqual(refusal(404, "not_found"));
    expect(w.rows()).toEqual([]);
  });

  it("退会の件は、その人の行を消し、切ったことを記録に残す", async () => {
    const w = await setup();
    await w.update(ME, true);
    const released = await releaseSaasOwnerOf(w.db, OWNER);
    if (released === "last_saas_owner") throw new Error(released);
    expect(released.changes).toEqual([{ kind: "owner", user_id: OWNER, action: "remove" }, mode(OWNER, PRJ, true)]);
    await w.db.transactWrite([...released.writes]);
    expect(w.rows()).toEqual([]);
  });

  it("退会の件を組んだ後に開発者モードを入れると、退会は確定せず、行だけが残ることは無い", async () => {
    const w = await setup();
    const released = await releaseSaasOwnerOf(w.db, OWNER);
    if (released === "last_saas_owner") throw new Error(released);
    await w.update(ME, true);
    await expect(w.db.transactWrite([...released.writes])).rejects.toThrow("Transaction cancelled");
    expect(await w.read(ME, LIST, {})).toMatchObject({ ok: true });
  });
});

describe("操作の記録の一覧", () => {
  it("プロジェクトの名前は、そのプロジェクトが見える人にだけ返し、見えない SaaS オーナーには null を返す", async () => {
    const w = await setup();
    await w.update(ME, true);
    const seen = async (userId: Id<"usr">) => (await w.read(human(userId), "saas_audit_records.list", {})).items[0]?.["changes"];
    expect(await seen(OWNER)).toEqual([{ kind: "developer_mode", user_id: OWNER, display_name: "acme-dev", project: { project_id: PRJ, name: expect.any(String) }, before: false, after: true }]);
    expect(await seen(OUTSIDER)).toEqual([{ kind: "developer_mode", user_id: OWNER, display_name: "acme-dev", project: null, before: false, after: true }]);
  });

  it("操作の表は、切り替えを人だけの操作にする", () => {
    expect(OPERATIONS.find((op) => op.name === UPDATE)).toMatchObject({ humanOnly: "always", missionClosed: { when: "always" } });
  });
});

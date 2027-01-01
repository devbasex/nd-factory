import { type SettingPlanOutcome, settingPlanRequest } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { SettingChangeRow } from "@nd-factory/contracts/rows/local/setting-changes";
import { requestedSettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it, vi } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import type { LocalDeps } from "../../src/modules/local/index.ts";
import { settingRequestsCreate } from "../../src/modules/local/setting-changes.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { createOperate } from "../../src/modules/operate.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { human, id, INC, MEMBER, mission, MCH, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, SES, T0, TEAM, uuid, world } from "./world.ts";

// 確認なしの変更と、前の値への戻し（#3977。issues/3877/design.md の「確認なしで変えられる設定の一覧」「データ構造」）。
// PRJ が自分のプロジェクト。OTHER_PRJ は本人に見えないプロジェクト、SEEN_PRJ は本人に見えるほかのプロジェクト

const SEEN_PRJ = id("prj", 7);
const SES2 = `ses_${uuid(0x77)}`;
const NO_CHANGE = `scg_${uuid(1)}`;
const RENAME = { kind: "project_rename", project_id: PRJ, name: "acme-shop" };
const documents = (doc_paths: readonly string[], doc_branch: string | null = null) => ({ kind: "repository_documents", project_id: PRJ, github_repo: "acme/docs", doc_branch, doc_paths });
const NARROW = documents(["docs/guide", "docs/design"]);
const WIDEN = documents(["docs", "infra"]);

type Role = "organizer" | "butler" | "other";
type Request = { readonly mode: "change" | "revert" | "plan" | "read"; readonly role?: Role; readonly changes?: readonly object[]; readonly request_id?: string; readonly change_id?: string; readonly session_id?: string };

function setup({ on = true, mission = false, member = false } = {}) {
  const installation = async () => ({ account: "acme", state: "active", repositories: [] });
  const w = world({ github: { clientId: "acme-client", slug: "acme-nd-factory", installation } as unknown as NonNullable<Parameters<typeof world>[0]>["github"] });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "session_settings", on, updated_at: new Date(T0).toISOString() } as never));
  w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1], linked_at: new Date(T0).toISOString() }));
  w.machine(MCH, OWNER, { containers: "ready", enabled_team_ids: [TEAM] });
  w.project(OTHER_PRJ, OTHER_TEAM, { name: "acme-hidden" });
  w.project(SEEN_PRJ, TEAM, { name: "acme-batch" });
  w.session(mission ? { consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } } : {});
  w.session({ session_id: SES2 as Id<"ses"> });
  if (member) w.seat(TEAM, OWNER, "member");

  const db = grantedDb(w.db);
  const deps = { operate: createOperate({ scope: w.deps.scope, handlers: () => w.deps.handlers }), flags: featureFlagsOf(db, w.clock, w.log), checkSecretEntry: async () => null } as unknown as LocalDeps;
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  let requests = 0x3977_0000;
  const ask = ({ role = "organizer", changes = [], session_id = SES, request_id = uuid((requests += 1)), ...rest }: Request) =>
    settingRequestsCreate(deps, db, w.clock, { machine_id: MCH, user_id: OWNER }, settingPlanRequest.parse({ session_id, role, changes, request_id, ...rest }), audit, { detailed: false, project: true });
  const change = async (...changes: object[]): Promise<Extract<SettingPlanOutcome, { result: "changed" }>> => {
    const result = await ask({ mode: "change", changes });
    if (result.result !== "changed") throw new Error(JSON.stringify(result));
    return result;
  };
  const project = (projectId = PRJ) => w.table.rows("projects").find(({ sk, project_id }) => sk === "PROJECT" && project_id === projectId)!;
  const place = () => {
    const { doc_branch = null, doc_paths = ["docs"] } = w.table.rows("projects").find(({ github_repo }) => github_repo === "acme/docs")!;
    return { doc_branch, doc_paths };
  };
  const records = () => w.table.rows("local").filter(({ sk }) => String(sk).startsWith("SETTING_CHANGE#")) as unknown as SettingChangeRow[];
  const plans = () => w.table.rows("local").filter(({ sk }) => String(sk).startsWith("SETTING_PLAN#"));
  const everything = () => JSON.stringify((["teams", "projects", "local", "audit", "users"] as const).map((table) => w.table.rows(table)));
  return { ...w, ask, change, projectRow: project, place, records, plans, everything };
}
const refused = (reason: string, index: number | null = null) => ({ result: "refused", reason, index });

describe("確認なしの変更", () => {
  it("名前と、狭める文書の場所はすぐ変わり、前の値・新しい値・変えたセッションが 90 日残る。操作の記録は値を持たず、プロジェクトの区切りに入る", async () => {
    const w = setup();
    const { changed, plan_id } = await w.change(RENAME, NARROW);
    expect([w.projectRow()["name"], w.place(), w.plans(), plan_id]).toEqual(["acme-shop", { doc_branch: null, doc_paths: ["docs/guide", "docs/design"] }, [], undefined]);
    const settings = [
      { kind: "project_rename", target_id: PRJ, before: { name: "acme-web" }, after: { name: "acme-shop" } },
      { kind: "repository_documents", target_id: id("repo", 3), github_repo: "acme/docs", before: { doc_branch: null, doc_paths: ["docs"] }, after: { doc_branch: null, doc_paths: ["docs/guide", "docs/design"] } },
    ];
    expect(changed.map(({ setting }) => setting)).toEqual(settings);
    const common = { user_id: OWNER, machine_id: MCH, session_id: SES, changed_by: "organizer", project_id: PRJ, changed_at: new Date(w.now.ms).toISOString(), expire_at: Math.floor(w.now.ms / 1000) + 90 * 86_400 };
    expect(w.records()).toMatchObject(changed.map(({ change_id, setting }) => ({ ...common, change_id, setting })));
    const audits = w.table.rows("audit").filter(({ pk }) => pk === `PROJECT#${PRJ}`);
    expect(audits.map(({ operation, target_ids, actor }) => ({ operation, target_ids, actor }))).toEqual(
      ["projects.update", "repositories.update"].map((operation, index) => ({ operation, target_ids: [PRJ, changed[index]!.change_id, SES], actor: { kind: "machine", user_id: OWNER, machine_id: MCH } })),
    );
    expect(JSON.stringify(w.table.rows("audit"))).not.toMatch(/acme-shop|docs\/guide/);
  });

  it.each([
    ["広げる", ["docs", "infra"], null],
    ["名前の頭だけが同じ場所へ移す", ["docs-internal"], null],
    ["根へ広げる", ["."], null],
    ["ブランチを替える", ["docs"], "main"],
  ])("文書の場所を%sと案になり、本人が確定するまで変わらない", async (_label, paths, branch) => {
    const w = setup();
    const change = documents(paths, branch);
    const result = await w.ask({ mode: "change", changes: [change] });
    expect(result).toMatchObject({ result: "planned" });
    expect([w.place(), w.records()]).toEqual([{ doc_branch: null, doc_paths: ["docs"] }, []]);
    expect(await w.call(human(OWNER), "setting_plans.apply", { plan_id: (result as { plan_id: string }).plan_id, index: 0, change })).toMatchObject({ ok: true });
    expect(w.place()).toEqual({ doc_branch: branch, doc_paths: paths });
  });

  it("要求で受けるどの種類も、一覧の 2 つのほかは、確認なしでは変わらない", async () => {
    const target = { target: { holder: "project", project_id: PRJ }, name: "ACME_API_KEY" };
    const SAMPLES: Readonly<Record<string, object>> = {
      project_create: { name: "x", primary_repository: "acme/new" },
      repository_add: { github_repo: "acme/new" },
      session_create: { repository: "acme/web", name: "直し", first_message: "直してください。" },
      project_transfer: { project_id: PRJ, to_team_id: OTHER_TEAM },
      project_transfer_accept: { transfer_id: `trf_${uuid(1)}`, team_id: TEAM },
      project_archive: { project_id: PRJ },
      invitation_create: { team_id: TEAM, email: "ops@example.com", role: "member" },
      shared_document_place: { project_id: PRJ, github_repo: "acme/shared" },
      work_repository_create: { team_id: TEAM, github_repo: "acme/home" },
      work_repository_update: { project_id: PRJ, github_repo: "acme/home" },
      work_repository_delete: { project_id: PRJ },
      account_delete: {},
      team_delete: { team_id: TEAM },
      machine_delete: { machine_id: MCH, removal_kind: "no_longer_used" },
      session_delete: { machine_id: MCH, session_id: SES },
      secret_share: { project_id: PRJ, name: "ACME_API_KEY", to_project_id: SEEN_PRJ },
      secret_update: { ...target, delivery: "always" },
      secret_delete: target,
      repository_remove: { project_id: PRJ, github_repo: "acme/docs" },
      seat_update: { team_id: TEAM, user_id: OWNER, role: "member" },
      seat_delete: { team_id: TEAM, user_id: OWNER },
      cloud_federation: { project_id: PRJ, aws: null },
      secret_entry: { place: { holder: "project", project_id: PRJ }, name: "ACME_NEW_KEY", secret_kind: "env", delivery: "ask", description: "作業に使う" },
      secret_move: { secret_id: `sec_${uuid(1)}` },
    };
    const kinds = requestedSettingChange.options.map((option) => option.shape.kind.value).filter((kind) => kind !== "project_rename" && kind !== "repository_documents");
    expect(Object.keys(SAMPLES).sort()).toEqual([...kinds].sort());
    for (const kind of kinds) {
      const w = setup();
      const settings = () => JSON.stringify([w.table.rows("teams"), w.table.rows("projects"), w.table.rows("users")]);
      const before = settings();
      expect(["planned", "refused"], kind).toContain((await w.ask({ mode: "change", changes: [{ kind, ...SAMPLES[kind] }] })).result);
      expect([settings(), w.records()], kind).toEqual([before, []]);
    }
  });

  it("ほかのプロジェクトは、見えても見えなくても無くても、案にもせず同じ理由で断る", async () => {
    const w = setup();
    const before = w.everything();
    for (const project_id of [SEEN_PRJ, OTHER_PRJ, id("prj", 0x99)]) expect(await w.ask({ mode: "change", changes: [{ ...RENAME, project_id }] })).toEqual(refused("not_found", 0));
    expect(w.everything()).toBe(before);
  });

  it("本人がチームの持ち主でなければ断る。1 件でも断られたら、ほかの変更も書かない", async () => {
    const member = setup({ member: true });
    const before = member.everything();
    expect(await member.ask({ mode: "change", changes: [RENAME] })).toEqual(refused("role_insufficient", 0));
    expect(member.everything()).toBe(before);
    const w = setup();
    const untouched = w.everything();
    expect(await w.ask({ mode: "change", changes: [RENAME, { ...NARROW, github_repo: "acme/none" }] })).toEqual(refused("not_found", 1));
    expect(await w.ask({ mode: "change", changes: [RENAME, { ...RENAME, name: "acme-other" }] })).toEqual(refused("item_invalid", 1));
    expect(await w.ask({ mode: "change", changes: [{ ...RENAME, name: `ghp_${"a1B2".repeat(9)}` }] })).toEqual(refused("value_looks_secret", 0));
    expect(w.everything()).toBe(untouched);
  });

  it("バトラーが頼むとすべて案になり、本人が確定すると変わる。ワーカーとレフェリーの変更と戻しは断る", async () => {
    const w = setup();
    const result = await w.ask({ mode: "change", role: "butler", changes: [RENAME, NARROW] });
    expect([result, w.projectRow()["name"], w.place().doc_paths, w.records()]).toEqual([{ result: "planned", plan_id: expect.any(String) }, "acme-web", ["docs"], []]);
    const { plan_id } = result as { plan_id: string };
    // 本人が読んだ名前と違う名前では、確定しない
    expect(await w.call(human(OWNER), "setting_plans.apply", { plan_id, index: 0, change: { ...RENAME, name: "acme-other" } })).toMatchObject({ ok: false });
    expect(await w.call(human(OWNER), "setting_plans.apply", { plan_id, index: 0, change: RENAME })).toMatchObject({ ok: true });
    expect(w.projectRow()["name"]).toBe("acme-shop");
    const before = w.everything();
    expect(await w.ask({ mode: "change", role: "other", changes: [RENAME] })).toEqual(refused("role_read_only"));
    expect(await w.ask({ mode: "revert", role: "other", change_id: NO_CHANGE })).toEqual(refused("role_read_only"));
    expect(await w.ask({ mode: "revert", role: "butler", change_id: NO_CHANGE })).toEqual(refused("revert_organizer_only"));
    expect(w.everything()).toBe(before);
  });

  it("すぐ変わるものと案になるものが混ざれば、両方の結果を返す。名前が先に変わっても、残りの案を確定できる", async () => {
    const w = setup();
    w.seat(OTHER_TEAM, OWNER, "owner");
    const transfer = { kind: "project_transfer", project_id: PRJ, to_team_id: OTHER_TEAM };
    const { changed, plan_id } = await w.change(RENAME, WIDEN, transfer);
    expect([changed.length, w.projectRow()["name"], w.place().doc_paths]).toEqual([1, "acme-shop", ["docs"]]);
    expect(w.plans()).toMatchObject([{ plan_id, role: "organizer", changes: [{ change: WIDEN }, { change: transfer, before: { name: "acme-shop" }, names: { project: "acme-shop" } }] }]);
    expect(await w.call(human(OWNER), "setting_plans.apply", { plan_id, index: 1, change: transfer })).toMatchObject({ ok: true });
  });
});

describe("前の値への戻し", () => {
  it("前の値に戻り、どの変更を戻したかと期限の付いた記録と、操作の記録が足される。元の記録は書き換えない", async () => {
    const w = setup();
    const { changed } = await w.change(RENAME, NARROW);
    const made = w.records();
    w.now.ms += 86_400_000;
    for (const { change_id, setting } of changed) {
      const audits = w.table.rows("audit").length;
      const result = await w.ask({ mode: "revert", change_id });
      expect(result).toMatchObject({ result: "changed", changed: [{ setting: { ...setting, before: setting.after, after: setting.before } }] });
      expect(w.records().find(({ reverts }) => reverts === change_id)).toMatchObject({ session_id: SES, changed_by: "organizer", expire_at: Math.floor(w.now.ms / 1000) + 90 * 86_400 });
      expect(w.table.rows("audit")).toHaveLength(audits + 1);
    }
    expect([w.projectRow()["name"], w.place()]).toEqual(["acme-web", { doc_branch: null, doc_paths: ["docs"] }]);
    expect(w.records()).toEqual(expect.arrayContaining(made));
  });

  it("後の変更で今の値が違えば、今の値を返して断り、何も書かない", async () => {
    const w = setup();
    const { changed } = await w.change(RENAME, NARROW);
    await w.change({ ...RENAME, name: "acme-later" }, documents(["docs/guide"]));
    const before = w.everything();
    expect(await w.ask({ mode: "revert", change_id: changed[0]!.change_id })).toEqual({ ...refused("state_mismatch"), current: { name: "acme-later" } });
    expect(await w.ask({ mode: "revert", change_id: changed[1]!.change_id })).toEqual({ ...refused("state_mismatch"), current: { doc_branch: null, doc_paths: ["docs/guide"] } });
    expect(w.everything()).toBe(before);
  });

  it("無い変更・ほかのセッションの変更・期限を過ぎた変更は、同じ理由で断る", async () => {
    const w = setup();
    const change_id = (await w.change(RENAME)).changed[0]!.change_id;
    expect(await w.ask({ mode: "revert", change_id: NO_CHANGE })).toEqual(refused("not_found"));
    expect(await w.ask({ mode: "revert", change_id, session_id: SES2 })).toEqual(refused("not_found"));
    w.now.ms += 91 * 86_400_000;
    expect(await w.ask({ mode: "revert", change_id })).toEqual(refused("not_found"));
    expect(w.projectRow()["name"]).toBe("acme-shop");
  });
});

describe("同じ request_id", () => {
  it.each([
    ["すぐ変わる変更", [RENAME, NARROW]],
    ["案になる変更", [WIDEN]],
    ["混ざった変更", [WIDEN, RENAME]],
  ])("%sが 2 回届いても 1 回分だけを書き、1 回目と同じ結果を返す。後で役を見分けられなくても同じ", async (_label, changes) => {
    const w = setup();
    const request_id = uuid(0xabc);
    const first = await w.ask({ mode: "change", changes, request_id });
    const before = w.everything();
    expect(await w.ask({ mode: "change", changes, request_id })).toEqual(first);
    expect(await w.ask({ mode: "change", changes, request_id, role: "other" })).toEqual(first);
    expect(w.everything()).toBe(before);
  });

  it("戻しが 2 回届いても 1 回分だけを書く。ほかのセッションの同じ request_id は、別の要求にする", async () => {
    const w = setup();
    const change_id = (await w.change(RENAME)).changed[0]!.change_id;
    const request_id = uuid(0xdef);
    const first = await w.ask({ mode: "revert", change_id, request_id });
    const before = w.everything();
    expect(await w.ask({ mode: "revert", change_id, request_id })).toEqual(first);
    expect(w.everything()).toBe(before);
    expect(await w.ask({ mode: "change", changes: [RENAME], request_id, session_id: SES2 })).toMatchObject({ result: "changed" });
  });

  it("同時に届いても 1 回分だけを書き、どちらにも同じ結果を返す", async () => {
    const w = setup();
    const ask = () => w.ask({ mode: "change", changes: [RENAME], request_id: uuid(0xabc) });
    const [first, second] = await Promise.all([ask(), ask()]);
    expect(first).toMatchObject({ result: "changed" });
    expect(second).toEqual(first);
    expect(w.records()).toHaveLength(1);
  });
});

describe("そろって書く", () => {
  it.each(["change", "revert"] as const)("%s は、設定・変更の記録・操作の記録を 1 回のトランザクションで書き、書けなければ 3 つとも前のまま", async (mode) => {
    const w = setup();
    const change_id = (await w.change(RENAME)).changed[0]!.change_id;
    const request = mode === "change" ? { mode, changes: [NARROW] } : { mode, change_id };
    const before = w.everything();
    w.table.failNext("invalid");
    await expect(w.ask(request)).rejects.toThrow();
    expect(w.everything()).toBe(before);
    const sent = w.table.transactions.length;
    expect(await w.ask(request)).toMatchObject({ result: "changed" });
    expect(w.table.transactions.slice(sent).map((items) => items.filter(({ op }) => op !== "check").map(({ table, key }) => `${table}:${String(key.sk).split("#")[0]}`).sort())).toEqual([[expect.stringMatching(/^audit:/), "local:SETTING_CHANGE", mode === "change" ? "projects:REPO" : "projects:PROJECT"]]);
  });
});

describe("使えないセッション", () => {
  it.each([
    ["トグルが Off の開発のセッション", { on: false }, "not_mission"],
    ["ミッションのセッション", { mission: true }, "change_not_in_mission"],
  ])("%sでは、変更も戻しも断り、何も書かない", async (_label, options, reason) => {
    const w = setup(options);
    const before = w.everything();
    expect(await w.ask({ mode: "change", changes: [RENAME] })).toEqual(refused(reason));
    expect(await w.ask({ mode: "revert", change_id: NO_CHANGE })).toEqual(refused(reason));
    expect(w.everything()).toBe(before);
  });

  it("mode が plan なら、すぐ変えられる変更も案にし、read なら今の設定を返す", async () => {
    const w = setup();
    expect(await w.ask({ mode: "plan", changes: [RENAME] })).toMatchObject({ result: "planned" });
    expect([w.projectRow()["name"], w.records()]).toEqual(["acme-web", []]);
    expect(await w.ask({ mode: "read" })).toMatchObject({ result: "project_settings", settings: { project: { name: "acme-web" } } });
  });
});

describe("本人の操作", () => {
  const ME = human(OWNER);
  const list = async (w: ReturnType<typeof setup>, session_id: string = SES, who = ME) => await w.read(who, "setting_changes.list", { machine_id: MCH, session_id });
  const revert = async (w: ReturnType<typeof setup>, change_id: string, who = ME) => await w.call(who, "setting_changes.revert", { change_id });
  const idsOf = (listed: Awaited<ReturnType<typeof list>>) => (listed.items ?? []).map((item) => (item as { change_id: string }).change_id);

  it("そのセッションの記録だけが、今の値を添えて新しい順に返る。期限を過ぎたものは返らない", async () => {
    const w = setup();
    const first = (await w.change(RENAME)).changed[0]!;
    w.now.ms += 1_000;
    await w.ask({ mode: "change", changes: [NARROW], session_id: SES2 });
    w.now.ms += 1_000;
    const second = (await w.change({ ...RENAME, name: "acme-later" })).changed[0]!;
    const listed = await list(w);
    expect(idsOf(listed)).toEqual([second.change_id, first.change_id]);
    expect(listed.items).toMatchObject([
      { session_id: SES, project_id: PRJ, changed_by: "organizer", setting: second.setting, current: { name: "acme-later" } },
      { setting: first.setting, current: { name: "acme-later" } },
    ]);
    expect((await list(w, SES2)).items).toMatchObject([{ session_id: SES2, current: { doc_branch: null, doc_paths: ["docs/guide", "docs/design"] } }]);
    w.now.ms += 91 * 86_400_000;
    expect(idsOf(await list(w))).toEqual([]);
  });

  it("戻すと前の値になり、本人が戻した記録と、プロジェクトの区切りの操作の記録が残る。操作の記録に値は無い", async () => {
    const w = setup();
    const { changed } = await w.change(RENAME, NARROW);
    for (const { change_id, setting } of changed) {
      const result = await revert(w, change_id);
      const made = w.records().find(({ reverts }) => reverts === change_id)!;
      expect(result).toMatchObject({ ok: true, item: { change_id: made.change_id, reverts: change_id, project_id: PRJ, session_id: SES } });
      expect(made).toMatchObject({ changed_by: "person", session_id: SES, machine_id: MCH, setting: { before: setting.after, after: setting.before } });
      expect(w.table.rows("audit").filter(({ pk, operation }) => pk === `PROJECT#${PRJ}` && operation === "setting_changes.revert")).toContainEqual(expect.objectContaining({ target_ids: expect.arrayContaining([change_id, PRJ]) }));
    }
    expect([w.projectRow()["name"], w.place()]).toEqual(["acme-web", { doc_branch: null, doc_paths: ["docs"] }]);
    expect(JSON.stringify(w.table.rows("audit"))).not.toMatch(/acme-shop|acme-web|docs\/guide/);
  });

  it("ほかの人の変更の記録は読めず、戻せない。持ち主でなくなった本人の戻しは断り、席を失えば記録も見えない", async () => {
    const w = setup();
    const { change_id } = (await w.change(RENAME)).changed[0]!;
    // 同じチームの持ち主でも、ほかの人の記録には届かない
    w.seat(TEAM, MEMBER, "owner");
    expect(idsOf(await list(w, SES, human(MEMBER)))).toEqual([]);
    expect(await revert(w, change_id, human(MEMBER))).toMatchObject({ ok: false, status: 404, reason: "not_found" });
    w.seat(TEAM, OWNER, "member");
    expect(await revert(w, change_id)).toMatchObject({ ok: false, status: 403, reason: "role_insufficient" });
    expect(idsOf(await list(w))).toEqual([change_id]);
    w.unseat(TEAM, OWNER);
    expect(idsOf(await list(w))).toEqual([]);
    expect(await revert(w, change_id)).toMatchObject({ ok: false, status: 404, reason: "not_found" });
    expect([w.projectRow()["name"], w.records().length]).toEqual(["acme-shop", 1]);
  });

  it("ミッションのセッションの証明では、読めず、戻せない", async () => {
    const w = setup();
    const { change_id } = (await w.change(RENAME)).changed[0]!;
    expect(await list(w, SES, mission(OWNER))).toMatchObject({ ok: false, status: 404, reason: "not_found" });
    expect(await revert(w, change_id, mission(OWNER))).toMatchObject({ status: 403, reason: "human_only" });
    expect([w.projectRow()["name"], w.records().length]).toEqual(["acme-shop", 1]);
  });

  it("同じ戻しが 2 回届いても 1 回分だけを書き、同じ結果を返す。続けて届いても、同時に届いても同じ", async () => {
    const w = setup();
    const [rename, narrow] = (await w.change(RENAME, NARROW)).changed;
    const first = await revert(w, rename!.change_id);
    expect(first).toMatchObject({ ok: true });
    expect(await revert(w, rename!.change_id)).toEqual(first);
    const [one, other] = await Promise.all([revert(w, narrow!.change_id), revert(w, narrow!.change_id)]);
    expect(one).toMatchObject({ ok: true });
    expect(other).toEqual(one);
    expect(w.records().filter(({ reverts }) => reverts !== undefined)).toHaveLength(2);
    expect(w.projectRow()["name"]).toBe("acme-web");
  });

  it("後の変更で今の値が違えば断り、設定も記録も変えない。一覧で今の値が分かる", async () => {
    const w = setup();
    const { change_id } = (await w.change(RENAME)).changed[0]!;
    expect(await w.call(ME, "projects.update", { project_id: PRJ, name: "acme-later", version: w.projectRow()["version"] }, false)).toMatchObject({ ok: true });
    const before = JSON.stringify([w.table.rows("projects"), w.records()]);
    expect(await revert(w, change_id)).toMatchObject({ ok: false, status: 409, reason: "state_mismatch" });
    expect(JSON.stringify([w.table.rows("projects"), w.records()])).toBe(before);
    expect((await list(w)).items).toMatchObject([{ change_id, current: { name: "acme-later" } }]);
  });

  it("設定・変更の記録・操作の記録を 1 回のトランザクションで書き、書けなければ 3 つとも前のまま", async () => {
    const w = setup();
    const { change_id } = (await w.change(RENAME)).changed[0]!;
    const sent = w.table.transactions.length;
    // 書けなかったことの記録（rejected）は残る。戻したことの記録だけを数える
    const revertedAudits = () => w.table.rows("audit").filter(({ operation, result }) => operation === "setting_changes.revert" && (result as { outcome: string }).outcome === "ok");
    const state = () => JSON.stringify([w.table.rows("projects"), w.records(), revertedAudits()]);
    const before = state();
    const { transactWrite } = w.db;
    const spy = vi.spyOn(w.db, "transactWrite").mockImplementation(async (items) => {
      if (items.some(({ key }) => String(key.sk).startsWith("SETTING_CHANGE#"))) throw new Error("書けない");
      return await transactWrite.call(w.db, items);
    });
    await revert(w, change_id).catch(() => null);
    expect(spy).toHaveBeenCalled();
    expect(state()).toBe(before);
    spy.mockRestore();
    expect(await revert(w, change_id)).toMatchObject({ ok: true });
    expect(revertedAudits()).not.toEqual([]);
    const written = w.table.transactions.slice(sent).map((items) => items.filter(({ op }) => op !== "check").map(({ table, key }) => `${table}:${String(key.sk).split("#")[0]}`));
    const together = written.find((rows) => rows.includes("local:SETTING_CHANGE"))!;
    expect(together).toEqual(expect.arrayContaining(["projects:PROJECT", expect.stringMatching(/^audit:/)]));
  });

  it("トグルが Off の間は、読むのも戻すのも断り、設定も記録も変わらない", async () => {
    const w = setup();
    const { change_id } = (await w.change(RENAME)).changed[0]!;
    const off = setup({ on: false });
    for (const row of w.records()) off.table.seed("local", row as never);
    off.table.seed("projects", w.projectRow() as never);
    const before = JSON.stringify([off.table.rows("projects"), off.records()]);
    expect(off.records()).toHaveLength(1);
    expect(await list(off)).toMatchObject({ ok: false, reason: "feature_disabled" });
    expect(await revert(off, change_id)).toMatchObject({ ok: false, reason: "feature_disabled" });
    expect(JSON.stringify([off.table.rows("projects"), off.records()])).toBe(before);
  });
});

import type { SessionSettingChange, SettingPlanRow } from "@nd-factory/contracts/rows/local";
import { localInputCodec, type LocalInputRow, localSessionCodec, type LocalSessionRow, settingPlanCodec, settingPlanKey } from "@nd-factory/contracts/rows/local";
import { githubInstallationCodec, projectCodec } from "@nd-factory/contracts/rows/projects";
import { writeRow } from "@nd-factory/contracts/row-codec";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { createOperate } from "../../src/modules/operate.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";
import { createTeamHandlers } from "../../src/modules/teams/index.ts";
import { usersUpdateHandler } from "../../src/modules/users/profile.ts";
import { machineConcurrencyUpdateHandler } from "../../src/modules/local/machine-concurrency.ts";
import { machineTeamsUpdateHandler } from "../../src/modules/local/machine-teams.ts";
import { bodyOf, heartbeatBody, newEnv, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER, MEMBER_MCH, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// 会話から設定を変える「設定の案」と確定（#1598。docs/nd-factory/detail/api.md の「設定の案」）

const NOT_FOUND = refusal(404, "not_found");
const ME = human(OWNER);
const at = (ms: number) => new Date(ms).toISOString();
const LIGHT: SessionSettingChange = { kind: "account", color_theme: "dark-modern", conversation_language: "en" };
// 作り物の秘密の形の値。応答・行・記録・ログのどこにも出ないことを見る
const SECRET = "ghp_" + "Z".repeat(36);

const app = {
  installation: async () => ({ account: "acme", suspended: false, repositories: [{ repository_id: 1, name: "acme/new-site", private: true }] }),
} as unknown as GithubApp;

const setup = (over: { mission?: boolean; state?: "running" | "stopped"; linked?: boolean } = {}) => {
  const logs: string[] = [];
  const w = world({ github: app, logSink: (line) => logs.push(line) });
  w.session({ state: over.state ?? "running", consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, ...(over.mission === false ? {} : { mission: true as const }) } });
  if (over.linked !== false) w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: OWNER, installation_id: 1001, repository_ids: [1], linked_at: at(T0) }));
  const talk = (state: LocalSessionRow["state"] = { kind: "working", at: at(T0) }) =>
    w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: at(T0), files: {}, next_seq: 1, expire_at: T0 / 1000 + 86_400, ...(state === undefined ? {} : { state }) } as LocalSessionRow));
  let n = 0;
  // 会話へ渡した入力。省けば、本人がフロントから送った会話の文
  const said = (input: Partial<LocalInputRow> = {}) => {
    n += 1;
    w.table.seed("local", writeRow(localInputCodec, { schema_version: 2, version: 1, incarnation: INC, machine_id: MCH, input_id: `inp_${uuid(0x700 + n)}`, container_id: SES, session_id: "organizer-1", question_id: null, answers: ["ダークにして"], state: "delivered", created_at: at(T0), updated_at: at(T0), expire_at: T0 / 1000 + 86_400, ...input } as LocalInputRow));
  };
  // マシンの API の関数に許した表だけに触れる、マシンの経路。GitHub App の値はこの関数に渡らない（packages/contracts/test/fixtures/machine-env.ts の userOnly）
  const machineHandlers = { ...createTeamHandlers({ clock: w.clock }), ...createProjectHandlers({ github: null, visibleProjects: async () => [], isPrivateRepository: async () => true, clock: w.clock, webOrigin: "https://app.example.com" }), "users.update": usersUpdateHandler({} as never), "machine_teams.update": machineTeamsUpdateHandler({}), "machine_concurrency.update": machineConcurrencyUpdateHandler };
  const operate = createOperate({ scope: createApiScope(w.machineDb), handlers: () => machineHandlers });
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (...changes: SessionSettingChange[]) => settingPlansCreate({ operate }, w.machineDb, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes }, audit);
  const planned = async (...changes: SessionSettingChange[]): Promise<string> => {
    const result = await plan(...changes);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const list = (principal = ME, machine_id: string = MCH) => w.read(principal, "setting_plans.list", { machine_id, session_id: SES });
  const apply = (plan_id: string, index: number, change: object, principal = ME) => w.call(principal, "setting_plans.apply", { plan_id, index, change });
  const revert = (plan_id: string, principal = ME) => w.call(principal, "setting_plans.revert", { plan_id });
  const user = () => w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }) as Record<string, unknown>;
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as Record<string, unknown>;
  const audits = () => w.table.rows("audit") as Record<string, unknown>[];
  return { ...w, logs, talk, said, plan, planned, list, apply, revert, user, machineRow, audits };
};

// 設定に関わる行の中身。確定するまで変わらないことを見る
const settingsOf = (w: ReturnType<typeof setup>) => JSON.stringify([w.table.rows("teams"), w.table.rows("projects"), w.user(), w.machineRow()]);

describe("設定の案を書いて確定する", () => {
  it("チームとプロジェクトの作成・名前・アカウント・PC の設定を、案を書いてから 1 件ずつ確定すると変わる。確定するまで何も変わらない", async () => {
    const w = setup();
    const before = settingsOf(w);
    const changes: SessionSettingChange[] = [
      { kind: "team_create", name: "acme-sales" },
      { kind: "team_rename", team_id: TEAM, name: "acme-dev" },
      { kind: "project_create", team_id: TEAM, name: "新しいサイト", primary_repository: "acme/new-site" },
      { kind: "project_rename", project_id: PRJ, name: "acme-shop" },
      { kind: "account", display_name: "acme-owner", time_zone: "Asia/Tokyo" },
      { kind: "machine_team", machine_id: MCH, team_id: TEAM, use: "off_keep" },
      { kind: "machine_concurrency", machine_id: MCH, container: 4, machine: 8 },
    ];
    const id = await w.planned(...changes);
    expect(settingsOf(w)).toBe(before);
    const [listed] = (await w.list()).items;
    expect(listed).toMatchObject({ plan_id: id, session_id: SES, direct: false });
    expect(listed!["changes"]).toEqual([
      { change: changes[0], before: {}, names: { team: null, project: null, machine: null }, state: "open" },
      { change: changes[1], before: { name: "acme" }, names: { team: "acme", project: null, machine: null }, state: "open" },
      { change: changes[2], before: {}, names: { team: "acme", project: null, machine: null }, state: "open" },
      { change: changes[3], before: { name: "acme-web" }, names: { team: null, project: "acme-web", machine: null }, state: "open" },
      { change: changes[4], before: { display_name: "acme-dev", time_zone: "UTC" }, names: { team: null, project: null, machine: null }, state: "open" },
      { change: changes[5], before: { use: "on" }, names: { team: "acme", project: null, machine: "acme-pc" }, state: "open" },
      { change: changes[6], before: { container: null, machine: null }, names: { team: null, project: null, machine: "acme-pc" }, state: "open" },
    ]);

    // 人が案の名前を直してから確定できる
    expect(await w.apply(id, 0, { kind: "team_create", name: "営業" })).toMatchObject({ ok: true, item: { plan_id: id, index: 0, team_id: expect.stringMatching(/^team_/) } });
    for (const index of [1, 2, 3, 4, 5, 6]) expect(await w.apply(id, index, changes[index]!), changes[index]!.kind).toMatchObject({ ok: true, item: { plan_id: id, index } });

    const teams = (await w.read(ME, "teams.list", {})).items.map((team) => team["name"]);
    expect(teams.sort()).toEqual(["acme-dev", "営業"]);
    expect((await w.read(ME, "projects.list", {})).items.map((project) => project["name"]).sort()).toEqual(["acme-shop", "新しいサイト"]);
    expect(w.user()).toMatchObject({ display_name: "acme-owner", time_zone: "Asia/Tokyo" });
    expect(w.machineRow()).toMatchObject({ container_concurrency: 4, machine_concurrency: 8 });
    expect(w.machineRow()["enabled_team_ids"]).not.toContain(TEAM);
    expect(((await w.list()).items[0]!["changes"] as { state: string }[]).map((change) => change.state)).toEqual(Array(7).fill("applied"));
    // どの案を確定し、どの対象を作ったか変えたかが、操作の記録に残る
    const applied = w.audits().filter((row) => row["operation"] === "setting_plans.apply" && row["item_index"] === 0);
    expect(applied.map((row) => row["target_ids"])).toEqual(expect.arrayContaining([expect.arrayContaining([id, PRJ]), expect.arrayContaining([id, MCH])]));
  });

  it("確定した変更・無い番号・案と違う種類や対象・案の後に変わった値は、確定しない", async () => {
    const w = setup();
    const change: SessionSettingChange = { kind: "project_rename", project_id: PRJ, name: "acme-shop" };
    const id = await w.planned(change, { kind: "machine_concurrency", machine_id: MCH, container: 4, machine: null });
    const mismatch = refusal(409, "state_mismatch");
    expect(await w.apply(id, 2, change)).toEqual(mismatch);
    expect(await w.apply(id, 0, { kind: "team_create", name: "acme" })).toEqual(mismatch);
    expect(await w.apply(id, 0, { ...change, project_id: OTHER_PRJ })).toEqual(mismatch);
    // 案の後に、フロントの設定で名前を変えた
    const row = (await w.read(ME, "projects.get", { project_id: PRJ })).item;
    expect(await w.call(ME, "projects.update", { project_id: PRJ, name: "ほかの名前", version: row["version"] }, false)).toMatchObject({ ok: true });
    expect(await w.apply(id, 0, change)).toEqual(mismatch);
    expect((await w.read(ME, "projects.get", { project_id: PRJ })).item["name"]).toBe("ほかの名前");

    expect(await w.apply(id, 1, { kind: "machine_concurrency", machine_id: MCH, container: 2, machine: null })).toMatchObject({ ok: true });
    expect(await w.apply(id, 1, { kind: "machine_concurrency", machine_id: MCH, container: 3, machine: null })).toEqual(mismatch);
    expect(w.machineRow()["container_concurrency"]).toBe(2);
  });

  it("新しい案は、同じセッションの何も確定していない前の案を置き換える。1 日を過ぎた案は出さず、確定もできない", async () => {
    const w = setup();
    const change: SessionSettingChange = { kind: "team_create", name: "acme-sales" };
    const first = await w.planned(change);
    const second = await w.planned(change);
    expect((await w.list()).items.map((plan) => plan["plan_id"])).toEqual([second]);
    expect(await w.apply(first, 0, change)).toEqual(NOT_FOUND);
    w.now.ms += 86_401_000;
    expect((await w.list()).items).toEqual([]);
    expect(await w.apply(second, 0, change)).toEqual(NOT_FOUND);
  });

  it("変更の無い要求には、本人が見られる今の設定だけを返す", async () => {
    const w = setup();
    const id = await w.planned({ kind: "team_create", name: "acme-sales" });
    const result = await w.plan();
    expect(result).toEqual({
      result: "settings",
      settings: {
        account: { display_name: "acme-dev", locale: "ja", conversation_language: "ja", time_zone: "UTC", color_theme: "standard" },
        teams: [{ team_id: TEAM, name: "acme", my_role: "owner" }],
        projects: [{ project_id: PRJ, team_id: TEAM, name: "acme-web" }],
        machines: expect.arrayContaining([{ machine_id: MCH, name: "acme-pc", enabled_team_ids: [TEAM], container: null, machine: null }]),
        plans: [{ plan_id: id, direct: false, changes: [{ kind: "team_create", state: "open" }] }],
      },
    });
    expect(JSON.stringify(result)).not.toContain(OTHER_TEAM);
    expect(JSON.stringify(result)).not.toContain(MEMBER_MCH);
  });
});

describe("本人の権限を超えない（I46）", () => {
  it("ほかのチーム・プロジェクト・PC の案は、無いものと同じ not_found で受けず、何も残さない", async () => {
    const w = setup();
    const none = { team: `team_${uuid(0x90)}`, project: `prj_${uuid(0x91)}`, machine: `mch_${uuid(0x92)}` };
    const pairs: [SessionSettingChange, SessionSettingChange][] = [
      [{ kind: "team_rename", team_id: OTHER_TEAM, name: "x" }, { kind: "team_rename", team_id: none.team, name: "x" }],
      [{ kind: "project_create", team_id: OTHER_TEAM, name: "x", primary_repository: "acme/new-site" }, { kind: "project_create", team_id: none.team, name: "x", primary_repository: "acme/new-site" }],
      [{ kind: "project_rename", project_id: OTHER_PRJ, name: "x" }, { kind: "project_rename", project_id: none.project, name: "x" }],
      [{ kind: "machine_team", machine_id: MCH, team_id: OTHER_TEAM, use: "on" }, { kind: "machine_team", machine_id: MCH, team_id: none.team, use: "on" }],
      [{ kind: "machine_concurrency", machine_id: MEMBER_MCH, container: 1, machine: null }, { kind: "machine_concurrency", machine_id: none.machine, container: 1, machine: null }],
    ];
    for (const [others, missing] of pairs) {
      const refused = await w.plan({ kind: "team_create", name: "acme-sales" }, others);
      expect(refused, others.kind).toEqual({ result: "refused", reason: "not_found", index: 1 });
      expect(await w.plan({ kind: "team_create", name: "acme-sales" }, missing)).toEqual(refused);
    }
    expect((await w.list()).items).toEqual([]);
  });

  it("持ち主でないチームの変更は、フロントと同じ理由で断る。空の変更・知らない時刻帯も断る", async () => {
    const w = setup();
    w.seat(TEAM, OWNER, "member");
    expect(await w.plan({ kind: "team_rename", team_id: TEAM, name: "x" })).toEqual({ result: "refused", reason: "role_insufficient", index: 0 });
    expect(await w.plan({ kind: "project_create", team_id: TEAM, name: "x", primary_repository: "acme/new-site" })).toEqual({ result: "refused", reason: "role_insufficient", index: 0 });
    w.seat(TEAM, OWNER, "owner");
    expect(await w.plan({ kind: "account" })).toEqual({ result: "refused", reason: "item_invalid", index: 0 });
    expect(await w.plan({ kind: "account", time_zone: "Nowhere/City" })).toEqual({ result: "refused", reason: "item_invalid", index: 0 });
  });

  it("プロジェクトの作成の案は、DB で分かる理由なら受けず、登録できないリポジトリは確定で断って何も作らない", async () => {
    const w = setup();
    const create = (primary_repository: string, sub_repositories: string[] = []): SessionSettingChange => ({ kind: "project_create", team_id: TEAM, name: "x", primary_repository, sub_repositories });
    const refused = (reason: string) => ({ result: "refused", reason, index: 0 });
    expect(await w.plan(create("acme/new-site", ["acme/New-Site"]))).toEqual(refused("repository_already_added"));
    expect(await w.plan(create("acme/web"))).toEqual(refused("primary_repository_taken"));

    const before = JSON.stringify(w.table.rows("projects"));
    const id = await w.planned(create("acme/unknown"), create("acme/new-site", ["acme/unknown"]));
    expect(await w.apply(id, 0, create("acme/unknown"))).toEqual(refusal(409, "repository_not_allowed"));
    expect(await w.apply(id, 1, create("acme/new-site", ["acme/unknown"]))).toEqual(refusal(409, "repository_not_allowed"));
    expect(JSON.stringify(w.table.rows("projects"))).toBe(before);
  });

  it("本人がチームに GitHub App の導入を結んでいなければ、プロジェクトの作成の案を受けない", async () => {
    const w = setup({ linked: false });
    expect(await w.plan({ kind: "project_create", team_id: TEAM, name: "x", primary_repository: "acme/new-site" })).toEqual({ result: "refused", reason: "repository_not_allowed", index: 0 });
  });

  it("案の後に持ち主でなくなれば、確定も断る", async () => {
    const w = setup();
    const change: SessionSettingChange = { kind: "team_rename", team_id: TEAM, name: "x" };
    const id = await w.planned(change);
    w.seat(TEAM, OWNER, "member");
    expect(await w.apply(id, 0, change)).toEqual(refusal(403, "role_insufficient"));
    await w.unseat(TEAM, OWNER);
    expect(await w.apply(id, 0, change)).toEqual(NOT_FOUND);
  });

  it("ミッションのセッションでない・動いていないセッションからは、読み出しも案も受けない", async () => {
    for (const [over, reason] of [[{ mission: false }, "not_mission"], [{ state: "stopped" as const }, "not_found"]] as const) {
      const w = setup(over);
      expect(await w.plan()).toEqual({ result: "refused", reason, index: null });
      expect(await w.plan({ kind: "team_create", name: "x" })).toEqual({ result: "refused", reason, index: null });
    }
  });
});

describe("確定は、フロントの本人の操作だけで起きる（I47）", () => {
  it("ほかの人と委任からは、案を読めず、確定も「元に戻す」もできない", async () => {
    const w = setup();
    const change: SessionSettingChange = { kind: "team_create", name: "acme-sales" };
    const id = await w.planned(change);
    for (const principal of [human(MEMBER), delegation(OWNER)]) expect(await w.list(principal)).toEqual(NOT_FOUND);
    expect(await w.apply(id, 0, change, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await w.revert(id, human(MEMBER))).toEqual(NOT_FOUND);
    for (const call of [w.apply(id, 0, change, delegation(OWNER)), w.revert(id, delegation(OWNER))]) expect(await call).toMatchObject({ status: 403, reason: "human_only" });
    expect((await w.read(ME, "teams.list", {})).items).toHaveLength(1);
  });

  it("マシンの経路には、確定も「元に戻す」も無い。人に限ったままの操作の種類を書いた案は、形で断る", async () => {
    const e = await newEnv();
    let last = await send(e, { body: heartbeatBody({}, e.key) });
    const token = bodyOf(last)["token"] as string;
    const post = async (path: string, body: object) => {
      const response = await send(e, { path, body, token, nonce: serverNonceOf(last) });
      if (response.statusCode === 200) last = response;
      return response;
    };
    const body = (change: object) => ({ session_id: SES, changes: [change] });
    const refused = await post("/v1/machine/setting_plans/create", body({ kind: "team_create", name: "acme-sales" }));
    expect([refused.statusCode, bodyOf(refused)["result"]]).toEqual([200, { result: "refused", reason: "not_found", index: null }]);
    for (const path of ["/v1/machine/setting_plans/apply", "/v1/machine/setting_plans/revert", "/v1/setting_plans/apply"]) expect((await post(path, body({ kind: "team_create", name: "x" }))).statusCode, path).toBe(404);
    // プロジェクトのチームへの割り当て（P2）・席・招待・削除・PC の登録の解除・シークレットの値と、PC から転送の案（別の経路だけが書く）
    const kinds = [
      { kind: "project_transfer", project_id: PRJ, team_id: TEAM },
      { kind: "project_rename", project_id: PRJ, team_id: TEAM, name: "x" },
      { kind: "seat_update", team_id: TEAM, role: "owner" },
      { kind: "invitation", team_id: TEAM, email: "ops@example.com" },
      { kind: "team_delete", team_id: TEAM },
      { kind: "machine_delete", machine_id: MCH },
      { kind: "secret", name: "ACME_API_TOKEN", value: "example-secret-value" },
      { kind: "secret_transfer", machine_id: MCH, scan_id: `scn_${uuid(1)}`, entries: [] },
    ];
    for (const change of kinds) expect((await post("/v1/machine/setting_plans/create", body(change))).statusCode, change.kind).toBe(400);
  });

  it("プロジェクトのチームへの割り当ては、案の確定でも変わらない（P2）", async () => {
    const w = setup();
    const id = await w.planned({ kind: "project_rename", project_id: PRJ, name: "acme-shop" });
    expect(await w.apply(id, 0, { kind: "project_rename", project_id: PRJ, name: "acme-shop", team_id: OTHER_TEAM })).toMatchObject({ ok: false, reason: "item_invalid" });
    await w.apply(id, 0, { kind: "project_rename", project_id: PRJ, name: "acme-shop" });
    const row = projectCodec.latest.schema.parse(w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" }));
    expect(row).toMatchObject({ name: "acme-shop", current_team_id: TEAM });
    // 割り当てを移す操作は、今までどおり委任から呼べない
    expect(await w.call(delegation(OWNER), "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: row.version })).toMatchObject({ status: 403, reason: "human_only" });
  });
});

describe("確定なしの変更", () => {
  it("本人の文への返事の中では、表示の好みをその場で変え、「元に戻す」で前の値に戻る", async () => {
    const w = setup();
    w.talk();
    w.said();
    const result = await w.plan(LIGHT);
    expect(result).toMatchObject({ result: "applied" });
    const id = (result as { plan_id: string }).plan_id;
    expect(w.user()).toMatchObject({ color_theme: "dark-modern", conversation_language: "en", version: 2 });
    expect((await w.list()).items[0]).toMatchObject({ plan_id: id, direct: true, changes: [{ state: "applied", before: { color_theme: "standard", conversation_language: "ja" } }] });
    // 確定なしで変えたことが、操作の記録に残る
    expect(w.audits().map((row) => row["operation"])).toEqual(expect.arrayContaining(["machine.setting_plans.create", "users.update"]));
    // 確定の操作では動かない
    expect(await w.apply(id, 0, LIGHT)).toEqual(refusal(409, "state_mismatch"));

    expect(await w.revert(id)).toMatchObject({ ok: true });
    expect(w.user()).toMatchObject({ color_theme: "standard", conversation_language: "ja" });
    expect((await w.list()).items[0]).toMatchObject({ changes: [{ state: "reverted" }] });
    expect(await w.revert(id)).toEqual(refusal(409, "state_mismatch"));
  });

  it("変えた後にフロントで別の値にしていれば、「元に戻す」で上書きしない", async () => {
    const w = setup();
    w.talk();
    w.said();
    const { plan_id } = (await w.plan({ kind: "account", color_theme: "monokai" })) as { plan_id: string };
    await w.call(ME, "users.update", { display_name: "acme-dev", locale: "ja", time_zone: "UTC", color_theme: "quiet-light", version: 2 }, false);
    expect(await w.revert(plan_id)).toEqual(refusal(409, "state_mismatch"));
    expect(w.user()["color_theme"]).toBe("quiet-light");
  });

  it("読んだ指示しか無いとき（本人の文が無い・答え終えた後・仕組みの文や命令や問いの答えの後・10 分を過ぎた後）は変えず、確定を待つ案にする", async () => {
    const cases: [string, (w: ReturnType<typeof setup>) => void][] = [
      ["会話が無い", () => {}],
      ["文が無い", (w) => w.talk()],
      ["答え終えて待っている", (w) => (w.said(), w.talk({ kind: "waiting", at: at(T0 + 1_000) }))],
      ["会話が終わった", (w) => (w.said(), w.talk({ kind: "ended", at: at(T0 + 1_000) }))],
      ["仕組みが組んだ文", (w) => (w.talk(), w.said(), w.said({ origin: "secrets_given" }))],
      ["問いへの答え", (w) => (w.talk(), w.said(), w.said({ question_id: `${"a".repeat(32)}-1` }))],
      ["渡っていない文", (w) => (w.talk(), w.said({ state: "failed" }))],
      ["まだ渡していない文", (w) => (w.talk(), w.said({ state: "pending" }))],
      ["ほかの会話の文", (w) => (w.talk(), w.said({ session_id: "organizer-2" }))],
      ["10 分を過ぎた", (w) => (w.talk(), w.said(), (w.now.ms += 600_001))],
    ];
    for (const [name, arrange] of cases) {
      const w = setup();
      arrange(w);
      expect(await w.plan(LIGHT), name).toMatchObject({ result: "planned" });
      expect(w.user(), name).toMatchObject({ version: 1 });
      expect(w.user(), name).not.toHaveProperty("color_theme");
    }
  });

  it("本人の文の後でも、ほかの人に見える表示名と、ほかの設定と合わせた案は、確定を待つ", async () => {
    const w = setup();
    w.talk();
    w.said();
    for (const changes of [[{ kind: "account", display_name: "acme-owner" }], [LIGHT, { kind: "team_create", name: "acme-sales" }], [{ kind: "machine_concurrency", machine_id: MCH, container: 4, machine: null }]] as SessionSettingChange[][]) {
      expect(await w.plan(...changes)).toMatchObject({ result: "planned" });
    }
    expect(w.user()["version"]).toBe(1);
  });
});

describe("秘密の値（受け入れ条件 5）", () => {
  it("秘密の形の値を書いた案は受けず、応答・行・操作の記録・ログのどこにも出さない", async () => {
    const w = setup();
    const result = await w.plan({ kind: "team_create", name: SECRET });
    expect(result).toEqual({ result: "refused", reason: "secret_like", index: 0 });
    const id = await w.planned({ kind: "team_create", name: "acme-sales" });
    await w.apply(id, 0, { kind: "team_create", name: "acme-sales" });
    const everything = JSON.stringify([result, w.logs, ...(["local", "teams", "projects", "users", "audit"] as const).map((table) => w.table.rows(table))]);
    expect(everything).not.toContain(SECRET);
    // 操作の記録とログには、案の中身の名前も出さない
    expect(JSON.stringify([w.audits(), w.logs])).not.toContain("acme-sales");
  });
});

describe("PC から転送の案（設定の案の 1 つの種類）", () => {
  it("ほかの種類の案と互いに置き換えず、まとめて一覧に出る", async () => {
    const w = setup();
    const row: SettingPlanRow = {
      schema_version: 1,
      version: 1,
      incarnation: INC,
      user_id: OWNER,
      plan_id: `spl_${uuid(0x80)}`,
      machine_id: MCH,
      session_id: SES,
      direct: false,
      changes: [{ change: { kind: "secret_transfer", machine_id: MCH as Id<"mch">, scan_id: `scn_${uuid(0x81)}`, entries: [{ candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [PRJ], delivery: "ask", replace: false, note: "作業に使う" }] }, before: {}, names: { team: null, project: null, machine: null }, state: "open" }],
      created_at: at(T0),
      updated_at: at(T0),
      expire_at: T0 / 1000 + 86_400,
    };
    w.table.seed("local", writeRow(settingPlanCodec, row));
    const id = await w.planned({ kind: "team_create", name: "acme-sales" });
    expect((await w.list()).items.map((plan) => plan["plan_id"]).sort()).toEqual([id, row.plan_id].sort());
    expect(w.table.row("local", settingPlanKey(row))).toBeDefined();
  });
});

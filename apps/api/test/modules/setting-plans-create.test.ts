import { settingPlanResponse } from "@nd-factory/contracts/machine-endpoint";
import { localInputCodec, type LocalInputRow, localSessionCodec, type LocalSessionRow, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { SessionSettingChange as SettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { candidateOf } from "@nd-factory/contracts/secret-sources";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { secretTransferPlansCreate } from "../../src/modules/local/secret-scans.ts";
import { containersHeartbeat, firstMessagesHeartbeat, sessionContainersHandlers, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { createLocalHandlers } from "../../src/modules/local/index.ts";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { createOperate } from "../../src/modules/operate.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";
import { createTeamHandlers } from "../../src/modules/teams/index.ts";
import { usersUpdateHandler } from "../../src/modules/users/profile.ts";
import { machineConcurrencyUpdateHandler } from "../../src/modules/local/machine-concurrency.ts";
import { machineTeamsUpdateHandler } from "../../src/modules/local/machine-teams.ts";
import { bodyOf, heartbeatBody, MCH as ENDPOINT_MCH, newEnv, OWNER as ENDPOINT_OWNER, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MEMBER_MCH, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// ミッションのセッションからの設定の案の受け取りと、確定なしの変更（#1935。docs/nd-factory/detail/api.md の「設定の案」）。
// 案の行を直に置く確定と「元に戻す」のテストは setting-plans.test.ts にある

const NOT_FOUND = refusal(404, "not_found");
const ME = human(OWNER);
const at = (ms: number) => new Date(ms).toISOString();
const LIGHT: SettingChange = { kind: "account", color_theme: "dark-modern", conversation_language: "en" };
// 作り物の秘密の形の値。応答・行・記録・ログのどこにも出ないことを見る
const SECRET = "ghp_" + "Z".repeat(36);

const app = {
  clientId: "acme-client",
  slug: "acme-nd-factory",
  exchangeCode: async () => "acme-user-token",
  // 本人が GitHub で読めるもの
  installationsOfUser: async () => [{ installation_id: 1001, account: "acme", selection: "all", repositories: [{ repository_id: 1, name: "acme/new-site" }, { repository_id: 2, name: "acme/docs" }] }],
  installation: async () => ({ account: "acme", state: "active", repositories: [{ repository_id: 1, name: "acme/new-site", private: true }, { repository_id: 2, name: "acme/docs", private: true }] }),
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
  const machineDb = grantedDb(w.db);
  // マシンの API の関数に許した表だけに触れる、マシンの経路。GitHub App の値はこの関数に渡らない（packages/contracts/test/fixtures/machine-env.ts の userOnly）
  const machineHandlers = { ...createTeamHandlers({ clock: w.clock }), ...createProjectHandlers({ github: null, visibleProjects: async () => [], isPrivateRepository: async () => true, clock: w.clock, webOrigin: "https://app.example.com" }), "users.update": usersUpdateHandler({} as never), "machine_teams.update": machineTeamsUpdateHandler({}), "machine_concurrency.update": machineConcurrencyUpdateHandler, ...sessionContainersHandlers({}) };
  const operate = createOperate({ scope: createApiScope(machineDb), handlers: () => machineHandlers });
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (...changes: SettingChange[]) => settingPlansCreate({ operate }, machineDb, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes }, audit, false);
  const planned = async (...changes: SettingChange[]): Promise<string> => {
    const result = await plan(...changes);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const list = () => w.read(ME, "setting_plans.list", { machine_id: MCH, session_id: SES });
  const apply = (plan_id: string, index: number, change: object) => w.call(ME, "setting_plans.apply", { plan_id, index, change });
  const revert = (plan_id: string) => w.call(ME, "setting_plans.revert", { plan_id });
  const user = () => w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }) as Record<string, unknown>;
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as Record<string, unknown>;
  const audits = () => w.table.rows("audit") as Record<string, unknown>[];
  return { ...w, machineDb, audit, logs, talk, said, plan, planned, list, apply, revert, user, machineRow, audits };
};

// 設定に関わる行の中身。確定するまで変わらないことを見る
const settingsOf = (w: ReturnType<typeof setup>) => JSON.stringify([w.table.rows("teams"), w.table.rows("projects"), w.user(), w.machineRow()]);

describe("設定の案を書いて確定する", () => {
  it("チームとプロジェクトの作成・名前・アカウント・PC の設定を、案を書いてから 1 件ずつ確定すると変わる。確定するまで何も変わらない", async () => {
    const w = setup();
    const before = settingsOf(w);
    const changes: SettingChange[] = [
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

  it("新しい案は、同じセッションの何も確定していない前の案を置き換える。1 日を過ぎた案は出さず、確定もできない", async () => {
    const w = setup();
    const change: SettingChange = { kind: "team_create", name: "acme-sales" };
    const first = await w.planned(change);
    const second = await w.planned(change);
    expect((await w.list()).items.map((plan) => plan["plan_id"])).toEqual([second]);
    expect(await w.apply(first, 0, change)).toEqual(NOT_FOUND);
    w.now.ms += 86_401_000;
    expect((await w.list()).items).toEqual([]);
    expect(await w.apply(second, 0, change)).toEqual(NOT_FOUND);
  });

  it("前に書いた PC から転送の案は、ミッションのセッションの新しい転送にも、ほかの設定の案にも置き換えられず、期限まで残る。新しい転送は案を作らない", async () => {
    const w = setup();
    const solo = (await w.call(ME, "teams.create", { name: "ndf-home", solo: true })).item["team_id"] as typeof TEAM;
    w.session({ team_id: solo, consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } });
    const candidates = [candidateOf({ name: "ACME_API_TOKEN", kind: "env", location: "~/.zshrc", bytes: null, reason: "secret_suffix" })];
    const entry = { candidate: 0, holder: "user" as const, team_id: null, name: "ACME_API_TOKEN", project_ids: [], delivery: "ask" as const, replace: false, note: "作業に使う" };
    w.machine(MCH, OWNER, { runtime_features: ["secret_transfer"] });
    const operate = createOperate({ scope: createApiScope(w.machineDb), handlers: () => createLocalHandlers({}) });
    // direct が偽なら、始めた転送の結果を読めない前の版の nd ランタイムで、案を残す
    const transfer = (direct: boolean) => secretTransferPlansCreate({ operate, checkTransfer: async () => null }, w.machineDb, { machine_id: MCH, user_id: OWNER }, { session_id: SES, candidates, entries: [entry] }, w.now.ms, { clock: w.clock, audit: w.audit, webOrigin: null, direct });
    const kinds = async () => (await w.list()).items.map((plan) => [plan["plan_id"], (plan["changes"] as { change: { kind: string } }[])[0]!.change.kind]);

    const settings = await w.planned({ kind: "team_create", name: "acme-sales" });
    expect(await transfer(false)).toMatchObject({ result: "recorded" });
    const [[first]] = (await kinds()) as [[string]];
    expect(await kinds()).toEqual([[first, "secret_transfer"], [settings, "team_create"]]);
    const settingsAgain = await w.planned({ kind: "team_create", name: "acme-lab" });
    expect(await kinds()).toEqual([[settingsAgain, "team_create"], [first, "secret_transfer"]]);
    expect(await transfer(true)).toMatchObject({ result: "transferred" });
    expect(await kinds()).toEqual([[settingsAgain, "team_create"], [first, "secret_transfer"]]);
  });

  it("変更の無い要求には、本人が見られる今の設定だけを返す", async () => {
    const w = setup();
    const id = await w.planned({ kind: "team_create", name: "acme-sales" });
    // 会話がまだ届いていない
    expect(await w.plan()).toMatchObject({ settings: { session: { machine_id: MCH, conversation_id: null } } });
    w.talk();
    const result = await w.plan();
    // 経路の応答の形に合う
    expect(settingPlanResponse.safeParse({ result, request_interval_seconds: 60 }).success).toBe(true);
    expect(result).toEqual({
      result: "settings",
      settings: {
        session: { machine_id: MCH, conversation_id: "organizer-1" },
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
    const pairs: [SettingChange, SettingChange][] = [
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
    const create = (primary_repository: string, sub_repositories: string[] = []): SettingChange => ({ kind: "project_create", team_id: TEAM, name: "x", primary_repository, sub_repositories });
    const refused = (reason: string) => ({ result: "refused", reason, index: 0 });
    expect(await w.plan(create("acme/new-site", ["acme/New-Site"]))).toEqual(refused("repository_already_added"));
    expect(await w.plan(create("acme/web"))).toEqual(refused("primary_repository_taken"));

    const before = JSON.stringify(w.table.rows("projects"));
    const id = await w.planned(create("acme/unknown"), create("acme/new-site", ["acme/unknown"]));
    expect(await w.apply(id, 0, create("acme/unknown"))).toEqual(refusal(409, "repository_not_allowed"));
    expect(await w.apply(id, 1, create("acme/new-site", ["acme/unknown"]))).toEqual(refusal(409, "repository_not_allowed"));
    expect(JSON.stringify(w.table.rows("projects"))).toBe(before);
  });

  it("本人がチームに GitHub App の導入を結んでいなくても、プロジェクトの作成の案を受ける。結ぶまでは確定できない", async () => {
    const w = setup({ linked: false });
    const create: SettingChange = { kind: "project_create", team_id: TEAM, name: "x", primary_repository: "acme/new-site" };
    const id = await w.planned(create);
    const before = JSON.stringify(w.table.rows("projects"));
    expect(await w.apply(id, 0, create)).toEqual(refusal(409, "repository_not_allowed"));
    expect(JSON.stringify(w.table.rows("projects"))).toBe(before);
  });

  it("案の後に持ち主でなくなれば、確定も断る", async () => {
    const w = setup();
    const change: SettingChange = { kind: "team_rename", team_id: TEAM, name: "x" };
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

describe("同じ案で作るチームに、プロジェクトを作る", () => {
  const TEAM_CREATE: SettingChange = { kind: "team_create", name: "acme-lab" };
  const PROJECT_CREATE: SettingChange = { kind: "project_create", team_change: 0, name: "acme-docs", primary_repository: "acme/new-site", sub_repositories: ["acme/docs"] };
  const changesOf = async (w: ReturnType<typeof setup>) => (await w.list()).items[0]!["changes"] as { change: Record<string, unknown>; names: object; state: string }[];

  it("チームを確定すると、プロジェクトの作成が、作ったチームを直した名前で指す。本人が許したリポジトリがそろうまでは確定できない", async () => {
    const w = setup({ linked: false });
    const id = await w.planned(TEAM_CREATE, PROJECT_CREATE);
    expect((await changesOf(w))[1]).toMatchObject({ change: PROJECT_CREATE, names: { team: "acme-lab" }, state: "open" });
    // チームを確定する前は、プロジェクトを作れない
    expect(await w.apply(id, 1, PROJECT_CREATE)).toEqual(refusal(409, "state_mismatch"));

    const made = (await w.apply(id, 0, { ...TEAM_CREATE, name: "acme-research" })) as unknown as { item: { team_id: string } };
    const { team_id } = made.item;
    const { team_change: _, ...fields } = PROJECT_CREATE as Extract<SettingChange, { kind: "project_create" }>;
    const project = { ...fields, team_id };
    const [team, planned] = await changesOf(w);
    expect(team).toMatchObject({ state: "applied" });
    expect(planned).toMatchObject({ change: project, names: { team: "acme-research" }, state: "open" });
    expect(planned!.change).not.toHaveProperty("team_change");

    // GitHub に接続し、案に書いてあるもののうち 1 つだけを本人が許す
    const connect = async (repository_ids: number[]) => {
      const { item } = (await w.call(ME, "github_installations.start", { team_id })) as unknown as { item: { state: string } };
      expect(await w.call(ME, "github_installations.verify", { team_id, state: item.state, code: "acme-code" })).toMatchObject({ ok: true });
      return w.call(ME, "github_installations.link", { team_id, state: item.state, installation_id: 1001, repository_ids });
    };
    expect(await w.apply(id, 1, project)).toEqual(refusal(409, "repository_not_allowed"));
    expect(await connect([1])).toMatchObject({ ok: true });
    expect(await w.apply(id, 1, project)).toEqual(refusal(409, "repository_not_allowed"));
    // 本人の読めないリポジトリは、選んでも許されない
    expect(await connect([1, 3])).toEqual(refusal(409, "github_repository_not_readable"));
    expect(await w.apply(id, 1, project)).toEqual(refusal(409, "repository_not_allowed"));
    expect(await connect([1, 2])).toMatchObject({ ok: true });
    // 済んだチームの作成をやり直さずに、続きを確定できる
    expect(await w.apply(id, 1, project)).toMatchObject({ ok: true, item: { index: 1, team_id } });
    expect((await w.read(ME, "projects.list", {})).items).toEqual(expect.arrayContaining([expect.objectContaining({ name: "acme-docs", team_id })]));
    expect((await w.read(ME, "teams.list", {})).items.filter((row) => row["name"] === "acme-research")).toHaveLength(1);
  });

  it("前にあるチームの作成を指さない番号と、チームによらず登録できないリポジトリは、案を受けるときに断る", async () => {
    const w = setup();
    const refused = (reason: string, index: number) => ({ result: "refused", reason, index });
    expect(await w.plan(PROJECT_CREATE)).toEqual(refused("item_invalid", 0));
    expect(await w.plan(PROJECT_CREATE, TEAM_CREATE)).toEqual(refused("item_invalid", 0));
    expect(await w.plan({ kind: "team_rename", team_id: TEAM, name: "x" }, PROJECT_CREATE)).toEqual(refused("item_invalid", 1));
    // 作るチームは、今あるチームか同じ案のチームの、どちらか 1 つで指す
    expect(await w.plan(TEAM_CREATE, { ...PROJECT_CREATE, team_id: TEAM } as SettingChange)).toEqual(refused("item_invalid", 1));
    expect(await w.plan({ kind: "project_create", name: "x", primary_repository: "acme/new-site" })).toEqual(refused("item_invalid", 0));
    expect(await w.plan(TEAM_CREATE, { ...PROJECT_CREATE, sub_repositories: ["acme/New-Site"] } as SettingChange)).toEqual(refused("repository_already_added", 1));
  });

  it("委任からは、接続もプロジェクトの作成も確定できない", async () => {
    const w = setup();
    const create: SettingChange = { kind: "project_create", team_id: TEAM, name: "x", primary_repository: "acme/new-site" };
    const id = await w.planned(create);
    const before = JSON.stringify(w.table.rows("projects"));
    const agent = delegation(OWNER);
    const state = uuid(0x99);
    const calls: [string, object][] = [
      ["github_installations.start", { team_id: TEAM }],
      ["github_installations.verify", { team_id: TEAM, state, code: "acme-code" }],
      ["github_installations.link", { team_id: TEAM, state, installation_id: 1001, repository_ids: [1] }],
      ["setting_plans.apply", { plan_id: id, index: 0, change: create }],
    ];
    for (const [name, item] of calls) expect(await w.call(agent, name, item), name).toMatchObject({ status: 403, reason: "human_only" });
    expect(JSON.stringify(w.table.rows("projects"))).toBe(before);
  });
});

describe("同じ案で作るプロジェクトの、セッションを始める", () => {
  const PROJECT_CREATE: SettingChange = { kind: "project_create", team_id: TEAM, name: "acme-docs", primary_repository: "acme/new-site" };
  type SessionCreate = Extract<SettingChange, { kind: "session_create" }>;
  const SESSION_CREATE: SessionCreate = { kind: "session_create", project_change: 0, machine_id: MCH, repository: "acme/new-site", name: "最初の版", first_message: "README を書いてください。" };
  // 今あるプロジェクトの、セッションを始める変更
  const ON_EXISTING: SessionCreate = { kind: "session_create", project_id: PRJ, machine_id: MCH, repository: "acme/web", name: "直し", first_message: "表示を直してください。" };
  // 前後の空白・改行・タブ・絵文字も、送るまで変えない
  const EDITED = "  1 行目\n\n\t- 2 行目 😀 \\n \"引用\"\n/clear \n";
  const refused = (reason: string, index: number) => ({ result: "refused", reason, index });

  const sessions = () => {
    const w = setup();
    w.machine(MCH, OWNER, { containers: "ready" });
    const changesOf = async () => (await w.list()).items[0]!["changes"] as { change: Record<string, unknown>; names: object; state: string }[];
    const started = () => (w.table.rows("local") as Record<string, unknown>[]).filter((row) => String(row["sk"]).startsWith("CONTAINER#") && row["session_id"] !== SES);
    const beat = () => firstMessagesHeartbeat(w.machineDb, { machineId: MCH, userId: OWNER }, { clock: w.clock, audit: (targetIds) => w.audit({ operation: "local_inputs.create", targetIds }) });
    const inputs = async () => (await readInputs(w.db, MCH, w.now.ms)).map(({ container_id, session_id, answers, question_id, state, origin, command }) => ({ container_id, session_id, answers, question_id, state, origin, command }));
    const converse = (container_id: string, state?: LocalSessionRow["state"]) =>
      w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id, session_id: "organizer-2", name: "", role: "organizer", started_at: at(T0), files: {}, next_seq: 1, expire_at: T0 / 1000 + 86_400, ...(state === undefined ? {} : { state }) } as LocalSessionRow));
    return { ...w, changesOf, started, beat, inputs, converse };
  };

  it("プロジェクトを確定すると、セッションの開始が作ったプロジェクトを直した名前で指す。直した名前と最初の文で始まり、会話ができたら、確定した文と 1 文字も違わずに 1 回だけ送る", async () => {
    const w = sessions();
    const id = await w.planned(PROJECT_CREATE, SESSION_CREATE);
    expect((await w.changesOf())[1]).toEqual({ change: SESSION_CREATE, before: {}, names: { team: null, project: "acme-docs", machine: "acme-pc" }, state: "open" });
    // プロジェクトを確定する前は始められない
    expect(await w.apply(id, 1, SESSION_CREATE)).toEqual(refusal(409, "state_mismatch"));
    const made = (await w.apply(id, 0, { ...PROJECT_CREATE, name: "acme-handbook" })) as unknown as { item: { project_id: string } };
    const { project_id } = made.item;
    const { project_change: _, ...rest } = SESSION_CREATE;
    const [, planned] = await w.changesOf();
    expect(planned).toMatchObject({ change: { ...rest, project_id }, names: { project: "acme-handbook" }, state: "open" });
    expect(planned!.change).not.toHaveProperty("project_change");
    expect(w.started()).toEqual([]);

    const done = await w.apply(id, 1, { ...rest, project_id, name: "手引き", first_message: EDITED });
    expect(done).toMatchObject({ ok: true, item: { index: 1, session_id: expect.stringMatching(/^ses_/) } });
    const session_id = (done as unknown as { item: { session_id: string } }).item.session_id;
    expect(w.started()).toMatchObject([{ session_id, project_id, team_id: TEAM, name: "手引き", state: "preparing" }]);
    // もう確定した変更は、2 つ目のセッションを始めない
    expect(await w.apply(id, 1, { ...rest, project_id })).toEqual(refusal(409, "state_mismatch"));
    expect(w.started()).toHaveLength(1);

    // 準備の間と、会話ができる前は送らない
    await w.beat();
    await sessionReportsCreate(w.db, MCH, [{ session_id, generation: 1, kind: "running" }] as never, w.now.ms);
    await w.beat();
    w.converse(session_id, { kind: "ended", at: at(T0) });
    await w.beat();
    expect(await w.inputs()).toEqual([]);
    w.converse(session_id);
    // 並んだハートビートでも、1 回だけ送る
    await Promise.all([w.beat(), w.beat()]);
    await w.beat();
    expect(await w.inputs()).toEqual([{ container_id: session_id, session_id: "organizer-2", answers: [EDITED], question_id: null, state: "pending", origin: undefined, command: undefined }]);
    expect(w.started()[0]).not.toHaveProperty("first_message");
    // 文は、操作の記録とログに出さない
    expect(w.audits().filter((row) => row["operation"] === "local_inputs.create")).toHaveLength(1);
    expect(JSON.stringify([w.audits(), w.logs])).not.toMatch(/2 行目|README/);
  });

  it("人が直せるのは名前と最初の文だけで、PC・リポジトリ・ブランチを変えた確定は断る", async () => {
    const w = sessions();
    const id = await w.planned(ON_EXISTING);
    for (const over of [{ machine_id: MEMBER_MCH }, { repository: "acme/other" }, { branch: "develop" }, { project_id: OTHER_PRJ }]) expect(await w.apply(id, 0, { ...ON_EXISTING, ...over }), JSON.stringify(over)).toEqual(refusal(409, "state_mismatch"));
    expect(await w.apply(id, 0, { ...ON_EXISTING, first_message: "" })).toMatchObject({ ok: false, reason: "item_invalid" });
    expect(w.started()).toEqual([]);
  });

  it("フロントがふだん呼ぶセッションの開始と同じ理由で断る。見えないものは not_found、作るプロジェクトに無いリポジトリと、指し方の誤りも受けない", async () => {
    const w = sessions();
    expect(await w.plan({ ...ON_EXISTING, project_id: OTHER_PRJ })).toEqual(refused("not_found", 0));
    expect(await w.plan({ ...ON_EXISTING, machine_id: MEMBER_MCH })).toEqual(refused("not_found", 0));
    expect(await w.plan({ ...ON_EXISTING, repository: "acme/other" })).toEqual(refused("repo_not_in_project", 0));
    expect(await w.plan({ ...ON_EXISTING, first_message: `これを使う ${SECRET}` })).toEqual(refused("secret_like", 0));
    expect(await w.plan(SESSION_CREATE)).toEqual(refused("item_invalid", 0));
    expect(await w.plan(PROJECT_CREATE, { ...SESSION_CREATE, project_id: PRJ })).toEqual(refused("item_invalid", 1));
    expect(await w.plan(PROJECT_CREATE, { ...SESSION_CREATE, repository: "acme/web" })).toEqual(refused("repo_not_in_project", 1));
    expect(await w.plan(PROJECT_CREATE, { ...SESSION_CREATE, machine_id: MEMBER_MCH })).toEqual(refused("not_found", 1));
    // 案の後に PC を使えなくなったら、確定で断る
    const id = await w.planned(ON_EXISTING);
    w.machine(MCH, OWNER, { containers: "ready", enabled_team_ids: [] });
    expect(await w.apply(id, 0, ON_EXISTING)).toEqual(refusal(409, "team_not_enabled"));
    expect(w.started()).toEqual([]);
  });

  it("委任とマシンの経路からは、セッションの開始を確定できない。本人の文への返事の中の案も、確定を待つ", async () => {
    const w = sessions();
    w.talk();
    w.said();
    const id = await w.planned(ON_EXISTING);
    await containersHeartbeat(w.machineDb, { machineId: MCH, userId: OWNER }, undefined, w.now.ms);
    await w.beat();
    expect(await w.call(delegation(OWNER), "setting_plans.apply", { plan_id: id, index: 0, change: ON_EXISTING })).toMatchObject({ status: 403, reason: "human_only" });
    const { kind: _, ...item } = ON_EXISTING;
    expect(await w.call(delegation(OWNER), "session_containers.create", item)).toMatchObject({ status: 403, reason: "human_only" });
    expect(w.started()).toEqual([]);
    expect((await w.changesOf())[0]).toMatchObject({ state: "open" });
  });
});

describe("確定と許可は、マシンの経路から起きない（I47）", () => {
  it("始めたセッションの最初の文は、会話を知らせたハートビートで送り、その応答で入力があると知らせる", async () => {
    const e = await newEnv();
    const first = await send(e, { body: heartbeatBody({}, e.key) });
    const row = { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id: SES, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, name: "直し", short_id: 1, first_message: "表示を直してください。", state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: at(T0), updated_at: at(T0) };
    e.table.seed("local", writeRow(sessionContainerCodec, row as SessionContainerRow));
    e.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: at(e.clock.ms), files: {}, next_seq: 1, expire_at: Math.floor(e.clock.ms / 1000) + 86_400 } as LocalSessionRow));
    e.table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, user_id: ENDPOINT_OWNER, role: "owner", added_at: at(T0) } as never));
    const second = await send(e, { body: heartbeatBody({}, e.key), token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first) });
    expect(bodyOf(second)).toMatchObject({ has_inputs: true });
    expect((await readInputs(e.userDb, ENDPOINT_MCH, e.clock.ms)).map(({ answers }) => answers)).toEqual([["表示を直してください。"]]);
  });

  it("マシンの経路には、確定も「元に戻す」も無い。人に限ったままの操作の種類を書いた案は、形で断る", async () => {
    const logs: string[] = [];
    const e = await newEnv({ logSink: (line) => logs.push(line) });
    let last = await send(e, { body: heartbeatBody({}, e.key) });
    const token = bodyOf(last)["token"] as string;
    const post = async (path: string, body: object) => {
      const response = await send(e, { path, body, token, nonce: serverNonceOf(last) });
      if (response.statusCode === 200) last = response;
      return response;
    };
    const body = (change: object) => ({ session_id: SES, changes: [change] });
    const refused = await post("/v1/machine/setting_plans/create", body({ kind: "team_create", name: SECRET }));
    expect([refused.statusCode, bodyOf(refused)["result"]]).toEqual([200, { result: "refused", reason: "not_found", index: null }]);
    // 経路のログには変更の種類だけが出て、値は、ログにも行にも操作の記録にも出ない
    expect(logs.join("\n")).toContain("team_create");
    expect(JSON.stringify([logs, refused, e.table.rows("local"), e.table.rows("audit")])).not.toContain(SECRET);
    for (const path of ["/v1/machine/setting_plans/apply", "/v1/machine/setting_plans/revert", "/v1/setting_plans/apply", "/v1/machine/github_requests/answer", "/v1/machine/projects/create", "/v1/machine/session_containers/create", "/v1/machine/github_installations/start", "/v1/machine/github_installations/verify", "/v1/machine/github_installations/link"]) expect((await post(path, body({ kind: "team_create", name: "x" }))).statusCode, path).toBe(404);
    // 席・招待の取り消し・PC の登録・シークレットの値と、PC から転送の案。形の違う移しも断る
    const kinds = [
      { kind: "project_transfer", project_id: PRJ, team_id: TEAM },
      { kind: "project_rename", project_id: PRJ, team_id: TEAM, name: "x" },
      { kind: "seat_update", team_id: TEAM, role: "owner" },
      { kind: "invitation_delete", team_id: TEAM },
      { kind: "machine_create", name: "x" },
      { kind: "approval_answer", answer: "approved" },
      { kind: "secret", name: "ACME_API_TOKEN", value: "example-secret-value" },
      { kind: "secret_transfer", machine_id: MCH, scan_id: `scn_${uuid(1)}`, entries: [{ candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [], delivery: "ask", replace: false, note: "作業に使う" }] },
    ];
    for (const change of kinds) expect((await post("/v1/machine/setting_plans/create", body(change))).statusCode, change.kind).toBe(400);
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
    for (const changes of [[{ kind: "account", display_name: "acme-owner" }], [LIGHT, { kind: "team_create", name: "acme-sales" }], [{ kind: "machine_concurrency", machine_id: MCH, container: 4, machine: null }]] as SettingChange[][]) {
      expect(await w.plan(...changes)).toMatchObject({ result: "planned" });
    }
    expect(w.user()["version"]).toBe(1);
  });
});

describe("秘密の値", () => {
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

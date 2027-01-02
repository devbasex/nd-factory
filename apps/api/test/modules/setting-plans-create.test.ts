import { settingPlanResponse } from "@nd-factory/contracts/machine-endpoint";
import { localSessionCodec, type LocalSessionRow, sessionContainerCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { ProposedSettingChange as SettingChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { githubInstallationCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec } from "@nd-factory/contracts/rows/teams";
import { candidateOf } from "@nd-factory/contracts/secret-sources";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { secretTransferPlansCreate } from "../../src/modules/local/secret-scans.ts";
import { firstMessagesHeartbeat, sessionContainersHandlers, sessionReportsCreate } from "../../src/modules/local/containers.ts";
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
import { delegation, human, INC, MCH, MEMBER, MEMBER_MCH, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// ミッションのセッションからの設定の案の受け取り（#1935。docs/nd-factory/detail/setting-plans.md の「設定の案」）。
// 案の行を直に置く確定のテストは setting-plans.test.ts に、種類ごとの案と確定は setting-plans-human.test.ts にある

const NOT_FOUND = refusal(404, "not_found");
const ME = human(OWNER);
const at = (ms: number) => new Date(ms).toISOString();
const CREATE: SettingChange = { kind: "project_create", team_id: TEAM, name: "新しいサイト", primary_repository: "acme/new-site" };
const INVITE: SettingChange = { kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" };
// 作り物の秘密の形の値。操作の記録とログに出ないことを見る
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
  const machineDb = grantedDb(w.db);
  // マシンの API の関数に許した表だけに触れる、マシンの経路。GitHub App を持つが、案を受けるときは使わない（#3158）
  const machineHandlers = { ...createTeamHandlers({ clock: w.clock }), ...createProjectHandlers({ github: app, visibleProjects: async () => [], isPrivateRepository: async () => true, clock: w.clock, webOrigin: "https://app.example.com" }), "users.update": usersUpdateHandler({} as never), "machine_teams.update": machineTeamsUpdateHandler({}), "machine_concurrency.update": machineConcurrencyUpdateHandler, ...sessionContainersHandlers({}) };
  const operate = createOperate({ scope: createApiScope(machineDb), handlers: () => machineHandlers });
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (...changes: SettingChange[]) => settingPlansCreate({ operate }, machineDb, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes }, audit, { detailed: false, project: false });
  const planned = async (...changes: SettingChange[]): Promise<string> => {
    const result = await plan(...changes);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const list = () => w.read(ME, "setting_plans.list", { machine_id: MCH, session_id: SES });
  const apply = (plan_id: string, index: number, change: object) => w.call(ME, "setting_plans.apply", { plan_id, index, change });
  const user = () => w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }) as Record<string, unknown>;
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as Record<string, unknown>;
  const audits = () => w.table.rows("audit") as Record<string, unknown>[];
  return { ...w, machineDb, audit, logs, talk, plan, planned, list, apply, user, machineRow, audits };
};

// 設定に関わる行の中身。確定するまで変わらないことを見る
const settingsOf = (w: ReturnType<typeof setup>) => JSON.stringify([w.table.rows("teams"), w.table.rows("projects"), w.user(), w.machineRow()]);

describe("設定の案を書いて確定する", () => {
  it("案を書いてから 1 件ずつ確定すると変わる。確定するまで何も変わらない", async () => {
    const w = setup();
    w.talk();
    const before = settingsOf(w);
    const id = await w.planned(CREATE, INVITE);
    expect(settingsOf(w)).toBe(before);
    const [listed] = (await w.list()).items;
    expect(listed).toMatchObject({ plan_id: id, session_id: SES, direct: false });
    // 案に書いたチームは捨て、本人が確定で選ぶ
    const { team_id: _, ...unassigned } = CREATE as Extract<SettingChange, { kind: "project_create" }>;
    const names = { team: null, project: null, machine: null };
    expect(listed!["changes"]).toEqual([
      { change: unassigned, before: {}, names, state: "open" },
      { change: INVITE, before: {}, names: { ...names, team: "acme" }, state: "open" },
    ]);
    expect(await w.apply(id, 0, { ...CREATE, name: "acme-shop" })).toMatchObject({ ok: true, item: { plan_id: id, index: 0 } });
    expect(await w.apply(id, 1, INVITE)).toMatchObject({ ok: true, item: { plan_id: id, index: 1 } });
    expect((await w.read(ME, "projects.list", {})).items.map((project) => project["name"]).sort()).toEqual(["acme-shop", "acme-web"]);
    expect(((await w.list()).items[0]!["changes"] as { state: string }[]).map((change) => change.state)).toEqual(["applied", "applied"]);
  });

  it("新しい案は、同じセッションの何も確定していない前の案を置き換える。1 日を過ぎた案は出さず、確定もできない", async () => {
    const w = setup();
    const first = await w.planned(INVITE);
    const second = await w.planned(INVITE);
    expect((await w.list()).items.map((plan) => plan["plan_id"])).toEqual([second]);
    expect(await w.apply(first, 0, INVITE)).toEqual(NOT_FOUND);
    w.now.ms += 86_401_000;
    expect((await w.list()).items).toEqual([]);
    expect(await w.apply(second, 0, INVITE)).toEqual(NOT_FOUND);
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

    const settings = await w.planned(INVITE);
    expect(await transfer(false)).toMatchObject({ result: "recorded" });
    const [[first]] = (await kinds()) as [[string]];
    expect(await kinds()).toEqual([[first, "secret_transfer"], [settings, "invitation_create"]]);
    const settingsAgain = await w.planned(CREATE);
    expect(await kinds()).toEqual([[settingsAgain, "project_create"], [first, "secret_transfer"]]);
    expect(await transfer(true)).toMatchObject({ result: "transferred" });
    expect(await kinds()).toEqual([[settingsAgain, "project_create"], [first, "secret_transfer"]]);
  });

  it("変更の無い要求には、本人が見られる今の設定だけを返す", async () => {
    const w = setup();
    const id = await w.planned(INVITE);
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
        plans: [{ plan_id: id, direct: false, changes: [{ kind: "invitation_create", state: "open" }] }],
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
      [{ ...INVITE, team_id: OTHER_TEAM }, { ...INVITE, team_id: none.team }],
      [{ kind: "project_archive", project_id: OTHER_PRJ }, { kind: "project_archive", project_id: none.project }],
      [{ kind: "session_delete", machine_id: MEMBER_MCH, session_id: SES }, { kind: "session_delete", machine_id: none.machine, session_id: SES }],
    ];
    for (const [others, missing] of pairs) {
      const refused = await w.plan(INVITE, others);
      expect(refused, others.kind).toEqual({ result: "refused", reason: "not_found", index: 1 });
      expect(await w.plan(INVITE, missing)).toEqual(refused);
    }
    expect((await w.list()).items).toEqual([]);
  });

  it("持ち主でないチームの変更は、フロントと同じ理由で断る", async () => {
    const w = setup();
    w.seat(TEAM, OWNER, "member");
    expect(await w.plan(INVITE)).toEqual({ result: "refused", reason: "role_insufficient", index: 0 });
    // 作るプロジェクトのチームは確定で選ぶので、確定で断る
    expect(await w.apply(await w.planned(CREATE), 0, CREATE)).toEqual(refusal(403, "role_insufficient"));
  });

  it("プロジェクトの作成の案は、DB で分かる理由なら受けず、登録できないリポジトリは確定で断って何も作らない", async () => {
    const w = setup();
    const create = (primary_repository: string, sub_repositories: string[] = []): SettingChange => ({ kind: "project_create", team_id: TEAM, name: "x", primary_repository, sub_repositories });
    const refused = (reason: string) => ({ result: "refused", reason, index: 0 });
    expect(await w.plan(create("acme/new-site", ["acme/New-Site"]))).toEqual(refused("repository_already_added"));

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

  it("プロジェクトは、本人がチームを選んで確定するまでできない。AI の案のチームは使わない（P2）", async () => {
    const w = setup();
    const before = JSON.stringify(w.table.rows("projects"));
    const { team_id: _, ...unassigned } = CREATE as Extract<SettingChange, { kind: "project_create" }>;
    // 案に書いたチームが、本人の見られないチームでも、確かめずに捨てる
    const id = await w.planned({ ...unassigned, team_id: OTHER_TEAM });
    expect(await w.apply(id, 0, unassigned)).toEqual(refusal(409, "state_mismatch"));
    expect(await w.apply(id, 0, { ...unassigned, team_id: OTHER_TEAM })).toEqual(NOT_FOUND);
    expect(JSON.stringify(w.table.rows("projects"))).toBe(before);

    expect(await w.apply(id, 0, CREATE)).toMatchObject({ ok: true });
    expect(w.table.rows("projects")).toContainEqual(expect.objectContaining({ sk: "PROJECT", name: "新しいサイト", current_team_id: TEAM }));
    // 確定を送り直しても、案を出し直しても、2 つ目はできない
    expect(await w.apply(id, 0, CREATE)).toEqual(refusal(409, "state_mismatch"));
    expect(await w.apply(await w.planned(unassigned), 0, CREATE)).toEqual(refusal(409, "primary_repository_taken"));
  });

  it("案の後に持ち主でなくなれば、確定も断る", async () => {
    const w = setup();
    const id = await w.planned(INVITE);
    w.seat(TEAM, OWNER, "member");
    expect(await w.apply(id, 0, INVITE)).toEqual(refusal(403, "role_insufficient"));
    await w.unseat(TEAM, OWNER);
    expect(await w.apply(id, 0, INVITE)).toEqual(NOT_FOUND);
  });

  it("ミッションのセッションでない・動いていないセッションからは、読み出しも案も受けない", async () => {
    for (const [over, reason] of [[{ mission: false }, "not_mission"], [{ state: "stopped" as const }, "not_found"]] as const) {
      const w = setup(over);
      expect(await w.plan()).toEqual({ result: "refused", reason, index: null });
      expect(await w.plan(INVITE)).toEqual({ result: "refused", reason, index: null });
    }
  });
});

describe("委任", () => {
  it("接続もプロジェクトの作成も確定できない", async () => {
    const w = setup();
    const id = await w.planned(CREATE);
    const before = JSON.stringify(w.table.rows("projects"));
    const agent = delegation(OWNER);
    const state = uuid(0x99);
    const calls: [string, object][] = [
      ["github_installations.start", { team_id: TEAM }],
      ["github_installations.verify", { team_id: TEAM, state, code: "acme-code" }],
      ["github_installations.link", { team_id: TEAM, state, installation_id: 1001, repository_ids: [1] }],
      ["setting_plans.apply", { plan_id: id, index: 0, change: CREATE }],
    ];
    for (const [name, item] of calls) expect(await w.call(agent, name, item), name).toMatchObject({ status: 403, reason: "human_only" });
    expect(JSON.stringify(w.table.rows("projects"))).toBe(before);
  });
});

describe("プロジェクトの作成の案と、GitHub App の接続", () => {
  it("本人が許したリポジトリがそろうまでは確定できず、そろえば同じ案を確定できる", async () => {
    const w = setup({ linked: false });
    const project: SettingChange = { ...CREATE, sub_repositories: ["acme/docs"] };
    const id = await w.planned(project);
    // GitHub に接続し、案に書いてあるもののうち 1 つだけを本人が許す
    const connect = async (repository_ids: number[]) => {
      const { item } = (await w.call(ME, "github_installations.start", { team_id: TEAM })) as unknown as { item: { state: string } };
      expect(await w.call(ME, "github_installations.verify", { team_id: TEAM, state: item.state, code: "acme-code" })).toMatchObject({ ok: true });
      return w.call(ME, "github_installations.link", { team_id: TEAM, state: item.state, installation_id: 1001, repository_ids });
    };
    expect(await w.apply(id, 0, project)).toEqual(refusal(409, "repository_not_allowed"));
    expect(await connect([1])).toMatchObject({ ok: true });
    expect(await w.apply(id, 0, project)).toEqual(refusal(409, "repository_not_allowed"));
    // 本人の読めないリポジトリは、選んでも許されない
    expect(await connect([1, 3])).toEqual(refusal(409, "github_repository_not_readable"));
    expect(await connect([1, 2])).toMatchObject({ ok: true });
    expect(await w.apply(id, 0, project)).toMatchObject({ ok: true, item: { index: 0, team_id: TEAM } });
  });
});

describe("今あるプロジェクトにリポジトリを足す案（#3492）", () => {
  const ADD: SettingChange = { kind: "repository_add", project_id: PRJ, github_repo: "acme/new-site" };
  const repositories = async (w: ReturnType<typeof setup>) => (await w.read(ME, "repositories.list", { project_id: PRJ })).items.map((one) => one["github_repo"]);

  it("案を書いても何も変わらず、本人が確定すると、サブのリポジトリとして足される", async () => {
    const w = setup();
    const before = settingsOf(w);
    const id = await w.planned(ADD);
    expect(settingsOf(w)).toBe(before);
    expect((await w.list()).items[0]!["changes"]).toEqual([{ change: ADD, before: {}, names: { team: null, project: "acme-web", machine: null }, state: "open" }]);
    expect(await w.apply(id, 0, ADD)).toMatchObject({ ok: true, item: { plan_id: id, index: 0, project_id: PRJ, repo_id: expect.stringMatching(/^repo_/) } });
    expect((await w.read(ME, "repositories.list", { project_id: PRJ })).items).toContainEqual(expect.objectContaining({ github_repo: "acme/new-site", primary: false }));
  });

  it("本人のほかと、カードに出したものと違う中身では確定できず、何も変わらない", async () => {
    const w = setup();
    const id = await w.planned(ADD);
    const before = settingsOf(w);
    const applyAs = (principal: Parameters<typeof w.call>[0], change: object) => w.call(principal, "setting_plans.apply", { plan_id: id, index: 0, change });
    expect(await applyAs(human(MEMBER), ADD)).toEqual(NOT_FOUND);
    expect(await applyAs(delegation(OWNER), ADD)).toMatchObject({ status: 403, reason: "human_only" });
    expect(await applyAs(ME, { ...ADD, github_repo: "acme/docs" })).toEqual(refusal(409, "state_mismatch"));
    expect(settingsOf(w)).toBe(before);
  });

  it("GitHub App から見えないリポジトリの案も受け、許すまでは確定を断る", async () => {
    const w = setup({ linked: false });
    const id = await w.planned(ADD);
    expect(await w.apply(id, 0, ADD)).toEqual(refusal(409, "repository_not_allowed"));
    expect(await repositories(w)).not.toContain("acme/new-site");
  });

  it("本人が変えられないプロジェクトと、登録済みのリポジトリの案は、理由を付けて断る", async () => {
    const w = setup();
    const refused = (reason: string) => ({ result: "refused", reason, index: 0 });
    expect(await w.plan({ ...ADD, project_id: OTHER_PRJ })).toEqual(refused("not_found"));
    expect(await w.plan({ ...ADD, github_repo: "acme/web" })).toEqual(refused("repository_already_added"));
    w.seat(TEAM, OWNER, "member");
    expect(await w.plan(ADD)).toEqual(refused("role_insufficient"));
    expect((await w.list()).items).toEqual([]);
  });
});

describe("セッションの最初の文", () => {
  it("会話ができたら、始めたときの文と 1 文字も違わずに、並んだハートビートでも 1 回だけ送る。文は操作の記録とログに出さない", async () => {
    // 前後の空白・改行・タブ・絵文字も、送るまで変えない
    const message = "  1 行目\n\n\t- 2 行目 😀 \\n \"引用\"\n/clear \n";
    const w = setup();
    w.machine(MCH, OWNER, { containers: "ready" });
    const started = () => (w.table.rows("local") as Record<string, unknown>[]).filter((row) => String(row["sk"]).startsWith("CONTAINER#") && row["session_id"] !== SES);
    const beat = () => firstMessagesHeartbeat(w.machineDb, { machineId: MCH, userId: OWNER }, { clock: w.clock, audit: (targetIds) => w.audit({ operation: "local_inputs.create", targetIds }) });
    const inputs = async () => (await readInputs(w.db, MCH, w.now.ms)).map(({ container_id, session_id, answers, question_id, state, origin, command }) => ({ container_id, session_id, answers, question_id, state, origin, command }));
    const converse = (container_id: string, state?: LocalSessionRow["state"]) =>
      w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id, session_id: "organizer-2", name: "", role: "organizer", started_at: at(T0), files: {}, next_seq: 1, expire_at: T0 / 1000 + 86_400, ...(state === undefined ? {} : { state }) } as LocalSessionRow));

    expect(await w.call(ME, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", name: "直し", first_message: message })).toMatchObject({ ok: true });
    const session_id = String(started()[0]!["session_id"]);
    // 準備の間と、会話ができる前は送らない
    await beat();
    await sessionReportsCreate(w.db, MCH, [{ session_id, generation: 1, kind: "running" }] as never, w.now.ms);
    await beat();
    converse(session_id, { kind: "ended", at: at(T0) });
    await beat();
    expect(await inputs()).toEqual([]);
    converse(session_id);
    await Promise.all([beat(), beat()]);
    await beat();
    expect(await inputs()).toEqual([{ container_id: session_id, session_id: "organizer-2", answers: [message], question_id: null, state: "pending", origin: undefined, command: undefined }]);
    expect(started()[0]).not.toHaveProperty("first_message");
    expect(w.audits().filter((row) => row["operation"] === "local_inputs.create")).toHaveLength(1);
    expect(JSON.stringify([w.audits(), w.logs])).not.toMatch(/2 行目/);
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

  it("マシンの経路には、確定が無い。AI が直に変える設定と、人に限ったままの操作の種類を書いた案は、形で断る", async () => {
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
    const refused = await post("/v1/machine/setting_plans/create", body({ ...CREATE, name: SECRET }));
    expect([refused.statusCode, bodyOf(refused)["result"]]).toEqual([200, { result: "refused", reason: "not_found", index: null }]);
    // 知らない欄の名前が秘密の形でも、形の誤りになるだけで、名前は出ない
    expect((await post("/v1/machine/setting_plans/create", body({ ...CREATE, [SECRET]: "x" }))).statusCode).toBe(400);
    // 経路のログには変更の種類だけが出て、値は、ログにも行にも操作の記録にも出ない
    expect(logs.join("\n")).toContain("project_create");
    expect(JSON.stringify([logs, refused, e.table.rows("local"), e.table.rows("audit")])).not.toContain(SECRET);
    for (const path of ["/v1/machine/setting_plans/apply", "/v1/setting_plans/apply", "/v1/machine/github_requests/answer", "/v1/machine/projects/create", "/v1/machine/session_containers/create", "/v1/machine/github_installations/start", "/v1/machine/github_installations/verify", "/v1/machine/github_installations/link"]) expect((await post(path, body(INVITE))).statusCode, path).toBe(404);
    // チーム・プロジェクトの名前・アカウント・PC の設定・セッションの開始は、AI がミッションの証明で直に変える。席・招待の取り消し・PC の登録・シークレットの値と、PC から転送の案。形の違う移しも断る
    const kinds = [
      { kind: "team_create", name: "x" },
      { kind: "team_rename", team_id: TEAM, name: "x" },
      { kind: "project_rename", project_id: PRJ, name: "x" },
      { kind: "account", color_theme: "dark-modern" },
      { kind: "machine_team", machine_id: MCH, team_id: TEAM, use: "on" },
      { kind: "machine_concurrency", machine_id: MCH, container: 4, machine: null },
      // 開発のセッションの案も、始める PC を選べない
      { kind: "session_create", project_id: PRJ, machine_id: MCH, repository: "acme/web", name: "直し", first_message: "表示を直してください。" },
      { kind: "project_create", team_change: 0, name: "x", primary_repository: "acme/new-site" },
      { kind: "project_transfer", project_id: PRJ, team_id: TEAM },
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

describe("秘密の値", () => {
  it.each([["秘密の形の値", SECRET], ["ふつうの名前", "acme-sales"]])("%s を書いた案を受けて確定でき、操作の記録とログには出さない（#2823）", async (_label, name) => {
    const w = setup();
    const change = { ...CREATE, name };
    const id = await w.planned(change);
    expect((await w.list()).items).toMatchObject([{ plan_id: id, changes: [{ change: { name } }] }]);
    expect(await w.apply(id, 0, change)).toMatchObject({ ok: true });
    expect(w.audits()).not.toEqual([]);
    expect(JSON.stringify([w.audits(), w.logs])).not.toContain(name);
  });
});

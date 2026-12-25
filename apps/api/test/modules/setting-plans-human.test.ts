import { connectionCodec, machineCountCodec, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import type { SessionSettingChange as SettingChange, SettingPlanChange } from "@nd-factory/contracts/rows/local/setting-proposals";
import { githubInstallationCodec, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { teamCodec } from "@nd-factory/contracts/rows/teams";
import { loginCodec, userCodec } from "@nd-factory/contracts/rows/users";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { sessionContainersHandlers } from "../../src/modules/local/containers.ts";
import { settingPlansCreate } from "../../src/modules/local/setting-plans.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { machinesDeleteHandler } from "../../src/modules/machines/registry.ts";
import { createOperate } from "../../src/modules/operate.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";
import { createProjectsOfTeams } from "../../src/modules/projects/rows.ts";
import { releaseSeatsOf } from "../../src/modules/teams/delete.ts";
import { createTeamHandlers } from "../../src/modules/teams/index.ts";
import { usersDeleteHandler } from "../../src/modules/users/delete.ts";
import { usersUpdateHandler } from "../../src/modules/users/profile.ts";
import { human, id, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OTHER_PRJ, OTHER_TEAM, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";
import { issued } from "./mission-world.ts";

// 割り当てと見られる範囲を変える操作（K6）と、消すと戻せない操作（K7）の、設定の案と確定（docs/nd-factory/mission-freedom.md の「人に限る操作を 1 つずつ見た結果」）

const ME = human(OWNER);
const at = (ms: number) => new Date(ms).toISOString();
const MISMATCH = refusal(409, "state_mismatch");
// 本人が持つほかの 2 つのチーム。空のチームと、ndf-home を持つ 1 人だけのチーム
const [EMPTY, SOLO] = [id("team", 3), id("team", 4)];
const HOME = id("prj", 4);
const HOME_REPO = id("repo", 9);
const OLD_SES = `ses_${uuid(0x52)}` as const;
const UNSAVED = { changes: 2, commits: 1, stashes: 0, unknown: false };

const repositories = ["acme/new-site", "acme/shared", "acme/ndf-home", "acme/home-next"].map((name, k) => ({ repository_id: k + 1, name, private: true }));
const app = { installation: async () => ({ account: "acme", suspended: false, repositories }) } as unknown as GithubApp;

const setup = () => {
  // 外への働きかけ（サインインの利用者の削除・接続の切断）
  const outside: string[] = [];
  const cognito = {
    getUser: async () => ({ sub: `sub-${OWNER}`, identities: [], email: null, emailVerified: false }) as never,
    globalSignOut: async () => {},
    deleteUser: async (username: string) => void outside.push(username),
  };
  const connections = { post: async () => {}, delete: async (connection: string) => void outside.push(connection) } as never;
  const w = world({ github: app, cognito, connections });
  w.session({ consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } });
  const team = (team_id: typeof TEAM, name: string, over: object = {}) => {
    w.table.seed("teams", writeRow(teamCodec, { schema_version: 1, version: 1, incarnation: INC, team_id, name, plan: "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: at(T0), ...over }));
    w.seat(team_id, OWNER, "owner");
  };
  team(EMPTY, "acme-lab");
  team(SOLO, "home", { solo: true });
  for (const team_id of [TEAM, SOLO]) w.table.seed("projects", writeRow(githubInstallationCodec, { schema_version: 1, version: 1, incarnation: INC, team_id, user_id: OWNER, installation_id: 1001, repository_ids: repositories.map((one) => one.repository_id), linked_at: at(T0) }));
  const ndfHome = () => {
    w.project(HOME, SOLO, { name: "ndf-home" });
    w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: HOME_REPO, project_id: HOME, github_repo: "acme/ndf-home", installation_id: 1001, primary: true, added_at: at(T0) }));
    w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", created_at: at(T0), work_project_id: HOME }));
  };
  const oldSession = (over: Partial<SessionContainerRow> = {}) => w.session({ session_id: OLD_SES, name: "古い作業", state: "stopped", unsaved: UNSAVED, ...over });

  // マシンの API の関数。許した表だけに触れ、GitHub App の値と Cognito を持たない
  const machineDb = grantedDb(w.db);
  const handlers = {
    ...createTeamHandlers({ clock: w.clock, projectsOf: async (db, teamId) => (await createProjectsOfTeams(db)([teamId])).length }),
    ...createProjectHandlers({ github: null, visibleProjects: async () => [PRJ, HOME], isPrivateRepository: async () => true, clock: w.clock, webOrigin: "https://app.example.com" }),
    ...sessionContainersHandlers({}),
    "users.update": usersUpdateHandler({} as never),
    "machines.delete": machinesDeleteHandler({ connections }),
    "users.delete": usersDeleteHandler({ cognito, releaseSeats: releaseSeatsOf } as never),
  };
  const operate = createOperate({ scope: createApiScope(machineDb), handlers: () => handlers });
  const audit = (more: object) => machineAuditItem({ clock: w.clock }, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "machine.setting_plans.create", status: 200, reasons: [], outcome: "ok", targetIds: {}, ...more });
  const plan = (...changes: SettingChange[]) => settingPlansCreate({ operate }, machineDb, w.clock, { machine_id: MCH, user_id: OWNER }, { session_id: SES, changes }, audit, false);
  const planned = async (...changes: SettingChange[]): Promise<string> => {
    const result = await plan(...changes);
    if (result.result !== "planned") throw new Error(JSON.stringify(result));
    return result.plan_id;
  };
  const list = (principal = ME) => w.read(principal, "setting_plans.list", { machine_id: MCH, session_id: SES });
  const listed = async () => (await list()).items[0]!["changes"] as SettingPlanChange[];
  const apply = (plan_id: string, change: object, principal = ME, index = 0) => w.call(principal, "setting_plans.apply", { plan_id, index, change });
  // 案の行を除く、設定に関わる行の全部
  const rows = () => JSON.stringify([...(["teams", "projects", "users"] as const).map((table) => w.table.rows(table)), w.table.rows("local").filter((row) => !String(row["sk"]).startsWith("SETTING_PLAN#"))]);
  const project = (project_id: string) => w.table.row("projects", { pk: `PROJECT#${project_id}`, sk: "PROJECT" }) as Record<string, unknown>;
  const user = () => w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }) as Record<string, unknown>;
  return { ...w, outside, ndfHome, oldSession, plan, planned, list, listed, apply, rows, projectRow: project, user };
};
type World = ReturnType<typeof setup>;

const INCOMING = `trf_${uuid(0x60)}` as const;
/** ほかのチームから TEAM へ届いた移し */
const incoming = (w: World) => w.project(OTHER_PRJ, OTHER_TEAM, { name: "acme-api", transfer_in_progress: INCOMING, transfer_pending: "1", transfer_to_team_id: TEAM, transfer: { confirmed_by: MEMBER, created_at: at(T0) } } as never);
const incomingRepository = (w: World) => w.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 8), project_id: OTHER_PRJ, github_repo: "acme/service", installation_id: 1001, primary: true, added_at: at(T0) }));

const LEAVE: SettingChange = { kind: "account_delete" };
/** 退会できる本人。ほかに持ち主のいないチームが無く、サインインの利用者がある */
const leavable = (w: World) => {
  for (const team of [TEAM, EMPTY, SOLO]) w.seat(team, MEMBER, "owner");
  w.table.seed("users", writeRow(loginCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, idp: "google", subject: OWNER, cognito_sub: `sub-${OWNER}`, bound_auth_time: at(T0), linked_at: at(T0), email_verified: true }));
};
const REMOVE_PC: SettingChange = { kind: "machine_delete", machine_id: MCH2, removal_kind: "no_longer_used" };
/** つながっている PC */
const connected = (w: World) => {
  w.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH2, connection_id: "acme-connection", connected_at: at(T0), expire_at: T0 / 1000 + 86_400 }));
  w.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, active: 2 }));
};

type Case = { readonly operation: string; readonly change: SettingChange; readonly before?: object; readonly names: object; readonly given?: (w: World) => void; readonly check: (w: World) => unknown | Promise<unknown> };
// 設計の「案まで作り、本人が確定」の全部。K6 の 9 個と K7 の 4 個
const PLANNED = [
  ["projects.create", "project_transfers.create", "project_transfers.accept", "projects.archive", "invitations.create", "shared_document_places.update", "work_repositories.create", "work_repositories.update", "work_repositories.delete"],
  ["users.delete", "teams.delete", "machines.delete", "session_containers.delete"],
].flat();
const CASES: readonly Case[] = [
  {
    operation: "projects.create",
    change: { kind: "project_create", team_id: TEAM, name: "新しいサイト", primary_repository: "acme/new-site" },
    names: { team: "acme" },
    check: (w) => expect(w.table.rows("projects")).toContainEqual(expect.objectContaining({ sk: "PROJECT", name: "新しいサイト", current_team_id: TEAM })),
  },
  {
    operation: "project_transfers.create",
    change: { kind: "project_transfer", project_id: PRJ, to_team_id: EMPTY },
    before: { name: "acme-web" },
    names: { project: "acme-web", team: "acme-lab" },
    given: (w) => w.session({ state: "stopped", session_id: OLD_SES }),
    check: (w) => expect(w.projectRow(PRJ)).toMatchObject({ transfer_to_team_id: EMPTY, current_team_id: TEAM }),
  },
  {
    operation: "project_transfers.accept",
    change: { kind: "project_transfer_accept", transfer_id: INCOMING, team_id: TEAM },
    before: { name: "acme-api" },
    names: { project: "acme-api", team: "acme" },
    given: (w) => {
      incoming(w);
      incomingRepository(w);
    },
    check: (w) => expect(w.projectRow(OTHER_PRJ)).toMatchObject({ current_team_id: TEAM }),
  },
  {
    operation: "projects.archive",
    change: { kind: "project_archive", project_id: PRJ },
    before: { name: "acme-web" },
    names: { project: "acme-web" },
    // 案を出すミッションのセッションは、ndf-home のプロジェクトで動く
    given: (w) => {
      w.ndfHome();
      w.session({ project_id: HOME, team_id: SOLO, consultation: { theme_id: `thm_${uuid(0x71)}`, web: false, mission: true } });
    },
    check: (w) => expect(w.projectRow(PRJ)).not.toHaveProperty("current_team_id"),
  },
  {
    operation: "invitations.create",
    change: { kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" },
    names: { team: "acme" },
    check: async (w) => expect((await w.read(ME, "invitations.list", { team_id: TEAM })).items).toEqual([expect.objectContaining({ email: "ops@example.com", role: "member", state: "pending" })]),
  },
  {
    operation: "shared_document_places.update",
    change: { kind: "shared_document_place", project_id: PRJ, github_repo: "acme/shared" },
    before: { github_repo: null },
    names: { project: "acme-web" },
    check: (w) => expect(w.projectRow(PRJ)["shared_documents"]).toEqual({ github_repo: "acme/shared", installation_id: 1001 }),
  },
  {
    operation: "work_repositories.create",
    change: { kind: "work_repository_create", team_id: SOLO, github_repo: "acme/ndf-home" },
    names: { team: "home" },
    check: (w) => expect(w.projectRow(String(w.user()["work_project_id"]))).toMatchObject({ current_team_id: SOLO }),
  },
  {
    operation: "work_repositories.update",
    change: { kind: "work_repository_update", project_id: HOME, github_repo: "acme/home-next" },
    before: { github_repo: "acme/ndf-home" },
    names: { project: "ndf-home" },
    given: (w) => w.ndfHome(),
    check: (w) => {
      expect(w.projectRow(HOME)).not.toHaveProperty("current_team_id");
      expect(w.user()["work_project_id"]).not.toBe(HOME);
    },
  },
  {
    operation: "work_repositories.delete",
    change: { kind: "work_repository_delete", project_id: HOME },
    before: { github_repo: "acme/ndf-home" },
    names: { project: "ndf-home" },
    given: (w) => w.ndfHome(),
    check: (w) => expect(w.projectRow(HOME)).not.toHaveProperty("current_team_id"),
  },
  {
    operation: "users.delete",
    change: LEAVE,
    before: { display_name: "acme-dev" },
    names: {},
    // ほかに持ち主のいないチームがあると退会できない
    given: leavable,
    check: (w) => {
      expect(w.user()).toBeUndefined();
      expect(w.table.row("teams", { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` })).toBeUndefined();
    },
  },
  {
    operation: "teams.delete",
    change: { kind: "team_delete", team_id: EMPTY },
    before: { name: "acme-lab" },
    names: { team: "acme-lab" },
    check: (w) => expect(w.table.row("teams", { pk: `TEAM#${EMPTY}`, sk: "TEAM" })).toBeUndefined(),
  },
  {
    operation: "machines.delete",
    change: REMOVE_PC,
    before: { name: "acme-pc" },
    names: { machine: "acme-pc" },
    // つながっている PC。案を受けただけでは、接続を切らない
    given: connected,
    check: (w) => expect(w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH2}` })).toMatchObject({ state: "deleted", removal_kind: "no_longer_used" }),
  },
  {
    operation: "session_containers.delete",
    change: { kind: "session_delete", machine_id: MCH, session_id: OLD_SES },
    before: { unsaved: UNSAVED },
    names: { machine: "acme-pc", session: "古い作業" },
    given: (w) => w.oldSession(),
    // 本人が読んだ未保存の変更の数を、確かめたものとして渡す
    check: (w) => expect(w.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${OLD_SES}` })).toMatchObject({ state: "deleting", instruction: "delete", confirmed: UNSAVED }),
  },
];

describe("人が確定する操作（K6 と K7）の案", () => {
  it("設計で案にする操作の全部に、案の種類がある", () => {
    expect(CASES.map(({ operation }) => operation)).toEqual(PLANNED);
  });

  it.each(CASES.map((one) => [one.change.kind, one] as const))("%s は、案を受けても、本人が確定するまで何も変わらず、確定すると変わる", async (_kind, { operation, change, before = {}, names, given, check }) => {
    const w = setup();
    given?.(w);
    const ai = await issued(w);
    const rows = w.rows();
    const plan = await w.planned(change);
    expect(await w.listed()).toEqual([{ change, before, names: { team: null, project: null, machine: null, ...names }, state: "open" }]);
    // AI は、発行した証明で案を読めるが、元の操作を直に呼ぶことも、確定することもできない
    expect((await ai("setting_plans.list", { machine_id: MCH, session_id: SES })).items).toMatchObject([{ plan_id: plan, changes: [{ change, state: "open" }] }]);
    const { kind: _kindOf, ...target } = change;
    for (const answer of [await ai(operation, target), await ai("setting_plans.apply", { plan_id: plan, index: 0, change })]) expect(answer).toMatchObject({ status: 403, reason: "human_only", url: expect.stringContaining("https://app.example.com/") });
    expect(w.rows()).toBe(rows);
    expect(w.outside).toEqual([]);

    expect(await w.apply(plan, change)).toMatchObject({ ok: true, item: { plan_id: plan, index: 0 } });
    await check(w);
    // サインインの利用者を消すのは退会の確定だけで、接続を切るのは PC の登録の解除の確定だけ
    expect(w.outside).toEqual(change === LEAVE ? [`google_${OWNER}`] : change === REMOVE_PC ? ["acme-connection"] : []);
  });

  it.each<[SettingChange, object]>([
    [{ kind: "project_transfer", project_id: PRJ, to_team_id: EMPTY }, { to_team_id: SOLO }],
    [{ kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" }, { role: "owner" }],
    [{ kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" }, { email: "dev@example.com" }],
    [{ kind: "shared_document_place", project_id: PRJ, github_repo: "acme/shared" }, { github_repo: null }],
    [{ kind: "machine_delete", machine_id: MCH2, removal_kind: "no_longer_used" }, { removal_kind: "compromised" }],
    [{ kind: "session_delete", machine_id: MCH, session_id: OLD_SES }, { session_id: SES }],
  ])("カードに出したものと違う中身では確定しない: %o", async (change, over) => {
    const w = setup();
    w.oldSession();
    const plan = await w.planned(change);
    const rows = w.rows();
    expect(await w.apply(plan, { ...change, ...over })).toEqual(MISMATCH);
    expect(w.rows()).toBe(rows);
  });

  it("案の後に、呼び名か未保存の変更の数が変わっていれば、消さない", async () => {
    const w = setup();
    w.oldSession();
    const remove: SettingChange = { kind: "session_delete", machine_id: MCH, session_id: OLD_SES };
    const plan = await w.planned(remove);
    w.oldSession({ unsaved: { ...UNSAVED, commits: 5 } });
    expect(await w.apply(plan, remove)).toEqual(MISMATCH);
    const team: SettingChange = { kind: "team_delete", team_id: EMPTY };
    const second = await w.planned(team);
    expect(await w.call(ME, "teams.update", { team_id: EMPTY, name: "acme-research", version: 1 }, false)).toMatchObject({ ok: true });
    expect(await w.apply(second, team)).toEqual(MISMATCH);
    expect(w.table.row("teams", { pk: `TEAM#${EMPTY}`, sk: "TEAM" })).toBeDefined();
  });

  it("案の後に表示名が変わっていれば、退会を断り、サインインの利用者を消さない（#2534）", async () => {
    const w = setup();
    leavable(w);
    const plan = await w.planned(LEAVE);
    expect(await w.call(ME, "users.update", { display_name: "acme-owner", locale: "ja", time_zone: "UTC", version: w.user()["version"] }, false)).toMatchObject({ ok: true });
    const rows = w.rows();
    expect(await w.apply(plan, LEAVE)).toEqual(MISMATCH);
    expect(w.outside).toEqual([]);
    expect(w.rows()).toBe(rows);
  });

  it("案の後に PC の名前が変わっていれば、登録の解除を断り、接続を切らない（#2534）", async () => {
    const w = setup();
    connected(w);
    const plan = await w.planned(REMOVE_PC);
    const key = { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH2}` };
    w.table.seed("local", { ...w.table.row("local", key)!, name: "acme-laptop" });
    const rows = w.rows();
    expect(await w.apply(plan, REMOVE_PC)).toEqual(MISMATCH);
    expect(w.outside).toEqual([]);
    expect(w.rows()).toBe(rows);
  });

  it("表示名の変更と退会を並べた案は、どちらも確定できる（#2534）", async () => {
    const w = setup();
    leavable(w);
    const rename: SettingChange = { kind: "account", display_name: "acme-owner" };
    const plan = await w.planned(rename, LEAVE);
    expect(await w.apply(plan, rename)).toMatchObject({ ok: true });
    // カードも、新しい表示名で退会を出す
    expect((await w.listed())[1]).toMatchObject({ change: LEAVE, before: { display_name: "acme-owner" }, state: "open" });
    expect(await w.apply(plan, LEAVE, ME, 1)).toMatchObject({ ok: true });
    expect(w.user()).toBeUndefined();
    expect(w.outside).toEqual([`google_${OWNER}`]);
  });

  it("同じ案の表示名の変更を確定した後に、ほかで表示名が変わっていれば、退会を断る（#2534）", async () => {
    const w = setup();
    leavable(w);
    const rename: SettingChange = { kind: "account", display_name: "acme-owner" };
    const plan = await w.planned(rename, LEAVE);
    expect(await w.apply(plan, rename)).toMatchObject({ ok: true });
    expect(await w.call(ME, "users.update", { display_name: "acme-other", locale: "ja", time_zone: "UTC", version: w.user()["version"] }, false)).toMatchObject({ ok: true });
    expect(await w.apply(plan, LEAVE, ME, 1)).toEqual(MISMATCH);
    expect(w.outside).toEqual([]);
  });

  it.each<[SettingChange, SettingChange]>([
    [{ kind: "team_rename", team_id: EMPTY, name: "acme-research" }, { kind: "team_delete", team_id: EMPTY }],
    [{ kind: "project_rename", project_id: PRJ, name: "acme-shop" }, { kind: "project_transfer", project_id: PRJ, to_team_id: EMPTY }],
  ])("名前の変更と、同じ対象のほかの変更を並べた案も、直した名前でどちらも確定できる: %o", async (rename, next) => {
    const w = setup();
    const plan = await w.planned(rename, next);
    expect(await w.apply(plan, { ...rename, name: "acme-edited" })).toMatchObject({ ok: true });
    expect((await w.listed())[1]).toMatchObject({ before: { name: "acme-edited" }, names: { [rename.kind === "team_rename" ? "team" : "project"]: "acme-edited" } });
    expect(await w.apply(plan, next, ME, 1)).toMatchObject({ ok: true });
  });

  it("案の後に見えなくなったチームは、名前が変わっていても、無いものと同じに断る（I2）", async () => {
    const w = setup();
    const change: SettingChange = { kind: "team_delete", team_id: EMPTY };
    const plan = await w.planned(change);
    w.table.seed("teams", { ...w.table.row("teams", { pk: `TEAM#${EMPTY}`, sk: "TEAM" })!, name: "acme-research" });
    await w.unseat(EMPTY, OWNER);
    expect(await w.apply(plan, change)).toEqual(refusal(404, "not_found"));
  });

  it("本人がフロントでできない変更は、同じ理由で受けない。ほかの人のものは、無いものと同じに断る（I2・I46）", async () => {
    const w = setup();
    w.ndfHome();
    const cases: readonly [SettingChange, string][] = [
      [{ kind: "account_delete" }, "last_owner"],
      [{ kind: "team_delete", team_id: TEAM }, "team_has_projects"],
      [{ kind: "team_delete", team_id: OTHER_TEAM }, "not_found"],
      [{ kind: "project_archive", project_id: OTHER_PRJ }, "not_found"],
      [{ kind: "project_archive", project_id: PRJ }, "sessions_not_stopped"],
      [{ kind: "project_transfer", project_id: PRJ, to_team_id: OTHER_TEAM }, "not_found"],
      [{ kind: "project_transfer_accept", transfer_id: INCOMING, team_id: TEAM }, "not_found"],
      [{ kind: "invitation_create", team_id: SOLO, email: "ops@example.com", role: "member" }, "team_solo"],
      [{ kind: "machine_delete", machine_id: MEMBER_MCH, removal_kind: "compromised" }, "not_found"],
      [{ kind: "session_delete", machine_id: MCH, session_id: OLD_SES }, "not_found"],
      [{ kind: "work_repository_create", team_id: SOLO, github_repo: "acme/home-next" }, "work_repository_exists"],
      [{ kind: "work_repository_update", project_id: PRJ, github_repo: "acme/home-next" }, "not_found"],
      [{ kind: "shared_document_place", project_id: PRJ, github_repo: "acme/Web" }, "repository_in_project"],
    ];
    const rows = w.rows();
    for (const [change, reason] of cases) expect(await w.plan(change), change.kind).toEqual({ result: "refused", reason, index: 0 });
    expect(w.rows()).toBe(rows);
    expect(w.outside).toEqual([]);
  });

  it("登録できないリポジトリの案は受けるが、確定で断り、何も変えない", async () => {
    const w = setup();
    for (const change of [
      { kind: "shared_document_place", project_id: PRJ, github_repo: "acme/unknown" },
      { kind: "work_repository_create", team_id: SOLO, github_repo: "acme/unknown" },
    ] satisfies SettingChange[]) {
      const plan = await w.planned(change);
      const rows = w.rows();
      expect(await w.apply(plan, change), change.kind).toEqual(refusal(409, "repository_not_allowed"));
      expect(w.rows()).toBe(rows);
    }
  });
});

describe("ミッションの証明", () => {
  it("本人と同じ案を読める。ほかの人のミッションの証明には、在ることも見せない", async () => {
    const w = setup();
    await w.planned({ kind: "team_delete", team_id: EMPTY });
    const own = await w.list();
    expect(own.items).toHaveLength(1);
    expect(await w.list(mission(OWNER))).toEqual(own);
    expect(await w.read(mission(OWNER), "setting_plans.list", {})).toEqual(await w.read(ME, "setting_plans.list", {}));
    expect(await w.list(mission(MEMBER))).toEqual(refusal(404, "not_found"));
  });

  it.each([
    ["setting_plans.apply", (plan_id: string) => ({ plan_id, index: 0, change: { kind: "team_delete", team_id: EMPTY } })],
    ["setting_plans.import", () => ({ commit: "a".repeat(40), items: [{ file: "account", index: 0 }] })],
    ["setting_plans.revert", (plan_id: string) => ({ plan_id })],
  ])("%s は 403 で、案は確定を待つまま残る", async (operation, itemOf) => {
    const w = setup();
    const plan = await w.planned({ kind: "team_delete", team_id: EMPTY });
    const rows = w.rows();
    expect(await w.call(mission(OWNER), operation, itemOf(plan))).toMatchObject({ status: 403, reason: "human_only" });
    expect((await w.listed()).map(({ state }) => state)).toEqual(["open"]);
    expect(w.rows()).toBe(rows);
  });
});

import type { LaneInstructionResult, LaneRun, LaneRunItem } from "@nd-factory/contracts/machine-endpoint";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type LaneHost, machineCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { projectCodec, type ProjectRow, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import type { LaneRow } from "@nd-factory/contracts/rows/sprints";
import { seatCodec, teamCodec, usageMonthCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec, userCodec } from "@nd-factory/contracts/rows/users";
import type { AuthSetup, Principal } from "@nd-factory/core/auth";
import { visibleProjectIds } from "@nd-factory/core/authorize";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import type * as ContractsData from "@nd-factory/contracts/data";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it, vi } from "vitest";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import type { GithubApp, GithubIssue } from "../../src/modules/projects/github-app.ts";
import { createSprintHandlers, failMachineLanes, laneMachineRoutes } from "../../src/modules/sprints/index.ts";
import { hasCycle, LOST_MS, sprintStateOf, UNCLAIMED_MS } from "../../src/modules/sprints/state.ts";
import { bodyOf, machineRowNow, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";

// 同時に動くレーンが 1 本までのプランを足す（今の表は上限なしの 1 行だけ）
vi.mock("@nd-factory/contracts/data", async (original) => {
  const data = await original<typeof ContractsData>();
  return { ...data, PLANS: [...data.PLANS, { ...data.PLANS[0], name: "one_lane", concurrency: 1 }] };
});

// 振り分け（認可・確定）と本物のハンドラーとマシン側の部品を、偽の表の上で動かす。索引は本体の行から生で引く

const T0 = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
const id = <K extends "usr" | "team" | "prj" | "mch" | "repo">(kind: K, n: number) => `${kind}_${uuid(n)}` as Id<K>;
const [OWNER, MEMBER, OUTSIDER] = [id("usr", 1), id("usr", 2), id("usr", 3)];
const [TEAM, OTHER_TEAM] = [id("team", 1), id("team", 2)];
const [PRJ, OTHER_PRJ, NO_PRJ] = [id("prj", 1), id("prj", 2), id("prj", 0xdead)];
const [MCH, MCH2, MEMBER_MCH] = [id("mch", 1), id("mch", 2), id("mch", 3)];
const NO_SPRINT = `spr_${uuid(0xdead)}`;
const REPOS = ["acme/Web", "acme/api", "acme/docs"];

const human = (userId: Id<"usr">): Principal => ({ kind: "human", userId, cognitoSub: `sub-${userId}`, sessionId: "session-1", boundAuthTime: AT, authTime: 1 });
const delegation = (userId: Id<"usr">): Principal => ({ kind: "delegation", userId, delegationId: `dlg_${uuid(9)}` as Id<"dlg">, scope: { projectIds: [PRJ], operations: "manage" }, clientName: "acme-agent" });

type Result = { ok: boolean; status?: number; reason?: string; item: Record<string, unknown>; items: Record<string, unknown>[]; next_cursor: string | null };
type LaneView = { lane_id: string; repository: string; state: string; phase: string | null; after: string[]; issues: Record<string, unknown>[]; stop_reason: string | null; status_unreadable: boolean; offline_since: string | null; can_resume: boolean; version: number };

const HOST: LaneHost = { repositories: REPOS.map((repository) => ({ repository, concurrency: null })), lane_limit: 2, ndf_usable: true, tmux_usable: true };

const issue = (number: number, over: Partial<GithubIssue> = {}): GithubIssue => ({ number, title: `課題 ${number}`, url: `https://github.com/acme/web/issues/${number}`, author: "acme-dev", milestone: null, updated_at: AT, ...over });

type FakeIssues = Record<string, readonly GithubIssue[] | "unreadable">;
const fakeIssuesApp = (issues: FakeIssues): Pick<GithubApp, "openIssues" | "openIssue"> => ({
  async openIssues(_installation, repository, after) {
    const all = issues[repository] ?? [];
    if (all === "unreadable") return all;
    const start = Number(after ?? 0);
    return { issues: all.slice(start, start + 100), next: start + 100 < all.length ? String(start + 100) : null };
  },
  async openIssue(_installation, repository, number) {
    const all = issues[repository] ?? [];
    return all === "unreadable" ? all : (all.find((i) => i.number === number) ?? null);
  },
});

function world(options: { plan?: string; host?: Partial<LaneHost>; issues?: FakeIssues } = {}) {
  const table = fakeTable();
  const now = { ms: T0 };
  const clock = createClock(() => now.ms);
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {});
  const KEYS: Record<string, string> = { "machine-lanes": "open_machine_id", "team-lanes": "open_team_id", "user-seats": "user_id", "team-projects": "current_team_id" };
  const db: Db = {
    ...table.db,
    async queryIndex(name, index, key) {
      const column = KEYS[index];
      return { items: table.rows(name).filter((r) => column === key.partition.column && r[column] === key.partition.value) as never, lastKey: null };
    },
  };

  for (const u of [OWNER, MEMBER, OUTSIDER]) {
    table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: u, login_count: 1, display_name: "acme-dev", created_at: AT }));
    table.seed("users", writeRow(cognitoSubjectCodec, { schema_version: 1, version: 1, incarnation: INC, cognito_sub: `sub-${u}`, cognito_username: `google_${u}`, idp: "google", subject: u, user_id: u, bound_auth_time: AT }));
  }
  for (const t of [TEAM, OTHER_TEAM]) table.seed("teams", writeRow(teamCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: t, name: "acme", plan: options.plan ?? "unlimited", currency: "JPY", default_place: "machine", default_inference: "managed", created_at: AT }));
  const seat = (team_id: string, user_id: string, role: "owner" | "member") => table.seed("teams", writeRow(seatCodec, { schema_version: 1, version: 1, incarnation: INC, team_id, user_id, role, added_at: AT } as never));
  seat(TEAM, OWNER, "owner");
  seat(TEAM, MEMBER, "member");
  seat(OTHER_TEAM, OUTSIDER, "owner");
  const project = (project_id: Id<"prj">, team: Id<"team">, over: Partial<ProjectRow> = {}) =>
    table.seed("projects", writeRow(projectCodec, { schema_version: 1, version: 1, incarnation: INC, project_id, name: "acme-web", current_team_id: team, progress_db_state: "none", progress_db_rotation_seq: 0, progress_db_rotation_pending: false, progress_db_rotation_attempts: 0, running_sprints: 0, gh_token_generation: 0, created_at: AT, ...over } as ProjectRow));
  project(PRJ, TEAM);
  project(OTHER_PRJ, OTHER_TEAM);
  REPOS.forEach((github_repo, k) => table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", k + 1), project_id: PRJ, github_repo, installation_id: 1001, primary: k === 0, added_at: AT })));

  const machine = (machine_id: Id<"mch">, user_id: Id<"usr"> = OWNER, over: Partial<MachineRow> = {}) =>
    table.seed("local", writeRow(machineCodec, { schema_version: 1, version: 1, incarnation: INC, user_id, machine_id, name: "acme-pc", fingerprint: "fp", token_sha256: { current: "a".repeat(64), retired: [] }, recent_jtis: [], state: "online", created_at: AT, last_heartbeat_at: new Date(now.ms).toISOString(), lane_host: { ...HOST, ...options.host }, ...over } as MachineRow));
  machine(MCH);
  machine(MCH2);
  machine(MEMBER_MCH, MEMBER);

  const scope = createApiScope(db);
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: createSprintHandlers({ github: options.issues === undefined ? null : (fakeIssuesApp(options.issues) as GithubApp), visibleProjects: (p) => visibleProjectIds(p, scope) }),
    scope,
    auth: {} as AuthSetup,
    db,
    clock,
    log,
  };
  let keys = 0x1000;
  const call = async (principal: Principal, operation: string, item: object, keyed = true): Promise<Result> => {
    const body = keyed ? { ...item, idempotency_key: uuid((keys += 1)) } : item;
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [body], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return (result.kind === "items" ? result.items[0] : result) as Result;
  };
  const read = (principal: Principal, operation: string, item: object) => call(principal, operation, item, false);

  const start = (item: object = {}, principal: Principal = human(OWNER)) => call(principal, "sprints.create", { project_id: PRJ, machine_id: MCH, issues: ["acme/web#12"], ...item });
  const started = async (item: object = {}): Promise<string> => {
    const result = await start(item);
    expect(result).toMatchObject({ ok: true });
    return result.item["sprint_id"] as string;
  };
  const lanes = async (sprint_id: string, principal = human(OWNER)): Promise<LaneView[]> => (await read(principal, "lanes.list", { project_ids: [PRJ], sprint_id })).items as unknown as LaneView[];
  const lane = async (sprint_id: string, repository = "acme/Web") => (await lanes(sprint_id)).find((l) => l.repository === repository) as LaneView;
  const sprint = async (sprint_id: string) => (await read(human(OWNER), "sprints.get", { sprint_id })).item;
  const events = async (sprint_id: string) => (await read(human(OWNER), "progress_events.list", { project_ids: [PRJ], sprint_id })).items.reverse();
  const slots = (scopeId: string) => Number(table.rows("sprints").find((r) => r["sk"] === "LANE_SLOTS" && r["scope"] === scopeId)?.["running"] ?? 0);
  const openSprints = () => table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" })?.["running_sprints"];

  // マシンのハートビート 1 回（要求の照合が済んだ後の部分）
  const heartbeat = (runs: readonly LaneRun[] = [], machineId: Id<"mch"> = MCH, owner: Id<"usr"> = OWNER) =>
    laneMachineRoutes.heartbeat(db, { machine: table.row("local", { pk: `USER#${owner}`, sk: `MACHINE#${machineId}` }) as unknown as MachineRow, runs, paused: false, nowMs: now.ms, log });
  const instructions = (machineId: Id<"mch"> = MCH) => laneMachineRoutes.instructions(db, machineId, now.ms, log);
  const report = (results: readonly LaneInstructionResult[], machineId: Id<"mch"> = MCH) => laneMachineRoutes.results(db, machineId, results, now.ms, log);
  const run = (laneId: string, items: readonly (Partial<LaneRunItem> & Pick<LaneRunItem, "issue" | "result">)[], over: Partial<LaneRun> = {}): LaneRun => ({
    lane_id: laneId as Id<"lane">,
    generation: 1,
    status_version: "1",
    items: items.map((i) => ({ step: null, pr: null, reason: null, unmet: [], usd: 0, updated_at: new Date(now.ms).toISOString(), ...i })),
    ...over,
  });
  // 割り当てて、起動できたと知らせるところまで進める
  const launch = async (sprintId: string, repository = "acme/Web"): Promise<string> => {
    await heartbeat();
    const { lane_id } = await lane(sprintId, repository);
    const instruction = (await instructions()).find((i) => i.lane_id === lane_id);
    expect(instruction).toBeDefined();
    expect(await report([{ lane_id: lane_id as Id<"lane">, generation: instruction?.generation ?? 0, state: "launched" }])).toEqual(["recorded"]);
    return lane_id;
  };
  return { table, db, log, now, call, read, start, started, lanes, lane, sprint, events, slots, openSprints, heartbeat, instructions, report, run, launch, machine, project };
}

const refusal = (status: number, reason: string) => ({ ok: false, status, reason });

describe("スプリントを始める（F8）", () => {
  it("1 回の確定でリポジトリごとのレーンを作り、マシンのハートビートで割り当てて指示を渡す", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#3", "acme/web#7"] });
    expect(await w.sprint(id)).toMatchObject({ state: "running", place: "machine", inference: null, issues: ["acme/Web#12", "acme/api#3", "acme/Web#7"], lanes: { finished: 0, failed: 0, total: 2 }, started_by_name: "acme-dev" });
    expect(w.openSprints()).toBe(1);
    const lanes = await w.lanes(id);
    expect(lanes.map((l) => [l.repository, l.state, l.issues.map((i) => i["issue"])]).sort()).toEqual([
      ["acme/Web", "waiting", ["acme/Web#12", "acme/Web#7"]],
      ["acme/api", "waiting", ["acme/api#3"]],
    ]);
    expect(await w.heartbeat()).toMatchObject({ has_lane_instructions: true });
    const instructions = await w.instructions();
    expect(instructions).toHaveLength(2);
    expect(instructions.find((i) => i.repository === "acme/Web")).toMatchObject({ kind: "start", generation: 1, issues: [12, 7] });
    // 結果を受けるまで、同じ指示を返す
    expect(await w.instructions()).toEqual(instructions);
  });

  it("始められない理由を返し、何も作らない", async () => {
    const w = world();
    expect(await w.start({ machine_id: MEMBER_MCH })).toMatchObject(refusal(403, "not_machine_owner"));
    expect(await w.start({ machine_id: id("mch", 0xdead) })).toMatchObject(refusal(403, "not_machine_owner"));
    w.machine(MCH2, OWNER, { state: "deleted" });
    expect(await w.start({ machine_id: MCH2 })).toMatchObject(refusal(403, "not_machine_owner"));
    for (const over of [{ state: "pending" }, { lane_host: undefined }, { lane_host: { ...HOST, ndf_usable: false } }, { lane_host: { ...HOST, tmux_usable: false } }] as Partial<MachineRow>[]) {
      w.machine(MCH2, OWNER, over);
      expect(await w.start({ machine_id: MCH2 })).toMatchObject(refusal(409, "ndf_unusable"));
    }
    w.machine(MCH2, OWNER, { lane_host: { ...HOST, repositories: [{ repository: "acme/api", concurrency: 1 }] } });
    expect(await w.start({ machine_id: MCH2 })).toMatchObject(refusal(409, "repo_not_allowed"));
    expect(await w.start({ issues: ["acme/elsewhere#1"] })).toMatchObject(refusal(409, "repo_not_in_project"));
    expect(await w.start({ issues: ["acme/web#1", "acme/Web#1"] })).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.start({}, delegation(OWNER))).toMatchObject(refusal(403, "human_only"));
    w.project(PRJ, TEAM, { transfer_in_progress: `trf_${uuid(5)}` as Id<"trf"> });
    expect(await w.start()).toMatchObject(refusal(409, "project_transfer_in_progress"));
    w.project(PRJ, TEAM, { progress_db_rotation_pending: true });
    expect(await w.start()).toMatchObject(refusal(409, "credential_rotation_in_progress"));
    expect(w.table.rows("sprints")).toEqual([]);
  });

  it("月の上限額に届いたチームでは始めない", async () => {
    const w = world({ plan: "one_lane" });
    const team = w.table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" });
    w.table.seed("teams", { ...team, monthly_cap: { amount_minor: 100, currency: "JPY" } });
    w.table.seed("teams", writeRow(usageMonthCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, month: "2026-12", used_amount_minor: 100, used_currency: "JPY" } as never));
    expect(await w.start()).toMatchObject(refusal(403, "monthly_cap_reached"));
  });

  it("前後の順が輪になるか、選んでいないリポジトリを指せば断る", async () => {
    const w = world();
    const issues = ["acme/web#1", "acme/api#2"];
    expect(await w.start({ issues, lanes: [{ repository: "acme/web", after: ["acme/api"] }, { repository: "acme/api", after: ["acme/web"] }] })).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.start({ issues, lanes: [{ repository: "acme/web", after: ["acme/docs"] }] })).toMatchObject(refusal(400, "item_invalid"));
    expect(hasCycle(new Map([["a", ["b"]], ["b", ["c"]], ["c", ["a"]]]))).toBe(true);
    expect(hasCycle(new Map([["a", ["b", "c"]], ["b", ["c"]], ["c", []]]))).toBe(false);
  });

  it("同じ課題のスプリントを同時に始めると 1 つだけ通り、ほかは issue_in_progress（I7）", async () => {
    const w = world();
    const results = await Promise.all([w.start(), w.start({ issues: ["acme/Web#12", "acme/api#1"] }), w.start({ machine_id: MCH2 })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([expect.objectContaining(refusal(409, "issue_in_progress")), expect.objectContaining(refusal(409, "issue_in_progress"))]);
    expect(w.openSprints()).toBe(1);
    expect(await w.start()).toMatchObject(refusal(409, "issue_in_progress"));
  });

  it("レーンが終われば、同じ課題でまた始められる", async () => {
    const w = world();
    const first = await w.started();
    expect(await w.call(human(OWNER), "sprints.cancel", { sprint_id: first, version: 1 })).toMatchObject({ ok: true, item: { state: "canceled" } });
    await w.started();
    expect(w.openSprints()).toBe(1);
  });
});

describe("割り当てと枠（#59）", () => {
  it("マシンの上限まで割り当て、終わったら枠を返して次を割り当てる", async () => {
    const w = world({ host: { lane_limit: 1 } });
    const first = await w.started();
    w.now.ms += 1000;
    const second = await w.started({ issues: ["acme/web#13"] });
    const laneId = await w.launch(first);
    await w.heartbeat();
    expect([(await w.lane(first)).state, (await w.lane(second)).state]).toEqual(["running", "waiting"]);
    expect([w.slots(MCH), w.slots(TEAM)]).toEqual([1, 1]);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }])]);
    expect([(await w.lane(first)).state, (await w.lane(second)).state]).toEqual(["finished", "assigned"]);
    expect([w.slots(MCH), w.slots(TEAM)]).toEqual([1, 1]);
  });

  it("ほかのマシンと同時に割り当てても、チームの上限を超えない", async () => {
    const w = world({ plan: "one_lane" });
    await w.started();
    await w.started({ machine_id: MCH2, issues: ["acme/web#13"] });
    await Promise.all([w.heartbeat(), w.heartbeat([], MCH2)]);
    expect(w.slots(TEAM)).toBe(1);
    expect(w.table.rows("sprints").filter((r) => r["state"] === "assigned")).toHaveLength(1);
  });

  it("返す処理が 2 回走っても、枠は減りすぎない", async () => {
    const w = world();
    const first = await w.started();
    await w.started({ issues: ["acme/api#1"] });
    const laneId = await w.launch(first);
    const done = [w.run(laneId, [{ issue: 12, result: "done" }])];
    expect(w.slots(TEAM)).toBe(2);
    await Promise.all([w.heartbeat(done), w.heartbeat(done)]);
    await w.heartbeat(done);
    expect([w.slots(MCH), w.slots(TEAM)]).toEqual([1, 1]);
    expect(w.openSprints()).toBe(1);
  });

  it("受け取られない割り当ては、ほかのマシンのハートビートでも枠を返して待ちへ戻る", async () => {
    const w = world({ plan: "one_lane" });
    const first = await w.started();
    const second = await w.started({ machine_id: MCH2, issues: ["acme/web#13"] });
    await w.heartbeat();
    w.now.ms += UNCLAIMED_MS;
    await w.heartbeat([], MCH2);
    expect([(await w.lane(first)).state, (await w.lane(second)).state]).toEqual(["waiting", "assigned"]);
    expect([w.slots(MCH), w.slots(MCH2), w.slots(TEAM)]).toEqual([0, 1, 1]);
    // 前の世代の指示の結果は、今の状態を変えない
    expect(await w.report([{ lane_id: (await w.lane(first)).lane_id as Id<"lane">, generation: 1, state: "launched" }])).toEqual(["closed"]);
  });

  it("割り当ての移しの間と、リポジトリの許しが消えた間は割り当てない", async () => {
    const w = world();
    const id = await w.started();
    w.project(PRJ, TEAM, { running_sprints: 1, transfer_in_progress: `trf_${uuid(5)}` as Id<"trf"> });
    await w.heartbeat();
    expect((await w.lane(id)).state).toBe("waiting");
    w.project(PRJ, TEAM, { running_sprints: 1 });
    w.machine(MCH, OWNER, { lane_host: { ...HOST, repositories: [] } });
    await w.heartbeat();
    expect((await w.lane(id)).state).toBe("waiting");
    w.machine(MCH);
    await w.heartbeat();
    expect((await w.lane(id)).state).toBe("assigned");
  });
});

describe("進みを受ける（I6・I7・I13）", () => {
  it("NDF の値を課題の状態に訳し、レーンとスプリントを数え直す", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/web#13"] });
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running", step: "実装", usd: 1.239 }])]);
    expect(await w.lane(id)).toMatchObject({ state: "running", phase: "実装", issues: [{ issue: "acme/Web#12", state: "running", usd: { amount_minor: 124, currency: "USD" } }, { state: "waiting" }] });
    expect(await w.sprint(id)).toMatchObject({ phase: "実装" });
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "waiting", step: "設計", pr: 80 }])]);
    expect(await w.lane(id)).toMatchObject({ state: "waiting_human", issues: [{ state: "waiting_human", pull_request: "https://github.com/acme/Web/pull/80" }, {}] });
    expect(await w.sprint(id)).toMatchObject({ state: "stopped" });
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 1, stopped: 0 });
    expect(w.slots(TEAM)).toBe(0);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }, { issue: 13, result: "partial", unmet: ["実機で確かめる"] }])]);
    expect(await w.lane(id)).toMatchObject({ state: "finished", issues: [{ state: "done", pull_request: "https://github.com/acme/Web/pull/80" }, { state: "partial", unmet: ["実機で確かめる"] }] });
    expect(await w.sprint(id)).toMatchObject({ state: "finished", lanes: { finished: 1, failed: 0, total: 1 }, ended_at: new Date(T0).toISOString(), end_reason: null });
    expect(w.openSprints()).toBe(0);
  });

  it("知らない result と status_version では状態を変えず、読めないことを示す（I6）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running" }])]);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "paused_by_moon", reason: "done. すべて完了した" }])]);
    expect(await w.lane(id)).toMatchObject({ state: "running", issues: [{ state: "running", unreadable: "paused_by_moon" }] });
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }], { status_version: "2" })]);
    expect(await w.lane(id)).toMatchObject({ state: "running", status_unreadable: true, issues: [{ state: "running" }] });
    expect((await w.events(id)).map((e) => e["kind"])).toEqual(["assigned", "running", "running", "unreadable", "unreadable"]);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running" }])]);
    expect(await w.lane(id)).toMatchObject({ status_unreadable: false, issues: [{ unreadable: null }] });
  });

  it("reason の文から状態も理由の種類も決めない（I6）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "stopped", reason: "利用上限に届いた。ログインが切れた。done" }])]);
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: "run_stopped", issues: [{ state: "stopped", stop_reason: "run_stopped", stop_text: "利用上限に届いた。ログインが切れた。done" }] });
    // 文はマシンの持ち主本人にだけ出す
    expect((await w.lanes(id, human(MEMBER)))[0]).toMatchObject({ can_resume: false, issues: [{ stop_reason: "run_stopped", stop_text: null }] });
  });

  it("同じ進みの一覧を 2 回受けても事象は 1 件（I13）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    const runs = [w.run(laneId, [{ issue: 12, result: "running", step: "実装", pr: 5 }])];
    const before = (await w.events(id)).length;
    await Promise.all([w.heartbeat(runs), w.heartbeat(runs)]);
    await w.heartbeat(runs);
    const events = await w.events(id);
    expect(events).toHaveLength(before + 1);
    expect(events.at(-1)).toMatchObject({ kind: "running", issue: "acme/Web#12", step: "実装", pr: 5 });
    expect(events.map((e) => e["seq"])).toEqual(events.map((_, k) => k + 1));
    // 額だけの変わりは事象にしない
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running", step: "実装", pr: 5, usd: 3 }])]);
    expect(await w.events(id)).toHaveLength(before + 1);
    expect((await w.lane(id)).issues[0]).toMatchObject({ usd: { amount_minor: 300 } });
  });

  it("前の世代の結果と、割り当ての前に書かれた記録は、今の状態を変えない（I7）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    const old = w.run(laneId, [{ issue: 12, result: "stopped", reason: "検査が落ちた" }]);
    await w.heartbeat([old]);
    w.now.ms += 60_000;
    const stopped = await w.lane(id);
    expect(await w.call(human(OWNER), "lanes.resume", { project_id: PRJ, sprint_id: id, lane_id: laneId, version: stopped.version })).toMatchObject({ ok: true, item: { state: "waiting" } });
    await w.launch(id);
    await w.heartbeat([{ ...old, items: [{ ...(old.items[0] as LaneRunItem), result: "done" }] }]);
    await w.heartbeat([{ ...old, generation: 2 }]);
    expect(await w.lane(id)).toMatchObject({ state: "running", issues: [{ state: "waiting" }] });
    expect(await w.report([{ lane_id: laneId as Id<"lane">, generation: 1, state: "failed", reason: "launch_failed", text: null }])).toEqual(["closed"]);
    expect((await w.lane(id)).state).toBe("running");
  });

  it("プロセスが消えたままなら、決めた時間の後に止まったとする", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    const lost = () => w.heartbeat([w.run(laneId, [{ issue: 12, result: "lost" }])]);
    await lost();
    expect((await w.lane(id)).state).toBe("running");
    w.now.ms += LOST_MS;
    await lost();
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: "run_lost" });
  });

  it("起動できなければ、理由の種類と文を持って止まる", async () => {
    const w = world();
    const id = await w.started();
    await w.heartbeat();
    const [instruction] = await w.instructions();
    const result = { lane_id: instruction!.lane_id, generation: 1, state: "failed", reason: "login_required", text: "claude のログインが要る" } as const;
    expect(await w.report([result])).toEqual(["recorded"]);
    expect(await w.report([result])).toEqual(["recorded"]);
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: "login_required", issues: [{ stop_text: "claude のログインが要る" }] });
    expect((await w.events(id)).map((e) => e["kind"])).toEqual(["assigned", "stopped"]);
    expect(w.slots(MCH)).toBe(0);
  });

  it("マシンが 600 秒つながらなくても状態を変えず、つながらない時刻を添える", async () => {
    const w = world();
    const id = await w.started();
    await w.launch(id);
    expect((await w.lane(id)).offline_since).toBeNull();
    w.now.ms += 600_001;
    expect(await w.lane(id)).toMatchObject({ state: "running", offline_since: new Date(T0).toISOString() });
  });

  it("登録を解除したマシンのレーンは machine_lost で失敗になり、後ろも取り消す", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#1"], lanes: [{ repository: "acme/api", after: ["acme/web"] }] });
    await w.launch(id);
    await failMachineLanes(w.db, MCH, w.now.ms, w.log);
    await failMachineLanes(w.db, MCH, w.now.ms, w.log);
    expect([(await w.lane(id)).state, (await w.lane(id, "acme/api")).state]).toEqual(["failed", "canceled"]);
    expect(await w.sprint(id)).toMatchObject({ state: "canceled", end_reason: "machine_lost", lanes: { finished: 0, failed: 1, total: 2 } });
    expect([w.slots(MCH), w.slots(TEAM), w.openSprints()]).toEqual([0, 0, 0]);
  });
});

describe("続きから流す（F13）", () => {
  it("同じレーンで終わっていない番号だけの指示を作り、履歴と費用は 1 本につながる", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/web#13", "acme/web#14"] });
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done", usd: 2 }, { issue: 13, result: "stopped", step: "実装", usd: 1 }])]);
    const stopped = await w.lane(id);
    expect(stopped).toMatchObject({ state: "stopped", can_resume: true });
    const resume = (over: object = {}, principal = human(OWNER)) => w.call(principal, "lanes.resume", { project_id: PRJ, sprint_id: id, lane_id: laneId, version: stopped.version, ...over });
    expect(await resume({}, human(MEMBER))).toMatchObject(refusal(403, "not_machine_owner"));
    expect(await resume({ version: 1 })).toMatchObject(refusal(409, "version_mismatch"));
    expect(await resume()).toMatchObject({ ok: true, item: { lane_id: laneId, state: "waiting" } });
    expect(await resume({ version: (await w.lane(id)).version })).toMatchObject(refusal(409, "state_mismatch"));
    await w.heartbeat();
    expect(await w.instructions()).toEqual([{ lane_id: laneId, generation: 2, kind: "resume", repository: "acme/Web", issues: [13, 14] }]);
    expect((await w.lanes(id)).map((l) => l.issues.map((i) => [i["state"], (i["usd"] as { amount_minor: number } | null)?.amount_minor]))).toEqual([[["done", 200], ["waiting", 100], ["waiting", undefined]]]);
    expect((await w.events(id)).map((e) => e["kind"])).toEqual(["assigned", "running", "done", "stopped", "resumed", "assigned"]);
    expect((await w.read(human(OWNER), "sprints.list", {})).items).toHaveLength(1);
  });
});

describe("取り消しと、スプリントの終わりの決まり（#87）", () => {
  it("動いていないレーンを取り消し、動いているレーンは残す。それしか無ければ lane_running", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#1", "acme/docs#2"], lanes: [{ repository: "acme/api", after: ["acme/web"] }, { repository: "acme/docs", after: ["acme/api"] }] });
    const laneId = await w.launch(id);
    const cancel = async (version?: number) => w.call(human(OWNER), "sprints.cancel", { sprint_id: id, version: version ?? ((await w.sprint(id))["version"] as number) });
    expect(await cancel(99)).toMatchObject(refusal(409, "version_mismatch"));
    expect(await cancel()).toMatchObject({ ok: true, item: { state: "running" } });
    expect((await w.lanes(id)).map((l) => l.state).sort()).toEqual(["canceled", "canceled", "running"]);
    expect(await cancel()).toMatchObject(refusal(409, "lane_running"));
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }])]);
    expect(await w.sprint(id)).toMatchObject({ state: "finished" });
    expect(await cancel()).toMatchObject(refusal(409, "state_mismatch"));
  });

  it("前のレーンを取り消すと、後ろのレーンを末端まで取り消す", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#1", "acme/docs#2"], lanes: [{ repository: "acme/api", after: ["acme/web"] }, { repository: "acme/docs", after: ["acme/api"] }] });
    expect(await w.call(human(OWNER), "sprints.cancel", { sprint_id: id, version: 1 })).toMatchObject({ ok: true, item: { state: "canceled" } });
    expect((await w.lanes(id)).map((l) => l.state)).toEqual(["canceled", "canceled", "canceled"]);
    expect((await w.sprint(id))["end_reason"]).toBe("canceled");
    expect(w.openSprints()).toBe(0);
  });

  it("前のレーンがすべて完了してから、後ろのレーンを割り当てる", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#1"], lanes: [{ repository: "acme/api", after: ["acme/web"] }] });
    const laneId = await w.launch(id);
    await w.heartbeat();
    expect((await w.lane(id, "acme/api")).state).toBe("waiting");
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }])]);
    expect((await w.lane(id, "acme/api")).state).toBe("assigned");
  });

  const lane = (lane_id: string, state: LaneRow["state"], after: string[] = []) => [lane_id, { lane_id, state, after } as unknown as LaneRow] as const;
  it.each([
    ["動いているレーンがある", [lane("a", "running"), lane("b", "stopped")], "running"],
    ["始められる待ちがある", [lane("a", "stopped"), lane("b", "waiting")], "running"],
    ["前のレーンが動いている待ち", [lane("a", "assigned"), lane("b", "waiting", ["a"])], "running"],
    ["止まったレーンと、その後ろの待ちだけ", [lane("a", "stopped"), lane("b", "waiting", ["a"]), lane("c", "waiting", ["b"])], "stopped"],
    ["人を待つレーンだけが残る", [lane("a", "finished"), lane("b", "waiting_human")], "stopped"],
    ["すべて終わり、完了がある", [lane("a", "finished"), lane("b", "failed"), lane("c", "canceled")], "finished"],
    ["すべて終わり、完了が無い", [lane("a", "failed"), lane("b", "canceled")], "canceled"],
  ] as const)("スプリントの状態の表: %s → %s", (_name, lanes, expected) => {
    expect(sprintStateOf(new Map(lanes))).toBe(expected);
  });
});

describe("読み出し（F7・F9）", () => {
  it("割り当ての外の主体には、どの読み出しも存在しないときと同じ応答を返す（I2）", async () => {
    const w = world();
    const id = await w.started();
    await w.heartbeat();
    const cases = [
      ["sprints.get", { sprint_id: id }, { sprint_id: NO_SPRINT }],
      ["sprints.list", { project_ids: [PRJ] }, { project_ids: [NO_PRJ] }],
      ["lanes.list", { project_ids: [PRJ], sprint_id: id }, { project_ids: [NO_PRJ], sprint_id: NO_SPRINT }],
      ["progress_events.list", { project_ids: [PRJ], sprint_id: id }, { project_ids: [NO_PRJ], sprint_id: NO_SPRINT }],
      ["issue_candidates.list", { project_id: PRJ }, { project_id: NO_PRJ }],
    ] as const;
    for (const [operation, real, none] of cases) {
      const answer = await w.read(human(OUTSIDER), operation, real);
      expect(answer, operation).toMatchObject({ ok: false, status: 404 });
      expect(answer, operation).toEqual(await w.read(human(OUTSIDER), operation, none));
    }
    // 自分のプロジェクトの ID を添えても、ほかのプロジェクトのスプリントの中身は出ない
    expect((await w.read(human(OUTSIDER), "lanes.list", { project_ids: [OTHER_PRJ], sprint_id: id })).items).toEqual([]);
    expect((await w.read(human(OUTSIDER), "progress_events.list", { project_ids: [OTHER_PRJ], sprint_id: id })).items).toEqual([]);
    expect((await w.read(human(OUTSIDER), "sprints.list", {})).items).toEqual([]);
    expect((await w.read(human(OUTSIDER), "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
    expect(await w.call(human(OUTSIDER), "sprints.cancel", { sprint_id: id, version: 1 })).toMatchObject({ status: 404 });
  });

  it("一覧と事象を、新しい順にカーソルで分けて返す", async () => {
    const w = world();
    const ids: string[] = [];
    for (let n = 1; n <= 3; n += 1) {
      ids.unshift(await w.started({ issues: [`acme/web#${n}`] }));
      w.now.ms += 1000;
    }
    const first = await w.read(human(MEMBER), "sprints.list", { limit: 2 });
    expect(first.items.map((s) => s["sprint_id"])).toEqual(ids.slice(0, 2));
    const rest = await w.read(human(MEMBER), "sprints.list", { limit: 2, cursor: first.next_cursor });
    expect([rest.items.map((s) => s["sprint_id"]), rest.next_cursor]).toEqual([ids.slice(2), null]);
    expect((await w.read(human(MEMBER), "sprints.list", { states: ["finished"] })).items).toEqual([]);

    const id = ids[2] as string;
    await w.launch(id);
    const page = { project_ids: [PRJ], sprint_id: id, limit: 1 };
    const newest = await w.read(human(OWNER), "progress_events.list", page);
    expect(newest).toMatchObject({ items: [{ seq: 2, kind: "running" }], next_cursor: "2" });
    expect(await w.read(human(OWNER), "progress_events.list", { ...page, cursor: "2" })).toMatchObject({ items: [{ seq: 1, kind: "assigned" }], next_cursor: null });
  });
});

describe("課題の候補（#568・#255）", () => {
  const many = Array.from({ length: 190 }, (_, k) => issue(k + 1, { milestone: k % 50 === 0 ? "v1" : null }));
  const all = async (w: ReturnType<typeof world>, item: object) => {
    const rows: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const page: Result = await w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ, ...item, ...(cursor === null ? {} : { cursor }) });
      expect(page).toMatchObject({ ok: true });
      rows.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor !== null);
    return rows;
  };

  it("190 件あるリポジトリもカーソルで最後まで読め、リポジトリとマイルストーンで絞れる", async () => {
    const w = world({ issues: { "acme/Web": many, "acme/api": [issue(1)], "acme/docs": "unreadable" } });
    expect(await all(w, {})).toHaveLength(191);
    expect(await all(w, { repository: "acme/web" })).toHaveLength(190);
    const marked = await all(w, { milestone: "v1" });
    expect(marked.map((r) => r["issue"])).toEqual(["acme/Web#1", "acme/Web#51", "acme/Web#101", "acme/Web#151"]);
    expect((await all(w, { query: "#190" })).map((r) => r["number"])).toEqual([190]);
  });

  it("番号で指した課題を返し、指せないときは理由を分ける", async () => {
    const w = world({ issues: { "acme/Web": many, "acme/docs": "unreadable" } });
    const one = (ref: string) => w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ, issue: ref });
    expect((await one("acme/web#188")).items).toMatchObject([{ issue: "acme/Web#188", author: "acme-dev" }]);
    expect(await one("acme/elsewhere#1")).toMatchObject(refusal(409, "repo_not_in_project"));
    expect(await one("acme/docs#1")).toMatchObject(refusal(409, "issues_unreadable"));
    expect(await one("acme/web#999")).toMatchObject(refusal(409, "issue_not_open"));
  });

  it("どのリポジトリの課題も読めなければ issues_unreadable", async () => {
    const w = world({ issues: { "acme/Web": "unreadable", "acme/api": "unreadable", "acme/docs": "unreadable" } });
    expect(await w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ })).toMatchObject(refusal(409, "issues_unreadable"));
  });
});

describe("実行の場所（F17 の手元のマシンの部分）", () => {
  it("持ち主だけが手元のマシンに変えられ、ホステッドは断る", async () => {
    const w = world();
    const item = { team_id: TEAM, place: "machine", inference: "managed", version: 1 };
    expect(await w.call(human(OWNER), "execution_settings.update", { ...item, place: "hosted" }, false)).toMatchObject(refusal(403, "place_not_allowed"));
    expect(await w.call(human(MEMBER), "execution_settings.update", item, false)).toMatchObject({ ok: false, status: 403 });
    expect(await w.call(human(OWNER), "execution_settings.update", item, false)).toMatchObject({ ok: true, item: { version: 2 } });
    expect(await w.call(human(OWNER), "execution_settings.update", item, false)).toMatchObject(refusal(409, "version_mismatch"));
    expect((await w.read(human(MEMBER), "execution_settings.get", { team_id: TEAM })).item).toMatchObject({ place: "machine", version: 2 });
  });
});

describe("エンドポイント machine の上のレーンのやりとり", () => {
  it("ハートビートで流せるリポジトリを知らせ、指示を受け取り、起動の結果を返す", async () => {
    const e = await newEnv();
    const first = await register(e, { lane_host: HOST });
    expect(machineRowNow(e)?.["lane_host"]).toEqual(HOST);
    expect(bodyOf(first.response)).not.toHaveProperty("lanes");
    const list = await send(e, { path: "/v1/machine/lane_instructions/list", body: {}, token: first.token, nonce: first.nonce });
    expect([list.statusCode, bodyOf(list)]).toEqual([200, expect.objectContaining({ instructions: [] })]);
    const results = [{ lane_id: `lane_${uuid(7)}`, generation: 1, state: "launched" }];
    const reported = await send(e, { path: "/v1/machine/lane_instruction_results/create", body: { results }, token: first.token, nonce: serverNonceOf(list) });
    expect([reported.statusCode, bodyOf(reported)]).toEqual([200, expect.objectContaining({ results: ["closed"] })]);
    const broken = await send(e, { path: "/v1/machine/lane_instruction_results/create", body: { results: [] }, token: first.token, nonce: serverNonceOf(reported) });
    expect(broken.statusCode).toBe(400);
  });
});

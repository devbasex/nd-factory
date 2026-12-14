import type { ApprovalRequest, LaneInstructionResult, LaneRun, LaneRunItem, SessionApprovalRequest, WaitingPlace } from "@nd-factory/contracts/machine-endpoint";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type LaneReport, machineCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { projectCodec, type ProjectRow, repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { seatCodec, teamCodec } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec, userCodec } from "@nd-factory/contracts/rows/users";
import type { AuthSetup, Principal } from "@nd-factory/core/auth";
import { visibleProjectIds } from "@nd-factory/core/authorize";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { expect } from "vitest";
import { fakeTable } from "../../../../packages/core/test/fakes/table.ts";
import { createApiScope } from "../../src/entries/api-fn.ts";
import { createDecisionHandlers } from "../../src/modules/decisions/index.ts";
import { createNoticeHandlers, type NoticeModuleDeps } from "../../src/modules/notices/index.ts";
import { createLocalHandlers } from "../../src/modules/local/index.ts";
import type { ConnectionApi } from "../../src/modules/local/wake.ts";
import type { GithubApp, GithubIssue } from "../../src/modules/projects/github-app.ts";
import { createProjectHandlers } from "../../src/modules/projects/index.ts";
import { createSprintHandlers, laneMachineRoutes, stopTransferSprints } from "../../src/modules/sprints/index.ts";
import { lanesResumeHandler, sprintsCreateHandler } from "../../src/modules/sprints/writes.ts";

// 振り分け（認可・確定）と本物のハンドラーとマシン側の部品を、偽の表の上で動かす。索引は本体の行から生で引く

export const T0 = Date.parse("2026-12-10T03:04:05.000Z");
const AT = "2026-12-01T00:00:00.000Z";
export const INC = "3f6c1a2b-4d5e-4f70-8a9b-0c1d2e3f4a5b";
export const uuid = (n: number) => `01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}`;
export const id = <K extends "usr" | "team" | "prj" | "mch" | "repo">(kind: K, n: number) => `${kind}_${uuid(n)}` as Id<K>;
export const [OWNER, MEMBER, OUTSIDER] = [id("usr", 1), id("usr", 2), id("usr", 3)];
export const [TEAM, OTHER_TEAM] = [id("team", 1), id("team", 2)];
export const [PRJ, OTHER_PRJ, NO_PRJ] = [id("prj", 1), id("prj", 2), id("prj", 0xdead)];
export const [MCH, MCH2, MEMBER_MCH] = [id("mch", 1), id("mch", 2), id("mch", 3)];
export const NO_SPRINT = `spr_${uuid(0xdead)}`;
const REPOS = ["acme/Web", "acme/api", "acme/docs"];

export const human = (userId: Id<"usr">): Principal => ({ kind: "human", userId, cognitoSub: `sub-${userId}`, sessionId: "session-1", boundAuthTime: AT, authTime: 1 });
export const delegation = (userId: Id<"usr">): Principal => ({ kind: "delegation", userId, delegationId: `dlg_${uuid(9)}` as Id<"dlg">, scope: { projectIds: [PRJ], operations: "manage" }, clientName: "acme-agent" });

export type Result = { ok: boolean; status?: number; reason?: string; item: Record<string, unknown>; items: Record<string, unknown>[]; next_cursor: string | null };
export type LaneView = { lane_id: string; repository: string; state: string; phase: string | null; after: string[]; issues: Record<string, unknown>[]; stop_reason: string | null; status_unreadable: boolean; offline_since: string | null; canceling: boolean; can_resume: boolean; version: number };

export const HOST: LaneReport = { repos: REPOS.map((repo) => ({ repo, concurrency: null })), max_lanes: 2, problems: [] };

export const issue = (number: number, over: Partial<GithubIssue> = {}): GithubIssue => ({ number, title: `課題 ${number}`, url: `https://github.com/acme/web/issues/${number}`, author: "acme-dev", milestone: null, updated_at: AT, ...over });

export type FakeIssues = Record<string, readonly GithubIssue[] | "unreadable">;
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

export function world(options: { retired?: boolean; plan?: string; host?: Partial<LaneReport>; issues?: FakeIssues; pullRequest?: GithubApp["pullRequest"]; notices?: Pick<NoticeModuleDeps, "send" | "secrets">; connections?: ConnectionApi; logSink?: (line: string) => void } = {}) {
  const table = fakeTable();
  const now = { ms: T0 };
  const clock = createClock(() => now.ms);
  const log = createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, options.logSink ?? (() => {}));
  const KEYS: Record<string, string> = { "machine-lanes": "open_machine_id", "team-lanes": "open_team_id", "user-seats": "user_id", "team-projects": "current_team_id", transfers: "transfer_pending", waiting: "project_id" };
  const db: Db = {
    ...table.db,
    async queryIndex(name, index, key) {
      const column = KEYS[index];
      const { partition, sort } = key;
      return { items: table.rows(name).filter((r) => column === partition.column && r[column] === partition.value && (sort === undefined || (sort.op === "=" && r[sort.column] === sort.value)) && (index !== "waiting" || r["waiting_since"] !== undefined)) as never, lastKey: null };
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
    table.seed("local", writeRow(machineCodec, { schema_version: 1, version: 1, incarnation: INC, user_id, machine_id, name: "acme-pc", fingerprint: "fp", token_sha256: { current: "a".repeat(64), retired: [] }, recent_jtis: [], state: "online", created_at: AT, last_heartbeat_at: new Date(now.ms).toISOString(), lanes: { ...HOST, ...options.host }, ...over } as MachineRow));
  machine(MCH);
  machine(MCH2);
  machine(MEMBER_MCH, MEMBER);

  const scope = createApiScope(db);
  const github = options.issues === undefined && options.pullRequest === undefined ? null : ({ ...fakeIssuesApp(options.issues ?? {}), ...(options.pullRequest === undefined ? {} : { pullRequest: options.pullRequest }) } as GithubApp);
  const modules = { github, visibleProjects: (p: Principal) => visibleProjectIds(p, scope) };
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: {
      ...createProjectHandlers({ ...modules, clock, webOrigin: "https://app.example.com", stopSprints: stopTransferSprints, log }),
      ...createSprintHandlers(modules),
      // 始めると続けるは本番では断る（#632 の段 2）。残した読む・取り消す・マシンとのやりとりを確かめるため、前の行は前のハンドラーで作る
      ...(options.retired === true ? {} : { "sprints.create": sprintsCreateHandler(modules), "lanes.resume": lanesResumeHandler(modules) }),
      ...createDecisionHandlers(modules),
      ...createLocalHandlers(options.connections === undefined ? {} : { connections: options.connections }),
      ...(options.notices === undefined ? {} : createNoticeHandlers({ ...options.notices, visibleProjects: modules.visibleProjects, webOrigin: "https://app.example.com", secretPrefix: "acme/notify" })),
    },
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
  // セッションのコンテナの実行が待つ承認を載せたハートビート。sessions は、Docker にあるコンテナ
  const waits = (waiting: readonly WaitingPlace[], sessions: readonly string[] = waiting.map((p) => p.container_id)) =>
    laneMachineRoutes.heartbeat(db, { machine: table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow, runs: [], waiting, containers: sessions.map((s) => ({ session_id: s as Id<"ses">, state: "running" as const })), paused: false, nowMs: now.ms, log });
  const instructions = (machineId: Id<"mch"> = MCH) => laneMachineRoutes.instructions(db, machineId, now.ms, log);
  const report = (results: readonly LaneInstructionResult[], machineId: Id<"mch"> = MCH) => laneMachineRoutes.results(db, { machine_id: machineId }, results, now.ms, log);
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
    const instruction = (await instructions()).find((i) => "lane_id" in i && i.lane_id === lane_id);
    expect(instruction).toBeDefined();
    expect(await report([{ lane_id: lane_id as Id<"lane">, generation: instruction !== undefined && "generation" in instruction ? instruction.generation : 0, state: "launched" }])).toEqual(["recorded"]);
    return lane_id;
  };
  // 承認資料を送る 1 回
  const requestApproval = (request: ApprovalRequest | SessionApprovalRequest, machineId: Id<"mch"> = MCH, user_id: Id<"usr"> = OWNER) => laneMachineRoutes.approval(db, { machine_id: machineId, user_id }, request, clock, log);
  return { waits, requestApproval, table, db, log, now, call, read, start, started, lanes, lane, sprint, events, slots, openSprints, heartbeat, instructions, report, run, launch, machine, project, seat };
}

export const refusal = (status: number, reason: string) => ({ ok: false, status, reason });

import { repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { ISSUE_TITLE_MAX, issueRunCodec, issueRunKey, laneCodec, type LaneRow, type SprintRow, sprintCodec, sprintRefCodec } from "@nd-factory/contracts/rows/sprints";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput, WriteConflict } from "@nd-factory/core/dispatch";
import { type Id, newId } from "@nd-factory/core/ids";
import { redact } from "@nd-factory/core/redact";
import { readMachine, teamEnabled, teamsUnchanged } from "../machines/rows.ts";
import { loadAll, loadProject, personOf, projectPk } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import { seatOf } from "../teams/seats-of.ts";
import type { SprintModuleDeps } from "./index.ts";
import { buildChange, readSprint, runningSprints } from "./rows.ts";
import { hostRefusal, usageRefusal } from "./rules.ts";
import { canceling, hasCycle, isCanceling, numberOf, resumed } from "./state.ts";

// sprints.create・sprints.cancel・lanes.resume。割り当ては、マシンのハートビートを受けたときに行う（machine.ts）。
// 始めると続けるはやめ、操作の表には retiredHandler を当てる（#632 の段 2）。sprintsCreateHandler と lanesResumeHandler は、
// 残したスプリントを読む・取り消す・マシンとやりとりするテストが前の行を作るためだけに残し、廃止の最後の段で消す

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const IN_PROGRESS = failed(409, "issue_in_progress");

// 開発はセッションのキュー（ndf queue）が流す。画面は理由から新しいセッションへ案内する
export const retiredHandler: Handler = async () => refuse(409, "sprints_retired");

type CreateItem = {
  readonly project_id: string;
  readonly machine_id: Id<"mch">;
  readonly title?: string;
  readonly issues: readonly string[];
  readonly lanes?: readonly { readonly repository: string; readonly after: readonly string[] }[];
};

type Runnable = { readonly ok: true; readonly teamId: string; readonly projectCheck: TransactItem["condition"]; readonly machineCheck: TransactItem };

// 始める・続けるときに共通の照らし。projectCheck と machineCheck は、確定のときも同じであることの条件
async function runnable(ctx: HandlerContext, projectId: string, owner: Id<"usr">, machineId: Id<"mch">, repositories: readonly string[]): Promise<Runnable | { readonly ok: false; readonly refused: HandlerOutput }> {
  const no = (status: number, reason: string) => ({ ok: false as const, refused: refuse(status, reason) });
  const project = await loadProject(ctx.db, projectId);
  const teamId = project?.row.current_team_id;
  // 認可の後に割り当てが移ることがある。今のチームに席が無ければ、前のチームの要求なので通さない
  if (project === null || teamId === undefined || (await seatOf(ctx.db, teamId as Id<"team">, owner)) === null) return { ok: false, refused: NOT_FOUND };
  // I20
  if (project.row.transfer_in_progress !== undefined) return no(409, "project_transfer_in_progress");
  if (project.row.progress_db_rotation_pending) return no(409, "credential_rotation_in_progress");
  // ほかの人のマシンは持ち主のパーティションに無いので、無いマシンと同じ答えになる
  const machine: MachineRow | null = await readMachine(ctx.db, owner, machineId);
  if (machine === null || machine.state === "deleted") return no(403, "not_machine_owner");
  if (!teamEnabled(machine, teamId)) return no(409, "team_not_enabled");
  const host = machine.state === "online" ? hostRefusal(machine.lanes, repositories) : "ndf_unusable";
  if (host !== null) return no(409, host);
  const usage = await usageRefusal(ctx.db, teamId, ctx.clock);
  if (usage !== null) return no(403, usage);
  return {
    ok: true,
    teamId,
    projectCheck: cond.and(cond.eq("current_team_id", teamId), cond.notExists("transfer_in_progress"), cond.eq("progress_db_rotation_pending", false)),
    // 登録の解除と並んで始めない（解除の後に、失敗にする相手のいないレーンを残さない）
    machineCheck: { table: "local", op: "check", key: { pk: `USER#${owner}`, sk: `MACHINE#${machineId}` }, condition: cond.and(cond.eq("state", "online"), teamsUnchanged(machine)), onConflict: "rebuild" },
  };
}

const repoOf = (issue: string): string => issue.slice(0, issue.indexOf("#"));

// 題を渡さなければ、課題の番号から作る
const titleOf = (issues: readonly string[]): string => (issues.length === 1 ? (issues[0] as string) : `${issues[0]} +${issues.length - 1}`).slice(0, 200);

// 計画を組む。リポジトリごとに 1 レーンで、課題は選んだ順。順が輪になるか、選んでいないリポジトリを指せば null
function planOf(item: CreateItem, repositories: ReadonlyMap<string, RepositoryRow>, ids: () => Id<"lane">): { readonly laneId: Id<"lane">; readonly repository: RepositoryRow; readonly issues: string[]; readonly after: string[] }[] | null {
  const issuesOf = new Map<string, string[]>();
  for (const issue of item.issues) issuesOf.set(repoOf(issue).toLowerCase(), [...(issuesOf.get(repoOf(issue).toLowerCase()) ?? []), issue]);
  const laneIds = new Map([...issuesOf.keys()].map((repo) => [repo, ids()]));
  const order = new Map<string, string[]>();
  for (const lane of item.lanes ?? []) {
    const repo = lane.repository.toLowerCase();
    const after = [...new Set(lane.after.map((r) => r.toLowerCase()))];
    if (order.has(repo) || [repo, ...after].some((r) => !laneIds.has(r))) return null;
    order.set(repo, after);
  }
  if (hasCycle(order)) return null;
  return [...issuesOf].map(([repo, issues]) => {
    const repository = repositories.get(repo) as RepositoryRow;
    return {
      laneId: laneIds.get(repo) as Id<"lane">,
      repository,
      // GitHub の綴りにそろえる
      issues: issues.map((i) => `${repository.github_repo}${i.slice(i.indexOf("#"))}`),
      after: (order.get(repo) ?? []).map((r) => laneIds.get(r) as string),
    };
  });
}

const isRunning = async (db: Db, issue: string): Promise<boolean> => (await db.get("sprints", issueRunKey({ issue }), true)) !== null;

// 題を読むのを待つ長さ。題は通知の文に添えるだけなので、GitHub が遅いか読めなければ、題の無いまま始める
const TITLES_WAIT_MS = 3_000;

async function issueTitles(github: SprintModuleDeps["github"], plan: readonly { readonly repository: RepositoryRow; readonly issues: readonly string[] }[]): Promise<ReadonlyMap<string, string>> {
  const titles = new Map<string, string>();
  if (github === null) return titles;
  const read = async (repository: RepositoryRow, issue: string): Promise<void> => {
    const found = await github.openIssue(repository.installation_id, repository.github_repo, numberOf(issue)).catch(() => null);
    if (found !== null && found !== "unreadable" && found.title !== "") titles.set(issue, (redact(found.title) as string).slice(0, ISSUE_TITLE_MAX));
  };
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, TITLES_WAIT_MS)));
  await Promise.race([limit, Promise.all(plan.flatMap((l) => l.issues.map((issue) => read(l.repository, issue))))]);
  clearTimeout(timer);
  // 待ちの後に届いた題で、組み立てた行を変えない
  return new Map(titles);
}

export const sprintsCreateHandler =
  (deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as CreateItem;
    const owner = personOf(ctx);
    if (new Set(item.issues.map((i) => i.toLowerCase())).size !== item.issues.length) return refuse(400, "item_invalid");
    const repositories = new Map((await loadAll<RepositoryRow>(ctx.db, repositoryCodec, projectPk(item.project_id), "REPO#")).map((r) => [r.row.github_repo.toLowerCase(), r.row]));
    if (item.issues.some((i) => !repositories.has(repoOf(i).toLowerCase()))) return refuse(409, "repo_not_in_project");
    const plan = planOf(item, repositories, () => newId("lane", ctx.clock));
    if (plan === null) return refuse(400, "item_invalid");
    const can = await runnable(ctx, item.project_id, owner, item.machine_id, plan.map((l) => l.repository.github_repo));
    if (!can.ok) return can.refused;
    const issues = plan.flatMap((l) => l.issues);
    if ((await Promise.all(issues.map((i) => isRunning(ctx.db, i)))).includes(true)) return { result: IN_PROGRESS, writes: [] };

    const titles = await issueTitles(deps.github, plan);
    const sprintId = newId("spr", ctx.clock);
    const now = ctx.clock.iso();
    const at = { project_id: item.project_id, sprint_id: sprintId };
    const sprint: Omit<SprintRow, "incarnation" | "schema_version"> = {
      ...at,
      version: 1,
      team_id: can.teamId,
      title: item.title ?? titleOf(issues),
      issues: item.issues.map((i) => issues.find((x) => x.toLowerCase() === i.toLowerCase()) as string),
      // ホステッドはまだ無い（#372）
      place: "machine",
      inference: null,
      state: "running",
      started_by: owner,
      started_at: now,
      lanes: { finished: 0, failed: 0, total: plan.length },
      updated_at: now,
      last_seq: 0,
    };
    const laneRows = plan.map(
      (l): Omit<LaneRow, "incarnation" | "schema_version"> => ({
        ...at,
        version: 1,
        lane_id: l.laneId,
        team_id: can.teamId,
        repo_id: l.repository.repo_id,
        repository: l.repository.github_repo,
        after: l.after,
        place: "machine",
        machine_id: item.machine_id,
        owner_id: owner,
        generation: 0,
        state: "waiting",
        issues: l.issues.map((issue) => ({ issue, ...(titles.has(issue) ? { title: titles.get(issue) } : {}), state: "waiting" })),
        queued_at: now,
        status_unreadable: false,
        waiting_issues: 0,
        open_machine_id: item.machine_id,
        open_team_id: can.teamId,
        updated_at: now,
      }),
    );
    const create = (row: TransactItem["item"]): TransactItem => putIfAbsent({ table: "sprints", item: row as NonNullable<TransactItem["item"]>, onConflict: "state_mismatch" });
    // 課題の印は無いときだけ作れる。同じ課題を並んで始めても 1 つだけ通る（I7）
    const marks = plan.flatMap((l) => l.issues.map((issue) => create(rowToCreate(issueRunCodec, { ...at, issue, lane_id: l.laneId }))));
    const conflicts: (WriteConflict | undefined)[] = marks.map(() => ({ result: IN_PROGRESS }));
    const writes = [
      ...marks,
      create(rowToCreate(sprintCodec, sprint)),
      create(rowToCreate(sprintRefCodec, at)),
      ...laneRows.map((l) => create(rowToCreate(laneCodec, l))),
      runningSprints(item.project_id, 1, can.projectCheck, "rebuild"),
      can.machineCheck,
    ];
    return { result: { ok: true, item: { sprint_id: sprintId, project_id: item.project_id } }, writes, conflicts };
  };

// 止まったレーンの、終わっていない課題だけを待ちに戻す。指示は、割り当てのときに同じレーンの次の世代で出る
export const lanesResumeHandler =
  (_deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly sprint_id: string; readonly lane_id: string; readonly version: number };
    const read = await readSprint(ctx.db, item);
    const lane = read?.lanes.get(item.lane_id)?.row;
    if (read === null || lane === undefined) return NOT_FOUND;
    if (personOf(ctx) !== lane.owner_id) return refuse(403, "not_machine_owner");
    if (lane.version !== item.version) return refuse(409, "version_mismatch");
    if (lane.state !== "stopped" || isCanceling(lane)) return refuse(409, "state_mismatch");
    const can = await runnable(ctx, item.project_id, lane.owner_id as Id<"usr">, lane.machine_id as Id<"mch">, [lane.repository]);
    if (!can.ok) return can.refused;
    const built = await buildChange(ctx.db, read, [resumed(lane, ctx.clock.iso())], ctx.clock.iso());
    const projectCheck: TransactItem = { table: "projects", op: "check", key: { pk: projectPk(item.project_id), sk: "PROJECT" }, condition: can.projectCheck, onConflict: "rebuild" };
    return { result: { ok: true, item: { lane_id: lane.lane_id, state: "waiting", version: lane.version + 1 } }, writes: [...built.writes, projectCheck, can.machineCheck] };
  };

// 動いていないレーンをすぐ取り消し、動いているレーンはマシンに止めさせる。止まったと届くまで、スプリントは終わらない
export const sprintsCancelHandler =
  (_deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly sprint_id: string; readonly version: number };
    const read = ctx.authz.projectId === null ? null : await readSprint(ctx.db, { project_id: ctx.authz.projectId, sprint_id: item.sprint_id });
    if (read === null) return NOT_FOUND;
    const { row } = read.sprint;
    if (row.version !== item.version) return refuse(409, "version_mismatch");
    if (row.ended_at !== undefined) return refuse(409, "state_mismatch");
    const now = ctx.clock.iso();
    const changes = canceling([...read.lanes.values()].map((l) => l.row), "canceled", now);
    // どのレーンも、もう止めている途中
    if (changes.length === 0) return refuse(409, "lane_running");
    const built = await buildChange(ctx.db, read, changes, now, { endReason: "canceled" });
    return { result: { ok: true, item: { sprint_id: row.sprint_id, state: built.sprint.state, version: row.version + 1 } }, writes: built.writes };
  };

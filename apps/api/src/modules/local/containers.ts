import { type HeartbeatContainers, type HeartbeatQueue, type SessionInstruction, type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { sameValue } from "@nd-factory/contracts/row-codec";
import {
  type MachineRow,
  SESSION_CONTAINERS_MAX,
  SESSION_PROBLEM_TEXT_MAX,
  sessionContainerCodec,
  sessionContainerKey,
  type SessionContainerRow,
  sessionQueueCodec,
  sessionQueueKey,
  type SessionQueueRow,
  type UnsavedWork,
} from "@nd-factory/contracts/rows/local";
import { repositoryCodec, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { cond, putIfAbsent, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { type Id, newId, parseId } from "@nd-factory/core/ids";
import { redact } from "@nd-factory/core/redact";
import { stateOf } from "../machines/limits.ts";
import { readOwnerMachines, teamEnabled, teamsUnchanged } from "../machines/rows.ts";
import { load, loadAll, loadProject, projectPk } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachine } from "./inputs.ts";
import { chooseSecrets } from "./session-secrets.ts";
import { localReadAllowed } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";

// セッションのコンテナ（#617）とセッションのキュー（#625）。持ち主の 6 つの操作と、エンドポイント machine が照合の後に呼ぶ 4 つの部品。
// 操作は行に指示を残すだけで、コンテナはマシンの nd ランタイムが作る（docs/nd-factory/detail/machines.md の「セッションのコンテナ」）

// 指示を残してからこの間だけ、画面が読むたびにマシンを起こす（ミリ秒）。後はハートビートの応答が知らせる
const WAKE_WINDOW_MS = 10_000;

const refuse = (status: number, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");
const STATE_MISMATCH = refuse(409, "state_mismatch");
const accepted = (row: Pick<SessionContainerRow, "session_id" | "state">, writes: readonly TransactItem[] = []): HandlerOutput => ({ result: { ok: true, item: { session_id: row.session_id, state: row.state } }, writes });

export const readContainers = async (db: Db, machineId: string): Promise<SessionContainerRow[]> => (await loadAll<SessionContainerRow>(db, sessionContainerCodec, `MACHINE#${machineId}`, "CONTAINER#", "local")).map((l) => l.row);
const readContainer = async (db: Db, machineId: string, sessionId: string): Promise<SessionContainerRow | null> => (await load<SessionContainerRow>(db, sessionContainerCodec, sessionContainerKey({ machine_id: machineId, session_id: sessionId }), "local"))?.row ?? null;

// セッションのキューを残す長さ（秒）。セッションを削除すると、待たずに消す
const QUEUE_RETENTION_SECONDS = 30 * 86_400;
const ANY = cond.or(cond.exists("pk"), cond.notExists("pk"));

type Patch = Partial<Pick<SessionContainerRow, "state" | "step" | "problem" | "unsaved" | "generation" | "instruction" | "confirmed" | "team_id" | "repository_facts" | "secret_ids">>;

// 読んだ版を条件に書き換える。並んだ 2 つの指示の片方だけが通る
const patched = (row: SessionContainerRow, patch: Patch, now: string): TransactItem => ({
  table: "local",
  op: "update",
  key: sessionContainerKey(row),
  update: [...Object.entries({ ...patch, updated_at: now }).map(([path, value]) => ({ kind: "set" as const, path, value })), { kind: "increment", path: "version", by: 1 }],
  condition: cond.and(cond.exists("pk"), cond.eq("version", row.version)),
  onConflict: "state_mismatch",
});

// マシンへの新しい指示。前の世代の知らせは、この後は受けない
function instruct(row: SessionContainerRow, patch: Required<Pick<Patch, "state" | "step" | "instruction">> & Pick<Patch, "confirmed" | "team_id" | "secret_ids">, now: string): HandlerOutput {
  const next = { problem: null, unsaved: null, confirmed: null, generation: row.generation + 1, ...patch };
  return accepted({ ...row, ...next }, [patched(row, next, now)]);
}

type Startable = { readonly teamId: string; readonly repository: RepositoryRow; readonly checks: readonly TransactItem[] };

// 始める・再開するときの照らし。使ってよいのは、持ち主が今席を持ち、このマシンで使用するチームの、プロジェクトに登録したリポジトリだけ。
// 確定のときも同じであることを、トランザクションの条件にする
async function startable(ctx: HandlerContext, machine: MachineRow, projectId: string, repository: string): Promise<Startable | HandlerOutput> {
  const project = await loadProject(ctx.db, projectId);
  const teamId = project?.row.current_team_id;
  if (project === null || teamId === undefined || (await seatOf(ctx.db, teamId as Id<"team">, machine.user_id as Id<"usr">)) === null) return NOT_FOUND;
  if (project.row.transfer_in_progress !== undefined) return refuse(409, "project_transfer_in_progress");
  if (!teamEnabled(machine, teamId)) return refuse(409, "team_not_enabled");
  const registered = (await loadAll(ctx.db, repositoryCodec, projectPk(projectId), "REPO#")).find((r) => r.row.github_repo.toLowerCase() === repository.toLowerCase());
  if (registered === undefined) return refuse(409, "repo_not_in_project");
  if (stateOf(machine, ctx.clock.epochMs()) !== "online" || machine.paused === true || machine.containers !== "ready") return refuse(409, "containers_unavailable");
  return {
    teamId,
    repository: registered.row,
    checks: [
      // 版を上げて、プロジェクトを永久にアーカイブする操作と並んで通らないようにする（アーカイブする側は、動いているセッションを数えた後の版を条件にする）
      { table: "projects", op: "update", key: { pk: projectPk(projectId), sk: "PROJECT" }, update: [{ kind: "increment", path: "version", by: 1 }], condition: cond.and(cond.eq("current_team_id", teamId), cond.notExists("transfer_in_progress")), onConflict: "rebuild" },
      // 登録の解除と並んで始めない（解除の後に、誰も受け取らない指示を残さない）
      { table: "local", op: "check", key: { pk: `USER#${machine.user_id}`, sk: `MACHINE#${machine.machine_id}` }, condition: cond.and(cond.eq("state", "online"), teamsUnchanged(machine)), onConflict: "rebuild" },
    ],
  };
}

// 自分のマシンのコンテナを返す。本人が読み、残したばかりの指示があれば、そのマシンを起こす。
// 作る操作の中では確定の前にしか起こせず、nd ランタイムが先に読んで取りこぼすため、画面が作った直後に読むここで起こす
function listHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const { principal } = ctx;
    const wanted = (raw as { readonly machine_id?: string }).machine_id;
    if ((principal.kind !== "human" && principal.kind !== "delegation") || !localReadAllowed(principal, principal.userId)) return { result: { ok: true, items: [], next_cursor: null }, writes: [] };
    const machines = (await readOwnerMachines(ctx.db, principal.userId)).filter((m) => m.state !== "deleted" && (wanted === undefined || m.machine_id === wanted));
    const rows = await Promise.all(machines.map((m) => readContainers(ctx.db, m.machine_id)));
    for (const [index, machine] of machines.entries()) {
      const fresh = rows[index]?.some((row) => row.instruction !== null && ctx.clock.epochMs() - Date.parse(row.updated_at) < WAKE_WINDOW_MS) === true;
      if (principal.kind === "human" && fresh) await wakeMachines(deps, ctx.db, principal.userId, { type: "session", machineId: machine.machine_id });
    }
    const items = rows.flat().map(({ machine_id, session_id, project_id, repository, branch, name, repository_facts, state, step, problem, unsaved, created_at, updated_at }) => ({
      machine_id,
      session_id,
      project_id,
      repository,
      branch,
      name: name ?? null,
      repository_facts: repository_facts ?? null,
      state,
      step,
      problem,
      unsaved,
      created_at,
      updated_at,
    }));
    return { result: { ok: true, items, next_cursor: null }, writes: [] };
  };
}

// 自分のマシンの 1 つのセッションのキュー。ほかのセッションの行は読まない。まだ届いていないか期限を過ぎていれば空
const queuesListHandler: Handler = async (raw, ctx) => {
  const item = raw as { readonly machine_id: string; readonly session_id: string };
  const { principal } = ctx;
  const empty: HandlerOutput = { result: { ok: true, items: [], next_cursor: null }, writes: [] };
  if ((principal.kind !== "human" && principal.kind !== "delegation") || !localReadAllowed(principal, principal.userId)) return empty;
  const machine = (await readOwnerMachines(ctx.db, principal.userId)).find((m) => m.state !== "deleted" && m.machine_id === item.machine_id);
  const sessionId = parseId("ses", item.session_id);
  if (machine === undefined || sessionId === null) return empty;
  const row = (await load<SessionQueueRow>(ctx.db, sessionQueueCodec, sessionQueueKey({ machine_id: machine.machine_id, session_id: sessionId }), "local"))?.row ?? null;
  if (row === null || row.expire_at * 1000 <= ctx.clock.epochMs()) return empty;
  return { result: { ok: true, items: [{ machine_id: row.machine_id, session_id: row.session_id, queue: row.queue, received_at: row.received_at }], next_cursor: null }, writes: [] };
};

type CreateItem = { readonly project_id: string; readonly machine_id: string; readonly repository: string; readonly branch?: string; readonly name?: string; readonly secret_ids?: readonly string[] };

const createHandler = (deps: LocalDeps): Handler => async (raw, ctx) => {
  const item = raw as CreateItem;
  const machine = await ownMachine(ctx, item.machine_id);
  if (machine === null) return NOT_FOUND;
  const can = await startable(ctx, machine, item.project_id, item.repository);
  if ("result" in can) return can;
  if ((await readContainers(ctx.db, machine.machine_id)).length >= SESSION_CONTAINERS_MAX) return refuse(409, "session_containers_full");
  const secrets = await chooseSecrets(ctx.db, { userId: machine.user_id, projectId: item.project_id, teamId: can.teamId }, can.repository, item.secret_ids, deps.isPrivateRepository);
  if (!secrets.ok) return refuse(409, secrets.reason);
  const now = ctx.clock.iso();
  const row: Omit<SessionContainerRow, "incarnation" | "schema_version"> = {
    version: 1,
    machine_id: machine.machine_id,
    session_id: newId("ses", ctx.clock),
    project_id: item.project_id,
    team_id: can.teamId,
    // GitHub の綴りにそろえる
    repository: can.repository.github_repo,
    branch: item.branch ?? null,
    ...(item.name === undefined ? {} : { name: item.name }),
    ...(secrets.ids.length === 0 ? {} : { secret_ids: secrets.ids }),
    state: "preparing",
    step: "image",
    problem: null,
    unsaved: null,
    generation: 1,
    instruction: "start",
    confirmed: null,
    created_at: now,
    updated_at: now,
  };
  return accepted(row, [putIfAbsent({ table: "local", item: rowToCreate(sessionContainerCodec, row), onConflict: "fail" }), ...can.checks]);
};

type Change = (row: SessionContainerRow, ctx: HandlerContext, machine: MachineRow, item: { readonly confirmed?: UnsavedWork; readonly secret_ids?: readonly string[] }) => HandlerOutput | Promise<HandlerOutput>;

// 今あるコンテナ 1 つへの指示。同じ指示の 2 回目は、何も書かずに今の状態を返す
const changeHandler =
  (change: Change): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly machine_id: string; readonly session_id: string; readonly confirmed?: UnsavedWork; readonly secret_ids?: readonly string[] };
    const machine = await ownMachine(ctx, item.machine_id);
    const sessionId = parseId("ses", item.session_id);
    const row = machine === null || sessionId === null ? null : await readContainer(ctx.db, machine.machine_id, sessionId);
    return machine === null || row === null ? NOT_FOUND : change(row, ctx, machine, item);
  };

const stop = (row: SessionContainerRow, now: string): HandlerOutput => {
  if (row.state === "deleting") return STATE_MISMATCH;
  if (row.state === "stopping" || row.state === "stopped") return accepted(row);
  return instruct(row, { state: "stopping", step: "stop", instruction: "stop" }, now);
};

/** 止める書き込み。もう止めているか消しているセッションには書かない */
export const stopWrites = (row: SessionContainerRow, now: string): readonly TransactItem[] => stop(row, now).writes;

const isActive = (row: SessionContainerRow): boolean => row.state === "preparing" || row.state === "resuming" || row.state === "running";

// このマシンで動いているか準備しているセッションの数
export const countActiveContainers = async (db: Db, machineId: string): Promise<number> => (await readContainers(db, machineId)).filter(isActive).length;

// オフにしたチームの、動いているか準備しているセッションを止める書き込み
export async function stopTeamContainers(ctx: HandlerContext, machineId: string, teamId: string): Promise<readonly TransactItem[]> {
  const rows = (await readContainers(ctx.db, machineId)).filter((row) => row.team_id === teamId && isActive(row));
  return rows.flatMap((row) => stopWrites(row, ctx.clock.iso()));
}

const resume = (deps: LocalDeps): Change => async (row, ctx, machine, item) => {
  if (row.state === "deleting" || row.state === "stopping") return STATE_MISMATCH;
  if (row.state !== "stopped" && row.state !== "failed") return accepted(row);
  const can = await startable(ctx, machine, row.project_id, row.repository);
  if ("result" in can) return can;
  const secrets = await chooseSecrets(ctx.db, { userId: machine.user_id, projectId: row.project_id, teamId: can.teamId }, can.repository, item.secret_ids, deps.isPrivateRepository);
  if (!secrets.ok) return refuse(409, secrets.reason);
  // 止めている間にプロジェクトのチームが移ることがある
  const out = instruct(row, { state: "resuming", step: "image", instruction: "start", team_id: can.teamId, secret_ids: secrets.ids }, ctx.clock.iso());
  return { ...out, writes: [...out.writes, ...can.checks] };
};

// 人が確かめた中身（confirmed）だけを渡す。マシンが数え直し、違っていれば消さずに知らせ直す
const remove: Change = (row, ctx, _machine, item) => {
  const confirmed = item.confirmed ?? null;
  if (row.state === "deleting" && sameValue(row.confirmed, confirmed)) return accepted(row);
  return instruct(row, { state: "deleting", step: "delete", instruction: "delete", confirmed }, ctx.clock.iso());
};

export const sessionContainersHandlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({
  "session_containers.list": listHandler(deps),
  "session_queues.list": queuesListHandler,
  "session_containers.create": createHandler(deps),
  "session_containers.stop": changeHandler((row, ctx) => stop(row, ctx.clock.iso())),
  "session_containers.resume": changeHandler(resume(deps)),
  "session_containers.delete": changeHandler(remove),
});

// ---- エンドポイント machine が照合の後に呼ぶ部品 ----

// ほかの書き込みと並んで外れたら false（次のハートビートか、送り直しで続ける）
const write = async (db: Db, item: TransactItem): Promise<boolean> => (await writeAtomically(db, [item])).ok;

// 持ち主の席が無くなったチームの、動いているか準備しているセッションの ID。渡したシークレットを使い続けさせないために止める（secrets.md の「消す・移す・外れる」）
async function seatlessSessions(db: Db, userId: Id<"usr">, rows: readonly SessionContainerRow[]): Promise<ReadonlySet<string>> {
  const active = rows.filter(isActive);
  const teams = [...new Set(active.map((row) => row.team_id as Id<"team">))];
  const seats = await Promise.all(teams.map((id) => seatOf(db, id, userId)));
  return new Set(active.filter((row) => seats[teams.indexOf(row.team_id as Id<"team">)] === null).map((row) => row.session_id));
}

// 持ち主が席を失ったチームのセッションを止め、マシンに実際にあるコンテナへ、指示の終わっている行を合わせる。
// sessions が無ければ（Docker に聞けなかった回）状態を合わせない。返す値は、マシンがまだ終えていない指示があるか
export async function containersHeartbeat(db: Db, { machineId, userId }: { readonly machineId: Id<"mch">; readonly userId: Id<"usr"> }, sessions: HeartbeatContainers["sessions"], nowMs: number): Promise<boolean> {
  const rows = await readContainers(db, machineId);
  const now = new Date(nowMs).toISOString();
  const seatless = await seatlessSessions(db, userId, rows);
  for (const row of rows.filter((r) => seatless.has(r.session_id))) for (const item of stopWrites(row, now)) await write(db, item);
  for (const row of sessions === undefined ? [] : rows) {
    if (seatless.has(row.session_id) || row.instruction !== null || (row.state !== "running" && row.state !== "stopped")) continue;
    const actual = sessions?.find((s) => s.session_id === row.session_id)?.state;
    if (actual === row.state) continue;
    await write(db, patched(row, actual === undefined ? { state: "failed", step: "container", problem: { code: "container_missing", text: "" } } : { state: actual }, now));
  }
  return seatless.size > 0 || rows.some((row) => row.instruction !== null);
}

// 送られたセッションのキューで、行を丸ごと上書きする。このマシンに行の無いセッション（削除したものと、知らないもの）のキューは捨てる
export async function queuesHeartbeat(db: Db, machineId: Id<"mch">, queues: readonly HeartbeatQueue[], nowMs: number): Promise<void> {
  if (queues.length === 0) return;
  const known = new Set((await readContainers(db, machineId)).map((row) => row.session_id));
  const received_at = new Date(nowMs).toISOString();
  for (const { session_id, queue } of queues) {
    if (!known.has(session_id)) continue;
    const item = rowToCreate(sessionQueueCodec, { version: 1, machine_id: machineId, session_id, queue, received_at, expire_at: Math.floor(nowMs / 1000) + QUEUE_RETENTION_SECONDS });
    await write(db, { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY });
  }
}

const startsWithSecrets = (row: SessionContainerRow): boolean => row.instruction === "start" && (row.secret_ids?.length ?? 0) > 0;

// まだ終えていない指示を、作った順（セッションの ID の順）に返す。withTeams なら、使用するチームを添えて nd ランタイムに判定させ、
// 判定できない前の版には、使用するチームの外（席を失ったか、オフにした）の start を渡さない。
// シークレットを受け取れない前の版には、渡すシークレットのある start を渡さず、失敗にする（値の無いまま始めさせない）
export async function sessionInstructions(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids">, { withTeams, withSecrets, nowMs }: { readonly withTeams: boolean; readonly withSecrets: boolean; readonly nowMs: number }): Promise<{ instructions: SessionInstruction[]; enabled_team_ids?: Id<"team">[] }> {
  const all = await readContainers(db, machine.machine_id);
  const unable = withSecrets ? [] : all.filter(startsWithSecrets);
  for (const row of unable) await write(db, patched(row, { state: "failed", step: "secrets", problem: { code: "runtime_outdated", text: "" }, instruction: null }, new Date(nowMs).toISOString()));
  const rows = all.filter((row) => !unable.includes(row));
  const open = rows.flatMap((row) => (row.instruction === null ? [] : [{ session_id: row.session_id, generation: row.generation, kind: row.instruction, repository: row.repository, branch: row.branch, confirmed: row.confirmed, team_id: row.team_id, ...(startsWithSecrets(row) ? { secrets: true as const } : {}) }]));
  const teams = [...new Set(open.map((i) => i.team_id as Id<"team">))];
  const usable = await Promise.all(teams.map(async (id) => teamEnabled(machine, id) && (await seatOf(db, id, machine.user_id as Id<"usr">)) !== null));
  const enabled = teams.filter((_, index) => usable[index]);
  if (withTeams) return { instructions: open, enabled_team_ids: enabled };
  return { instructions: open.filter((i) => i.kind !== "start" || enabled.includes(i.team_id as Id<"team">)).map(({ team_id: _team, ...i }) => i) };
}

const ENDED: Patch = { step: null, problem: null, instruction: null };

// 知らせを行に当てる。指示の種類と合わない知らせは null
function afterReport(row: SessionContainerRow, report: SessionReport): Patch | "deleted" | null {
  switch (report.kind) {
    case "step":
      return { step: report.step };
    case "running":
      return row.instruction === "start" ? { ...ENDED, state: "running", ...(report.repository === undefined ? {} : { repository_facts: report.repository }) } : null;
    case "stopped":
      return row.instruction === "stop" ? { ...ENDED, state: "stopped" } : null;
    case "deleted":
      return row.instruction === "delete" ? "deleted" : null;
    case "unsaved":
      return row.instruction === "delete" ? { ...ENDED, state: report.state, unsaved: report.unsaved } : null;
    case "failed":
      return { state: "failed", step: report.step, problem: { code: report.problem.code, text: (redact(report.problem.text) as string).slice(0, SESSION_PROBLEM_TEXT_MAX) }, instruction: null };
  }
}

// 受けた知らせを 1 つずつ書く。前の世代の指示と、もう終わった指示の知らせは closed で返す。並んだ書き込みに外れたら投げる（マシンが同じ要求を送り直す）
export async function sessionReportsCreate(db: Db, machineId: Id<"mch">, reports: readonly SessionReport[], nowMs: number): Promise<("recorded" | "closed")[]> {
  const results: ("recorded" | "closed")[] = [];
  for (const report of reports) {
    const row = await readContainer(db, machineId, report.session_id);
    const after = row === null || row.generation !== report.generation || row.instruction === null ? null : afterReport(row, report);
    if (row === null || after === null) {
      results.push("closed");
      continue;
    }
    // 削除したセッションのキューは、行と一緒に消す
    const items: TransactItem[] =
      after === "deleted"
        ? [
            { table: "local", op: "delete", key: sessionContainerKey(row), condition: cond.eq("version", row.version), onConflict: "fail" },
            { table: "local", op: "delete", key: sessionQueueKey(row), condition: ANY, onConflict: "fail" },
          ]
        : [patched(row, after, new Date(nowMs).toISOString())];
    if (!(await writeAtomically(db, items)).ok) throw new Error("セッションのコンテナの行の書き込みが外れた");
    results.push("recorded");
  }
  return results;
}

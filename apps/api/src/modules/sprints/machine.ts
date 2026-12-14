import {
  type ApprovalRequest,
  type HeartbeatContainers,
  type LaneInstruction,
  type LaneInstructionResult,
  type LaneRun,
  LANES_MAX,
  type SessionApprovalRequest,
  WAITING_APPROVALS_MAX,
  type WaitingPlace,
  type WantedApproval,
  type WatchedLane,
} from "@nd-factory/contracts/machine-endpoint";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import type { LaneRow } from "@nd-factory/contracts/rows/sprints";
import { cond, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Clock } from "@nd-factory/core/clock";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { createApproval } from "../decisions/create.ts";
import { answerFailed, answerInstructions } from "../decisions/deliver.ts";
import { closeMachineApprovals, createSessionApproval, sessionAnswerFailed, sessionAnswerInstructions, sessionApprovalsHeartbeat } from "../decisions/session.ts";
import { teamEnabled } from "../machines/rows.ts";
import { loadProject, projectPk } from "../projects/rows.ts";
import { seatOf } from "../teams/seats-of.ts";
import { changeSprint, readLane, type SprintAt } from "./rows.ts";
import { hostRefusal, teamLaneLimit } from "./rules.ts";
import { afterRun, answeredIssues, assigned, isCanceling, isEnded, isReady, isReporting, isUnfinished, launched, launchFailed, machineLost, numberOf, received, stoppedByMachine, unassigned, UNCLAIMED_MS, wantsApproval } from "./state.ts";

// エンドポイント machine と定期ジョブが呼ぶレーンの部品。マシンの要求の照合と操作の記録が確定した後に呼び、レーンごとに別のトランザクションで書く。
// どれも何度呼んでも同じ結果になる。途中で外れた分は、次のハートビートが同じ一覧から続ける

// このマシンの終わっていないレーン。索引は候補を出すだけで、行を強い整合で読み直す（決定 14）
async function openLanes(db: Db, machineId: string): Promise<LaneRow[]> {
  const found: StoredRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.queryIndex("sprints", "machine-lanes", { partition: { column: "open_machine_id", value: machineId } }, { startKey });
    found.push(...page.items);
    startKey = page.lastKey;
  } while (startKey !== null);
  const rows = await Promise.all(found.map((r) => readLane(db, r as unknown as LaneRow)));
  return rows.flatMap((l) => (l !== null && !isEnded(l.row.state) && l.row.machine_id === machineId ? [l.row] : [])).sort((a, b) => (a.queued_at === b.queued_at ? a.lane_id.localeCompare(b.lane_id) : a.queued_at.localeCompare(b.queued_at)));
}

const atOf = (lane: LaneRow): SprintAt => ({ project_id: lane.project_id, sprint_id: lane.sprint_id });

type Pass = { readonly db: Db; readonly now: string; readonly nowMs: number; readonly log: Logger };

// 待ちのレーンを割り当て、チームとマシンの枠を同じトランザクションで取る。取れなければ待ちに残す
async function assign(pass: Pass, machine: MachineRow, lane: LaneRow): Promise<void> {
  const { db, now } = pass;
  const host = machine.lanes;
  // 始めた後にマシンの許しや NDF が変わったら、戻るまで割り当てない
  if (host === undefined || hostRefusal(host, [lane.repository]) !== null) return;
  // 始めた後にチームをオフにしたか、持ち主が席を失ったときも同じ
  if (!teamEnabled(machine, lane.team_id) || (await seatOf(db, lane.team_id as Id<"team">, machine.user_id as Id<"usr">)) === null) return;
  const project = await loadProject(db, lane.project_id);
  // 割り当ての移しと資格情報の差し替えの間は、新しい実行を始めない（I20）
  if (project === null || project.row.current_team_id !== lane.team_id || project.row.transfer_in_progress !== undefined || project.row.progress_db_rotation_pending) return;
  const extra: TransactItem[] = [
    {
      table: "projects",
      op: "check",
      key: { pk: projectPk(lane.project_id), sk: "PROJECT" },
      condition: cond.and(cond.eq("current_team_id", lane.team_id), cond.notExists("transfer_in_progress"), cond.eq("progress_db_rotation_pending", false)),
      onConflict: "rebuild",
    },
  ];
  const limits = new Map([
    [lane.team_id, await teamLaneLimit(db, lane.team_id)],
    [lane.machine_id, host.max_lanes],
  ]);
  await changeSprint(
    db,
    atOf(lane),
    now,
    (read) => {
      const row = read.lanes.get(lane.lane_id)?.row;
      const lanes = new Map([...read.lanes].map(([id, l]) => [id, l.row]));
      return row !== undefined && row.state === "waiting" && isReady(row, lanes) ? [assigned(row, now)] : [];
    },
    { limits, extra, log: pass.log },
  );
}

const pendingLaunch = (lane: LaneRow): boolean => lane.state === "assigned" && !isCanceling(lane);
const pendingInstruction = (lane: LaneRow): boolean => lane.state === "assigned" || isCanceling(lane) || answeredIssues(lane).length > 0;
const numbersOf = (lane: LaneRow): number[] => lane.issues.filter(isUnfinished).map((i) => numberOf(i.issue));

const watchedOf = (lane: LaneRow): WatchedLane => {
  const wanted = lane.issues.filter(wantsApproval).map((i) => numberOf(i.issue));
  return { lane_id: lane.lane_id, generation: lane.generation, repository: lane.repository, issues: numbersOf(lane), ...(wanted.length === 0 ? {} : { approvals_wanted: wanted }) };
};

export type LaneHeartbeat = { readonly lanes?: WatchedLane[]; readonly approvals_wanted?: WantedApproval[]; readonly has_lane_instructions?: true };

// セッションのコンテナの実行が待つ承認。この項目を載せない前の版と一時停止の間（waiting が無い）は、何も変えない
async function sessionHeartbeat(db: Db, machineId: string, waiting: readonly WaitingPlace[] | undefined, containers: HeartbeatContainers["sessions"], log: Logger): Promise<LaneHeartbeat> {
  if (waiting === undefined) return {};
  const { wanted, answered } = await sessionApprovalsHeartbeat(db, { machineId, waiting, containers, log });
  return { ...(wanted.length === 0 ? {} : { approvals_wanted: wanted.slice(0, WAITING_APPROVALS_MAX) }), ...(answered ? { has_lane_instructions: true as const } : {}) };
}

// ハートビートに載った進みを当て、受け取られない割り当てを戻し、待ちのレーンを待ち始めた順に割り当てる。
// 割り当てはマシンとつながっている間だけ行う（つながらないマシンに枠を持たせない）
async function lanesHeartbeat(db: Db, input: { readonly machine: MachineRow; readonly runs: readonly LaneRun[]; readonly waiting?: readonly WaitingPlace[] | undefined; readonly containers?: HeartbeatContainers["sessions"]; readonly paused: boolean; readonly nowMs: number; readonly log: Logger }): Promise<LaneHeartbeat> {
  const { machine, nowMs, log } = input;
  const session = await sessionHeartbeat(db, machine.machine_id, input.waiting, input.containers, log);
  const before = await openLanes(db, machine.machine_id);
  if (before.length === 0) return session;
  const now = new Date(nowMs).toISOString();
  const pass: Pass = { db, now, nowMs, log };
  const clock = { nowMs, skewMs: (machine.clock_skew_seconds ?? 0) * 1000 };
  for (const run of input.runs) {
    const lane = before.find((l) => l.lane_id === run.lane_id);
    if (lane === undefined) continue;
    await changeSprint(
      db,
      atOf(lane),
      now,
      (read) => {
        const row = read.lanes.get(run.lane_id)?.row;
        const change = row === undefined ? null : afterRun(row, run, clock);
        return change === null ? [] : [change];
      },
      { log },
    );
  }
  if (!input.paused) {
    // チームの枠は、ほかのマシンの受け取られない割り当てが持っていることもある
    const stale = await staleLanes(db, new Set(before.map((l) => l.team_id)), nowMs);
    for (const lane of stale) {
      await changeSprint(
        db,
        atOf(lane),
        now,
        (read) => {
          const row = read.lanes.get(lane.lane_id)?.row;
          return row !== undefined && isStale(row, nowMs) ? [unassigned(row, now)] : [];
        },
        { log },
      );
    }
    for (const lane of before) if (lane.state === "waiting") await assign(pass, machine, lane);
  }
  const after = await openLanes(db, machine.machine_id);
  const watched = after.filter(isReporting).slice(0, LANES_MAX);
  return {
    ...session,
    ...(watched.length === 0 ? {} : { lanes: watched.map(watchedOf) }),
    ...(after.some(pendingInstruction) ? { has_lane_instructions: true as const } : {}),
  };
}

const isStale = (lane: LaneRow, nowMs: number): boolean => lane.state === "assigned" && lane.received_at === undefined && lane.assigned_at !== undefined && nowMs - Date.parse(lane.assigned_at) >= UNCLAIMED_MS;

// チームの、割り当てから 10 分受け取られていないレーン
async function staleLanes(db: Db, teams: ReadonlySet<string>, nowMs: number): Promise<LaneRow[]> {
  const out: LaneRow[] = [];
  for (const team of teams) {
    let startKey: StoredRow | null = null;
    do {
      const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.queryIndex("sprints", "team-lanes", { partition: { column: "open_team_id", value: team } }, { startKey });
      const rows = await Promise.all(page.items.map((r) => readLane(db, r as unknown as LaneRow)));
      out.push(...rows.flatMap((l) => (l !== null && isStale(l.row, nowMs) ? [l.row] : [])));
      startKey = page.lastKey;
    } while (startKey !== null);
  }
  return out;
}

// 自分のマシンへの指示を、結果を受けるまで同じ形で返す。起動の指示は渡したことを記し、渡した後の取り消しは止める指示になる（I7）。
// 取り消しを求めたレーンには、止める指示だけを出す
async function laneInstructionsList(db: Db, machineId: string, nowMs: number, log: Logger): Promise<LaneInstruction[]> {
  const now = new Date(nowMs).toISOString();
  const out: LaneInstruction[] = await sessionAnswerInstructions(db, machineId, log);
  for (const lane of (await openLanes(db, machineId)).filter(pendingInstruction)) {
    const ident = { lane_id: lane.lane_id, generation: lane.generation, repository: lane.repository };
    if (isCanceling(lane)) out.push({ ...ident, kind: "stop", issues: numbersOf(lane) });
    else if (!pendingLaunch(lane)) out.push(...(await answerInstructions(db, lane, log)));
    if (!pendingLaunch(lane)) continue;
    const lanes = await changeSprint(
      db,
      atOf(lane),
      now,
      (read) => {
        const row = read.lanes.get(lane.lane_id)?.row;
        return row !== undefined && pendingLaunch(row) && row.received_at === undefined ? [received(row, now)] : [];
      },
      { log },
    );
    const row = lanes?.get(lane.lane_id);
    if (row === undefined || !pendingLaunch(row)) continue;
    const kind = row.issues.some((i) => !isUnfinished(i) || i.step !== undefined) ? "resume" : "start";
    out.push({ lane_id: row.lane_id, generation: row.generation, kind, repository: row.repository, issues: numbersOf(row) });
  }
  return out.slice(0, LANES_MAX);
}

// 起動の結果を受ける。前の世代の結果と、もう無いレーンの結果は closed で何も変えない（I7）。同じ結果の 2 回目は書かずに recorded
async function laneInstructionResults(db: Db, machine: Pick<MachineRow, "machine_id" | "clock_skew_seconds">, results: readonly LaneInstructionResult[], nowMs: number, log: Logger): Promise<("recorded" | "closed")[]> {
  const now = new Date(nowMs).toISOString();
  const clock = { nowMs, skewMs: (machine.clock_skew_seconds ?? 0) * 1000 };
  const lanes = new Map((await openLanes(db, machine.machine_id)).map((l) => [l.lane_id, l]));
  const out: ("recorded" | "closed")[] = [];
  for (const result of results) {
    if (result.state === "session_answer_failed") {
      out.push(await sessionAnswerFailed(db, machine.machine_id, result, now, log));
      continue;
    }
    const lane = lanes.get(result.lane_id);
    if (lane === undefined) out.push("closed");
    // 同じ要求の前の結果がレーンを書き替えていてもよいように、答えの結果は読み直してから当てる
    else if (result.state === "answer_failed") out.push(await answerFailed(db, (await readLane(db, lane))?.row ?? lane, result, now, log));
    else out.push(await recordResult(db, lane, result, clock, log));
  }
  return out;
}

async function recordResult(db: Db, lane: LaneRow, result: Exclude<LaneInstructionResult, { state: "answer_failed" | "session_answer_failed" }>, clock: { readonly nowMs: number; readonly skewMs: number }, log: Logger): Promise<"recorded" | "closed"> {
  const now = new Date(clock.nowMs).toISOString();
  const lanes = await changeSprint(
    db,
    atOf(lane),
    now,
    (read) => {
      const row = read.lanes.get(lane.lane_id)?.row;
      if (row === undefined || row.generation !== result.generation) return [];
      if (result.state === "stopped") return isCanceling(row) ? [stoppedByMachine(row, result, clock)] : [];
      if (row.state !== "assigned") return [];
      return [result.state === "launched" ? launched(row, now) : launchFailed(row, result.reason, result.text, now)];
    },
    { log },
  );
  // 並んだ書き込みに外れ続けた。記したと言わず、マシンに送り直させる
  if (lanes === null) throw new Error("指示の結果を書けない");
  const row = lanes.get(lane.lane_id);
  return row !== undefined && row.generation === result.generation && row.state !== "waiting" ? "recorded" : "closed";
}

// 承認資料を受けて、承認の依頼を作る。もう待っていない承認と前の世代は closed で何も変えない
async function laneApprovalsCreate(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: ApprovalRequest | SessionApprovalRequest, clock: Clock, log: Logger): Promise<"recorded" | "closed"> {
  if (!("lane_id" in request)) return createSessionApproval(db, machine, request, clock, log);
  const lane = (await openLanes(db, machine.machine_id)).find((l) => l.lane_id === request.lane_id);
  return lane === undefined ? "closed" : createApproval(db, lane, request, clock, log);
}

// 登録を解除したマシンのレーンを失敗にする（machine_lost）。後ろのレーンと、セッションの承認の依頼は取り消しになる
export async function failMachineLanes(db: Db, machineId: string, nowMs: number, log: Logger): Promise<void> {
  const now = new Date(nowMs).toISOString();
  for (const lane of await openLanes(db, machineId)) {
    const lanes = await changeSprint(
      db,
      atOf(lane),
      now,
      (read) => {
        const row = read.lanes.get(lane.lane_id)?.row;
        return row === undefined || isEnded(row.state) ? [] : [machineLost(row, now)];
      },
      { log },
    );
    if (lanes === null) throw new Error("マシンを失ったレーンを書けない");
  }
  await closeMachineApprovals(db, machineId, log);
}

// エンドポイント machine が使うレーンの部品の組
export type LaneMachineRoutes = {
  readonly heartbeat: typeof lanesHeartbeat;
  readonly instructions: typeof laneInstructionsList;
  readonly results: typeof laneInstructionResults;
  readonly approval: typeof laneApprovalsCreate;
};
export const laneMachineRoutes: LaneMachineRoutes = { heartbeat: lanesHeartbeat, instructions: laneInstructionsList, results: laneInstructionResults, approval: laneApprovalsCreate };

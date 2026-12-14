import { progressEventCodec } from "@nd-factory/contracts/rows/events";
import { approvalCodec, approvalKey } from "@nd-factory/contracts/rows/decisions";
import { issueRunKey, laneCodec, laneKey, laneSlotsCodec, laneSlotsKey, sprintCodec, sprintKey, type LaneRow, type SprintRow } from "@nd-factory/contracts/rows/sprints";
import { cond, type ConflictRule, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import { noticeWrites } from "../notices/create.ts";
import { load, loadAll, type Loaded, projectPk } from "../projects/rows.ts";
import { cancelFollowers, type EventDraft, holdsSlot, isEnded, type LaneChange, phaseOf, sprintStateOf } from "./state.ts";

// スプリントの表の行の読みと、レーンの状態が変わるときの書き込みの組み立て。
// レーン・枠・課題の印・スプリントの数え直し・事象・プロジェクトのスプリントの数・通知を、いつも 1 つのトランザクションにする

export type SprintAt = Pick<SprintRow, "project_id" | "sprint_id">;
export type SprintRead = { readonly sprint: Loaded<SprintRow>; readonly lanes: ReadonlyMap<string, Loaded<LaneRow>> };

export const lanesOf = (db: Db, at: SprintAt): Promise<Loaded<LaneRow>[]> => loadAll(db, laneCodec, projectPk(at.project_id), `LANE#${at.sprint_id}#`, "sprints");

export async function readSprint(db: Db, at: SprintAt): Promise<SprintRead | null> {
  const [sprint, lanes] = await Promise.all([load(db, sprintCodec, sprintKey(at), "sprints"), lanesOf(db, at)]);
  return sprint === null ? null : { sprint, lanes: new Map(lanes.map((l) => [l.row.lane_id, l])) };
}

export const readLane = (db: Db, at: Pick<LaneRow, "project_id" | "sprint_id" | "lane_id">): Promise<Loaded<LaneRow> | null> => load(db, laneCodec, laneKey(at), "sprints");

// 枠の範囲（チームかマシンの ID）ごとの上限。null は上限なし
export type SlotLimits = ReadonlyMap<string, number | null>;

// 枠の数の書き込み。増やすのは「上限より小さい」を条件にするので、並んだ割り当ては上限を超えない。
// 減らす側は、枠を持つ状態から離れるレーンの行の版の条件と同じトランザクションに入るので、2 回は減らない
async function slotWrites(db: Db, scope: string, delta: number, limit: number | null, onConflict: ConflictRule): Promise<TransactItem> {
  const key = laneSlotsKey({ scope });
  if (delta > 0 && (await db.get("sprints", key, true)) === null) {
    return putIfAbsent({ table: "sprints", item: rowToCreate(laneSlotsCodec, { scope, running: delta, version: 1 }), onConflict });
  }
  return {
    table: "sprints",
    op: "update",
    key,
    update: [
      { kind: "increment", path: "running", by: delta },
      { kind: "increment", path: "version", by: 1 },
    ],
    condition: cond.and(cond.exists("pk"), delta < 0 ? cond.ge("running", -delta) : limit === null ? cond.exists("running") : cond.le("running", limit - delta)),
    onConflict,
  };
}

// 終わっていないスプリントの数。設定の画面が読むプロジェクトの行の版も上げる（行全体の置き換えが数を巻き戻さないため）
export function runningSprints(projectId: string, by: 1 | -1, extra: TransactItem["condition"], onConflict: ConflictRule): TransactItem {
  return {
    table: "projects",
    op: "update",
    key: { pk: projectPk(projectId), sk: "PROJECT" },
    update: [
      { kind: "increment", path: "running_sprints", by },
      { kind: "increment", path: "version", by: 1 },
    ],
    condition: cond.and(cond.exists("pk"), extra),
    onConflict,
  };
}

const issueFree = (lane: LaneRow, issue: string): TransactItem => ({ table: "sprints", op: "delete", key: issueRunKey({ issue }), condition: cond.eq("lane_id", lane.lane_id), onConflict: "rebuild" });

function eventWrites(at: SprintAt, lastSeq: number, events: readonly EventDraft[], now: string): TransactItem[] {
  return events.map((event, k) =>
    putIfAbsent({ table: "events", item: rowToCreate(progressEventCodec, { ...event, project_id: at.project_id, sprint_id: at.sprint_id, seq: lastSeq + 1 + k, occurred_at: now }), onConflict: "rebuild" }),
  );
}

const approvalIds = (lane: LaneRow): string[] => lane.issues.flatMap((i) => i.approval?.id ?? []);

// レーンがもう待っていない承認の依頼を取り消す。答え終わった依頼は、答えの送達を決める。待ちを解く道（端末での答え・止まる・続き・取り消し・マシンの解除）のどれでも、ここを通る（I4）
async function approvalCancels(db: Db, before: LaneRow, next: LaneRow): Promise<TransactItem[]> {
  const kept = new Set(approvalIds(next));
  const gone = approvalIds(before).filter((id) => !kept.has(id));
  const reads = await Promise.all(gone.map((id) => load(db, approvalCodec, approvalKey({ project_id: before.project_id, approval_id: id }), "decisions")));
  return reads.flatMap((read) => {
    if (read === null) return [];
    if (read.row.state === "answered" && (read.row.delivery === "pending" || read.row.delivery === "delivering")) {
      // マシンが受け取った後に待ちが解けた。受け取る前か、レーンを取り消したときは、渡っていない
      const delivered = read.row.delivery === "delivering" && (next.state === "finished" || !isEnded(next.state));
      return [replaceRead({ table: "decisions", codec: approvalCodec, read, next: { ...read.row, delivery: delivered ? "delivered" : "failed" }, onConflict: "rebuild" })];
    }
    if (read.row.state !== "waiting") return [];
    const { waiting_since: _waiting, ...row } = read.row;
    return [replaceRead({ table: "decisions", codec: approvalCodec, read, next: { ...row, state: "canceled" }, onConflict: "rebuild" })];
  });
}

// 人が見なければ先へ進まない状態
const isHalted = (state: LaneRow["state"] | undefined): boolean => state === "stopped" || state === "failed";

export type BuiltChange = { readonly sprint: SprintRow; readonly lanes: ReadonlyMap<string, LaneRow>; readonly writes: readonly TransactItem[] };

// 変えたレーンから、確定する書き込みを組む。外れたら読み直して組み直す
export async function buildChange(db: Db, read: SprintRead, changes: readonly LaneChange[], now: string, opts: { readonly limits?: SlotLimits; readonly endReason?: string } = {}): Promise<BuiltChange> {
  const { sprint } = read;
  const lanes = new Map([...read.lanes].map(([id, l]) => [id, l.row]));
  for (const { lane } of changes) lanes.set(lane.lane_id, lane);
  const followers = cancelFollowers(lanes, now);
  for (const { lane } of followers) lanes.set(lane.lane_id, lane);
  const events = [...changes, ...followers].flatMap((c) => c.events);

  const writes: TransactItem[] = [];
  const slots = new Map<string, number>();
  for (const [id, before] of read.lanes) {
    const next = lanes.get(id) as LaneRow;
    if (next === before.row) continue;
    writes.push(replaceRead({ table: "sprints", codec: laneCodec, read: before, next, onConflict: "rebuild" }));
    writes.push(...(await approvalCancels(db, before.row, next)));
    if (isEnded(next.state) && !isEnded(before.row.state)) writes.push(...next.issues.map((i) => issueFree(next, i.issue)));
    const delta = Number(holdsSlot(next.state)) - Number(holdsSlot(before.row.state));
    if (delta !== 0) for (const scope of [next.team_id, next.machine_id]) slots.set(scope, (slots.get(scope) ?? 0) + delta);
  }
  for (const [scope, delta] of slots) if (delta !== 0) writes.push(await slotWrites(db, scope, delta, opts.limits?.get(scope) ?? null, "rebuild"));

  const all = [...lanes.values()];
  const state = sprintStateOf(lanes);
  const { phase: _phase, ...rest } = sprint.row;
  const phase = all.filter((l) => l.state === "running").map(phaseOf).find((p) => p !== undefined) ?? all.filter((l) => !isEnded(l.state)).map(phaseOf).find((p) => p !== undefined);
  const ends = (state === "finished" || state === "canceled") && sprint.row.ended_at === undefined;
  const reason = opts.endReason ?? all.find((l) => l.cancel_requested !== undefined)?.cancel_requested?.reason ?? all.find((l) => l.state === "failed")?.stop_reason;
  const next: SprintRow = {
    ...rest,
    state,
    lanes: { finished: all.filter((l) => l.state === "finished").length, failed: all.filter((l) => l.state === "failed").length, total: all.length },
    ...(phase === undefined ? {} : { phase }),
    ...(ends ? { ended_at: now, ...(state === "canceled" && reason !== undefined ? { end_reason: reason } : {}) } : {}),
    updated_at: now,
    last_seq: sprint.row.last_seq + events.length,
  };
  // 状態が変わるときは必ず事象がある。スプリントの行の版を条件に入れるので、並んだ別のレーンの変わりと数え直しが食い違わない
  if (events.length > 0) {
    writes.push(replaceRead({ table: "sprints", codec: sprintCodec, read: sprint, next, onConflict: "rebuild" }), ...eventWrites(next, sprint.row.last_seq, events, now));
    if (ends) writes.push(runningSprints(next.project_id, -1, cond.gt("running_sprints", 0), "rebuild"));
    // 終わりと止まりを知らせる。1 回の変わりで何本止まっても 1 通にし、取り消しは知らせない
    const halted = [...lanes].filter(([id, lane]) => isHalted(lane.state) && !isHalted(read.lanes.get(id)?.row.state)).map(([, lane]) => lane);
    const kind = ends && state === "finished" ? "sprint_finished" : halted.length > 0 ? "sprint_stopped" : null;
    if (kind !== null) {
      const told = (kind === "sprint_finished" ? all : halted).flatMap((l) => l.issues).filter((i) => (kind === "sprint_finished" ? i.state !== "dropped" : i.state === "stopped" || i.state === "failed"));
      // 選んだ順に並べる
      const issues = told.sort((a, b) => next.issues.indexOf(a.issue) - next.issues.indexOf(b.issue));
      writes.push(...(await noticeWrites(db, { project_id: next.project_id, kind, target_id: next.sprint_id, started_by: next.started_by, issues }, now)));
    }
  }
  return { sprint: events.length > 0 ? next : sprint.row, lanes, writes };
}

const ATTEMPTS = 3;

// マシンの要求と定期ジョブの書き込み（dispatch を通らない）。edit は読んだ行から変わりを作り、変わらなければ空を返す。
// 並んだ書き込みに外れたら読み直して組み直し、ATTEMPTS 回で諦めて null を返す（次の回が同じ所から続ける）
export async function changeSprint(
  db: Db,
  at: SprintAt,
  now: string,
  edit: (read: SprintRead) => readonly LaneChange[],
  opts: { readonly limits?: SlotLimits; readonly endReason?: string; readonly extra?: readonly TransactItem[]; readonly log?: Logger } = {},
): Promise<ReadonlyMap<string, LaneRow> | null> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const read = await readSprint(db, at);
    if (read === null) return null;
    const changes = edit(read);
    const built = await buildChange(db, read, changes, now, opts);
    if (built.writes.length === 0) return built.lanes;
    if ((await writeAtomically(db, [...built.writes, ...(opts.extra ?? [])], opts.log)).ok) return built.lanes;
  }
  return null;
}

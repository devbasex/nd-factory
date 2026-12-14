import { progressEventCodec } from "@nd-factory/contracts/rows/events";
import { type LaneRow, type SprintRow, sprintCodec, sprintKey, sprintRefCodec, sprintRefKey } from "@nd-factory/contracts/rows/sprints";
import { seqKey } from "@nd-factory/contracts/rows/common";
import type { Target } from "@nd-factory/core/authorize";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { waitingApprovals } from "../decisions/waiting.ts";
import { wakeMachines } from "../local/wake.ts";
import { ONLINE_WINDOW_MS } from "../machines/limits.ts";
import { readMachine } from "../machines/rows.ts";
import { load, parsed, personOf, projectPk, projectTargetOf } from "../projects/rows.ts";
import { failed, pageOf } from "../teams/rules.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { displayNameOf } from "../teams/seats.ts";
import type { SprintModuleDeps } from "./index.ts";
import { lanesOf } from "./rows.ts";
import { isCanceling, isEnded, phaseOf } from "./state.ts";

// sprints.list・sprints.get・lanes.list・progress_events.list・waiting_counts.get

const DEFAULT_LIMIT = 50;
// 待ち始めたか取り消しを求めたばかりのレーンを、画面が読んだときにマシンを起こす長さ（始める操作の中では確定の前にしか起こせない）
const WAKE_WINDOW_MS = 30_000;

type Page = { readonly limit?: number; readonly cursor?: string };
const NOT_FOUND = { result: failed(404, "not_found"), writes: [] };

// スプリントの ID だけを持つ要素の対象。引き当ての行を強い整合で読むので、始めた直後も見つかる
export async function sprintTargetOf(db: Db, value: unknown): Promise<Target | null> {
  const ref = typeof value === "string" ? await load(db, sprintRefCodec, sprintRefKey({ sprint_id: value }), "sprints") : null;
  return ref === null ? null : projectTargetOf(db, ref.row.project_id);
}

const sprintView = (row: SprintRow) => ({
  sprint_id: row.sprint_id,
  project_id: row.project_id,
  title: row.title,
  issues: row.issues,
  state: row.state,
  started_by: row.started_by,
  // オーガナイザーからの開始（#10）はまだ無い
  organizer_id: null,
  started_at: row.started_at,
  ended_at: row.ended_at ?? null,
  end_reason: row.end_reason ?? null,
  lanes: row.lanes,
  phase: row.phase ?? null,
  updated_at: row.updated_at,
  version: row.version,
});

// 1 つのプロジェクトのスプリントを、cursor より前から新しい順に count 件まで
async function newestSprints(db: Db, projectId: string, states: readonly string[] | undefined, cursor: string | undefined, count: number): Promise<SprintRow[]> {
  const out: SprintRow[] = [];
  const sort = cursor === undefined ? ({ column: "sk", op: "begins_with", value: "SPRINT#" } as const) : ({ column: "sk", op: "between", low: "SPRINT#", high: `SPRINT#${cursor}` } as const);
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("sprints", { partition: { column: "pk", value: projectPk(projectId) }, sort }, { consistent: true, descending: true, startKey });
    out.push(...page.items.map((raw) => parsed(sprintCodec, raw).row).filter((r) => r.sprint_id !== cursor && (states === undefined || states.includes(r.state))));
    startKey = page.lastKey;
  } while (startKey !== null && out.length < count);
  return out.slice(0, count);
}

// 見えるプロジェクトをまたいで新しい順。ID が時刻の順に並ぶので、カーソルは最後の行の ID だけで足りる
export const sprintsListHandler =
  (deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Page & { readonly project_ids?: readonly string[]; readonly states?: readonly string[] };
    const visible = await deps.visibleProjects(ctx.principal);
    // 見えないプロジェクトを指したら、無いプロジェクトと同じ応答にする（I2）
    if (item.project_ids?.some((id) => !visible.includes(id as Id<"prj">))) return NOT_FOUND;
    const limit = item.limit ?? DEFAULT_LIMIT;
    const found = await Promise.all([...new Set(item.project_ids ?? visible)].map((id) => newestSprints(ctx.db, id, item.states, item.cursor, limit + 1)));
    const rows = found.flat().sort((a, b) => (a.sprint_id < b.sprint_id ? 1 : -1));
    const items = rows.slice(0, limit);
    return { result: { ok: true, items: items.map(sprintView), next_cursor: rows.length > limit ? (items.at(-1)?.sprint_id ?? null) : null }, writes: [] };
  };

export const sprintsGetHandler =
  (_deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const { sprint_id } = raw as { readonly sprint_id: string };
    const sprint = ctx.authz.projectId === null ? null : await load(ctx.db, sprintCodec, sprintKey({ project_id: ctx.authz.projectId, sprint_id }), "sprints");
    if (sprint === null) return NOT_FOUND;
    const { row } = sprint;
    const name = await displayNameOf(ctx.db, row.started_by as Id<"usr">);
    return { result: { ok: true, item: { ...sprintView(row), place: row.place, inference: row.inference, started_by_name: name || row.started_by } }, writes: [] };
  };

const money = (minor: number | undefined) => (minor === undefined ? null : { amount_minor: minor, currency: "USD" });

// 止まった理由の文は、マシンの持ち主本人のログインにだけ出す（検査の出力やパスが入りうる）
function laneView(row: LaneRow, mine: boolean, offlineSince: string | null) {
  return {
    lane_id: row.lane_id,
    project_id: row.project_id,
    sprint_id: row.sprint_id,
    repository: row.repository,
    state: row.state,
    phase: phaseOf(row) ?? null,
    after: row.after,
    issues: row.issues.map((i) => ({
      issue: i.issue,
      state: i.state,
      step: i.step ?? null,
      pull_request: i.pr === undefined ? null : `https://github.com/${row.repository}/pull/${i.pr}`,
      stop_reason: i.stop_reason ?? null,
      stop_text: mine ? (i.stop_text ?? null) : null,
      stop_config_dir: mine ? (i.stop_config_dir ?? null) : null,
      stop_resets_at: mine ? (i.stop_resets_at ?? null) : null,
      unmet: i.unmet ?? [],
      unreadable: i.unreadable ?? null,
      attach: mine ? (i.attach ?? null) : null,
      usd: money(i.usd_minor),
    })),
    stop_reason: row.stop_reason ?? null,
    status_unreadable: row.status_unreadable,
    offline_since: offlineSince,
    canceling: isCanceling(row),
    can_resume: mine && row.state === "stopped" && !isCanceling(row),
    updated_at: row.updated_at,
    version: row.version,
  };
}

// マシンが 600 秒つながらないとき、最後に届いた時刻。レーンの状態は変えない
async function offlineSince(db: Db, lanes: readonly LaneRow[], nowMs: number): Promise<string | null> {
  const open = lanes.find((l) => !isEnded(l.state));
  if (open === undefined) return null;
  const machine = await readMachine(db, open.owner_id as Id<"usr">, open.machine_id as Id<"mch">);
  const last = machine?.last_heartbeat_at ?? open.queued_at;
  return machine?.state === "online" && nowMs - Date.parse(last) <= ONLINE_WINDOW_MS ? null : last;
}

export const isMine = (ctx: HandlerContext, row: LaneRow): boolean => ctx.principal.kind === "human" && ctx.principal.userId === row.owner_id;

type ScopeItem = Page & { readonly project_ids: readonly [string]; readonly sprint_id: string };

export const lanesListHandler =
  (deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ScopeItem;
    const rows = (await lanesOf(ctx.db, { project_id: item.project_ids[0], sprint_id: item.sprint_id })).map((l) => l.row);
    const nowMs = ctx.clock.epochMs();
    // スプリントのレーンは、どれも同じマシンで流れる
    const since = await offlineSince(ctx.db, rows, nowMs);
    const fresh = rows.find((r) => (isCanceling(r) && nowMs - Date.parse(r.updated_at) < WAKE_WINDOW_MS) || (r.state === "waiting" && isMine(ctx, r) && nowMs - Date.parse(r.queued_at) < WAKE_WINDOW_MS));
    if (fresh !== undefined) await wakeMachines(deps, ctx.db, fresh.owner_id as Id<"usr">, { type: "wake", machineId: fresh.machine_id });
    const page = pageOf(rows, (r) => r.lane_id, item);
    return { result: { ok: true, items: page.items.map((r) => laneView(r, isMine(ctx, r), isEnded(r.state) ? null : since)), next_cursor: page.next_cursor }, writes: [] };
  };

export const progressEventsListHandler =
  (_deps: SprintModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as ScopeItem;
    if (item.cursor !== undefined && !/^[1-9]\d{0,9}$/.test(item.cursor)) return { result: failed(400, "item_invalid"), writes: [] };
    const limit = item.limit ?? DEFAULT_LIMIT;
    const partition = { column: "pk", value: `${projectPk(item.project_ids[0])}#SPRINT#${item.sprint_id}` } as const;
    const sort = item.cursor === undefined ? ({ column: "sk", op: "begins_with", value: "SEQ#" } as const) : ({ column: "sk", op: "<", value: `SEQ#${seqKey(Number(item.cursor))}` } as const);
    const page = await ctx.db.query("events", { partition, sort }, { consistent: true, descending: true, limit: limit + 1 });
    const rows = page.items.map((r) => parsed(progressEventCodec, r).row);
    const items = rows.slice(0, limit);
    return {
      result: {
        ok: true,
        items: items.map((r) => ({ project_id: r.project_id, sprint_id: r.sprint_id, lane_id: r.lane_id, seq: r.seq, kind: r.kind, occurred_at: r.occurred_at, issue: r.issue ?? null, step: r.step ?? null, pr: r.pr ?? null })),
        next_cursor: rows.length > limit ? String(items.at(-1)?.seq) : null,
      },
      writes: [],
    };
  };

// 見えるプロジェクトの終わっていないレーンの候補。席のあるチームの索引から引くので、書いた直後は遅れることがある
export async function visibleOpenLanes(deps: Pick<SprintModuleDeps, "visibleProjects">, ctx: HandlerContext): Promise<StoredRow[]> {
  const visible = new Set<string>(await deps.visibleProjects(ctx.principal));
  const teams = visible.size === 0 ? [] : await createSeatsOf(ctx.db)(personOf(ctx));
  const out: StoredRow[] = [];
  for (const { teamId } of teams) {
    let startKey: StoredRow | null = null;
    do {
      const page: { items: StoredRow[]; lastKey: StoredRow | null } = await ctx.db.queryIndex("sprints", "team-lanes", { partition: { column: "open_team_id", value: teamId } }, { startKey });
      out.push(...page.items.filter((r) => visible.has(String(r["project_id"]))));
      startKey = page.lastKey;
    } while (startKey !== null);
  }
  return out;
}

// 人を待つ課題の数。止まったオーガナイザー（#10）はまだ無いので 0
export const waitingCountsGetHandler =
  (deps: SprintModuleDeps): Handler =>
  async (_raw, ctx) => {
    const inLanes = (await visibleOpenLanes(deps, ctx)).reduce((sum, r) => sum + Number(r["waiting_issues"] ?? 0), 0);
    // セッションの承認はレーンを持たないので、依頼の行から数える
    const approvals = await Promise.all((await deps.visibleProjects(ctx.principal)).map((id) => waitingApprovals(ctx.db, id)));
    const waiting = inLanes + approvals.flat().filter((row) => row.origin !== undefined).length;
    return { result: { ok: true, item: { waiting, stopped: 0 } }, writes: [] };
  };

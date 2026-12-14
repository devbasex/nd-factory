import { type AnswerRow, answerCodec, answerKey, approvalCodec, approvalRefCodec, approvalRefKey, type ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import { HOST_CONTAINER_ID } from "@nd-factory/contracts/rows/local";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import type { LaneRow } from "@nd-factory/contracts/rows/sprints";
import type { Target } from "@nd-factory/core/authorize";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { load, loadAll, parsed, projectPk, projectTargetOf } from "../projects/rows.ts";
import { isMine, visibleOpenLanes } from "../sprints/reads.ts";
import { readLane } from "../sprints/rows.ts";
import { awaiting } from "../sprints/state.ts";
import { DEFAULT_PAGE_LIMIT, failed, pageOf } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";
import type { DecisionModuleDeps } from "./index.ts";
import { readMaterial } from "./material.ts";
import { sessionWaits } from "./session.ts";
import { loadApproval, waitingApprovals } from "./waiting.ts";

// approvals.list・approvals.get・stopped_issues.list

type Page = { readonly limit?: number; readonly cursor?: string };
const NOT_FOUND = { result: failed(404, "not_found"), writes: [] };

// 依頼の ID だけを持つ要素の対象。引き当ての行を強い整合で読む
export async function approvalTargetOf(db: Db, value: unknown): Promise<Target | null> {
  const ref = typeof value === "string" ? await load(db, approvalRefCodec, approvalRefKey({ approval_id: value }), "decisions") : null;
  return ref === null ? null : projectTargetOf(db, ref.row.project_id);
}

// 待っている実行の置き場。レーンはホストで流れる。持ち主本人にだけ返す
async function placeOf(ctx: HandlerContext, row: ApprovalRow, known?: LaneRow) {
  const { origin } = row;
  if (ctx.principal.kind !== "human") return null;
  if (origin !== undefined) return origin.owner_id === ctx.principal.userId ? { machine_id: origin.machine_id, container_id: origin.container_id, repository: origin.repository } : null;
  const lane = known ?? (await laneOf(ctx.db, row));
  return lane !== null && isMine(ctx, lane) ? { machine_id: lane.machine_id, container_id: HOST_CONTAINER_ID, repository: lane.repository } : null;
}

async function laneOf(db: Db, { project_id, sprint_id, lane_id }: ApprovalRow): Promise<LaneRow | null> {
  return sprint_id === undefined || lane_id === undefined ? null : ((await readLane(db, { project_id, sprint_id, lane_id }))?.row ?? null);
}

const listView = (row: ApprovalRow, place: Awaited<ReturnType<typeof placeOf>>) => ({
  approval_id: row.approval_id,
  gate: row.gate,
  project_id: row.project_id,
  sprint_id: row.sprint_id ?? null,
  // オーガナイザーからの開始（#10）はまだ無い
  organizer_id: null,
  organizer_title: null,
  issues: row.issue === undefined ? [] : [row.issue],
  title: row.title,
  state: row.state,
  waiting_since: row.waiting_since ?? null,
  version: row.version,
  place,
});
const listViews = (ctx: HandlerContext, rows: readonly ApprovalRow[]) => Promise.all(rows.map(async (row) => listView(row, await placeOf(ctx, row))));

// 1 つのプロジェクトの依頼を、cursor より前から新しい順に count 件まで。同じ区切りにある答えの行は飛ばす
async function newestApprovals(db: Db, projectId: string, wanted: (row: ApprovalRow) => boolean, cursor: string | undefined, count: number): Promise<ApprovalRow[]> {
  const out: ApprovalRow[] = [];
  const sort = cursor === undefined ? ({ column: "sk", op: "begins_with", value: "APPROVAL#" } as const) : ({ column: "sk", op: "between", low: "APPROVAL#", high: `APPROVAL#${cursor}` } as const);
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("decisions", { partition: { column: "pk", value: projectPk(projectId) }, sort }, { consistent: true, descending: true, startKey });
    const rows = page.items.filter((raw) => !String(raw["sk"]).includes("#ANSWER#")).map((raw) => parsed(approvalCodec, raw).row);
    out.push(...rows.filter((r) => r.approval_id !== cursor && wanted(r)));
    startKey = page.lastKey;
  } while (startKey !== null && out.length < count);
  return out.slice(0, count);
}

// 待っている依頼は古い順、ほかは新しい順。依頼の ID が時刻の順に並ぶので、カーソルは最後の行の ID だけで足りる
export const approvalsListHandler =
  (deps: DecisionModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Page & { readonly project_ids?: readonly string[]; readonly state?: ApprovalRow["state"]; readonly sprint_id?: string };
    const visible = await deps.visibleProjects(ctx.principal);
    // 見えないプロジェクトを指したら、無いプロジェクトと同じ応答にする（I2）
    if (item.project_ids?.some((id) => !visible.includes(id as Id<"prj">))) return NOT_FOUND;
    const projects = [...new Set<string>(item.project_ids ?? visible)];
    const inSprint = (row: ApprovalRow): boolean => item.sprint_id === undefined || row.sprint_id === item.sprint_id;
    if (item.state === "waiting") {
      const rows = (await Promise.all(projects.map((id) => waitingApprovals(ctx.db, id)))).flat().filter(inSprint);
      const page = pageOf(rows, (r) => r.approval_id, item);
      return { result: { ok: true, items: await listViews(ctx, page.items), next_cursor: page.next_cursor }, writes: [] };
    }
    const limit = item.limit ?? DEFAULT_PAGE_LIMIT;
    const wanted = (row: ApprovalRow): boolean => inSprint(row) && (item.state === undefined || row.state === item.state);
    const rows = (await Promise.all(projects.map((id) => newestApprovals(ctx.db, id, wanted, item.cursor, limit + 1)))).flat().sort((a, b) => (a.approval_id < b.approval_id ? 1 : -1));
    const items = rows.slice(0, limit);
    return { result: { ok: true, items: await listViews(ctx, items), next_cursor: rows.length > limit ? (items.at(-1)?.approval_id ?? null) : null }, writes: [] };
  };

// 課題の Pull Request の今の値。要約値に入れないので、読むたびに GitHub へ聞く。読めなくても承認資料は見せる
async function pullRequestOf(deps: DecisionModuleDeps, db: Db, projectId: string, name: string, number: number) {
  const url = `https://github.com/${name}/pull/${number}`;
  const repository = (await loadAll(db, repositoryCodec, projectPk(projectId), "REPO#")).find((r) => r.row.github_repo.toLowerCase() === name.toLowerCase()) ?? null;
  if (repository === null || deps.github === null) return { url, github: null };
  try {
    const found = await deps.github.pullRequest(repository.row.installation_id, repository.row.github_repo, number);
    return { url, github: found === "unreadable" ? null : found };
  } catch {
    return { url, github: null };
  }
}

async function answerOf(db: Db, row: ApprovalRow) {
  const answer = row.answer_id === undefined ? null : await load<AnswerRow>(db, answerCodec, answerKey({ project_id: row.project_id, parent_id: row.approval_id, answer_id: row.answer_id }), "decisions");
  if (answer === null) return null;
  const { word, reason, option, answered_by: by, answered_at } = answer.row;
  return { word, reason: reason ?? null, option: option ?? null, answered_by_name: (await displayNameOf(db, by.user_id as Id<"usr">)) || by.user_id, answered_at };
}

export const approvalsGetHandler =
  (deps: DecisionModuleDeps): Handler =>
  async (raw, ctx) => {
    const { approval_id } = raw as { readonly approval_id: string };
    const approval = ctx.authz.projectId === null ? null : await loadApproval(ctx.db, ctx.authz.projectId, approval_id);
    if (approval === null) return NOT_FOUND;
    const { row } = approval;
    const lane = await laneOf(ctx.db, row);
    const repository = lane?.repository ?? row.origin?.repository;
    if (repository === undefined) return NOT_FOUND;
    const number = lane?.issues.find((i) => i.issue === row.issue)?.pr ?? row.pr;
    const [material, answer, pullRequest, place, waits] = await Promise.all([
      readMaterial(ctx.db, approval_id),
      answerOf(ctx.db, row),
      number === undefined ? null : pullRequestOf(deps, ctx.db, row.project_id, repository, number),
      placeOf(ctx, row, lane ?? undefined),
      lane === null ? sessionWaits(ctx.db, row).then((open) => open !== null) : awaiting(lane, approval_id) !== undefined,
    ]);
    return {
      result: {
        ok: true,
        item: {
          ...listView(row, place),
          lane_id: row.lane_id ?? null,
          delivery: row.delivery ?? null,
          delivery_reason: row.delivery_reason ?? null,
          // 置き場は、持ち主本人のログインにだけ返る
          delivery_text: place === null ? null : (row.delivery_text ?? null),
          can_answer: place !== null && row.state === "waiting" && waits,
          material_digest: row.material_digest,
          material,
          pull_request: pullRequest,
          issue_request: null,
          answer,
        },
      },
      writes: [],
    };
  };

// 見えるプロジェクトの、止まった課題。理由の文は、マシンの持ち主本人のログインにだけ出す（検査の出力やパスが入りうる）
export const stoppedIssuesListHandler =
  (deps: DecisionModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as Page & { readonly project_ids?: readonly string[] };
    const visible = await deps.visibleProjects(ctx.principal);
    if (item.project_ids?.some((id) => !visible.includes(id as Id<"prj">))) return NOT_FOUND;
    const found = (await visibleOpenLanes(deps, ctx)).filter((r) => item.project_ids === undefined || item.project_ids.includes(String(r["project_id"])));
    const lanes = await Promise.all(found.map((r) => readLane(ctx.db, r as unknown as LaneRow)));
    const rows = lanes.flatMap((lane) =>
      (lane?.row.issues ?? [])
        .filter((i) => i.state === "stopped")
        .map((i) => ({
          issue: i.issue,
          project_id: lane!.row.project_id,
          sprint_id: lane!.row.sprint_id,
          lane_id: lane!.row.lane_id,
          step: i.step ?? null,
          stop_reason: i.stop_reason ?? null,
          stop_text: isMine(ctx, lane!.row) ? (i.stop_text ?? null) : null,
          updated_at: lane!.row.updated_at,
        })),
    );
    const page = pageOf(rows, (r) => r.issue, item);
    return { result: { ok: true, items: page.items, next_cursor: page.next_cursor }, writes: [] };
  };

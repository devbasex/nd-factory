import { type AnswerRow, answerCodec, answerKey, approvalCodec, approvalRefCodec, approvalRefKey, type ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import type { Target } from "@nd-factory/core/authorize";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { load, loadAll, parsed, projectPk, projectTargetOf } from "../projects/rows.ts";
import { DEFAULT_PAGE_LIMIT, failed, pageOf } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";
import type { DecisionModuleDeps } from "./index.ts";
import { readMaterial } from "./material.ts";
import { sessionWaits } from "./session.ts";
import { loadApproval, stateOf, waitingApprovals } from "./waiting.ts";

// waiting_counts.get・approvals.list・approvals.get

type Page = { readonly limit?: number; readonly cursor?: string };
const NOT_FOUND = { result: failed(404, "not_found"), writes: [] };

// 依頼の ID だけを持つ要素の対象。引き当ての行を強い整合で読む
export async function approvalTargetOf(db: Db, value: unknown): Promise<Target | null> {
  const ref = typeof value === "string" ? await load(db, approvalRefCodec, approvalRefKey({ approval_id: value }), "decisions") : null;
  return ref === null ? null : projectTargetOf(db, ref.row.project_id);
}

// 待っている実行の置き場。持ち主本人にだけ返す
function placeOf(ctx: HandlerContext, { origin }: ApprovalRow) {
  if (ctx.principal.kind !== "human" || origin?.owner_id !== ctx.principal.userId) return null;
  return { machine_id: origin.machine_id, container_id: origin.container_id, repository: origin.repository };
}

const listView = (ctx: HandlerContext, row: ApprovalRow) => ({
  approval_id: row.approval_id,
  gate: row.gate,
  project_id: row.project_id,
  // オーガナイザーからの開始（#10）はまだ無い
  organizer_id: null,
  organizer_title: null,
  issues: row.issue === undefined ? [] : [row.issue],
  title: row.title,
  state: stateOf(row),
  waiting_since: row.waiting_since ?? null,
  version: row.version,
  place: placeOf(ctx, row),
});

// 枠のバッジの数。一覧と同じく、見えるプロジェクトの待っている依頼を数える。止まったオーガナイザーは #10 が足すまで 0 件
export const waitingCountsGetHandler =
  (deps: DecisionModuleDeps): Handler =>
  async (_raw, ctx) => {
    const waiting = await Promise.all((await deps.visibleProjects(ctx.principal)).map((id) => waitingApprovals(ctx.db, id)));
    return { result: { ok: true, item: { waiting: waiting.flat().length, stopped: 0 } }, writes: [] };
  };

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
    const item = raw as Page & { readonly project_ids?: readonly string[]; readonly state?: ApprovalRow["state"] };
    const visible = await deps.visibleProjects(ctx.principal);
    // 見えないプロジェクトを指したら、無いプロジェクトと同じ応答にする（I2）
    if (item.project_ids?.some((id) => !visible.includes(id as Id<"prj">))) return NOT_FOUND;
    const projects = [...new Set<string>(item.project_ids ?? visible)];
    if (item.state === "waiting") {
      const rows = (await Promise.all(projects.map((id) => waitingApprovals(ctx.db, id)))).flat();
      const page = pageOf(rows, (r) => r.approval_id, item);
      return { result: { ok: true, items: page.items.map((row) => listView(ctx, row)), next_cursor: page.next_cursor }, writes: [] };
    }
    const limit = item.limit ?? DEFAULT_PAGE_LIMIT;
    const wanted = (row: ApprovalRow): boolean => item.state === undefined || stateOf(row) === item.state;
    const rows = (await Promise.all(projects.map((id) => newestApprovals(ctx.db, id, wanted, item.cursor, limit + 1)))).flat().sort((a, b) => (a.approval_id < b.approval_id ? 1 : -1));
    const items = rows.slice(0, limit);
    return { result: { ok: true, items: items.map((row) => listView(ctx, row)), next_cursor: rows.length > limit ? (items.at(-1)?.approval_id ?? null) : null }, writes: [] };
  };

// Issue の Pull Request の今の値。要約値に入れないので、読むたびに GitHub へ聞く。読めなくても承認資料は見せる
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
    // 廃止したスプリントの依頼は置き場を持たないので、Issue のリポジトリを使う
    const repository = row.origin?.repository ?? row.issue?.split("#")[0];
    const place = placeOf(ctx, row);
    const [material, answer, pullRequest, waits] = await Promise.all([
      readMaterial(ctx.db, approval_id),
      answerOf(ctx.db, row),
      repository === undefined || row.pr === undefined ? null : pullRequestOf(deps, ctx.db, row.project_id, repository, row.pr),
      sessionWaits(ctx.db, row),
    ]);
    return {
      result: {
        ok: true,
        item: {
          ...listView(ctx, row),
          delivery: row.delivery ?? null,
          delivery_reason: row.delivery_reason ?? null,
          // 置き場は、持ち主本人のログインにだけ返る
          delivery_text: place === null ? null : (row.delivery_text ?? null),
          can_answer: place !== null && row.state === "waiting" && waits !== null,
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

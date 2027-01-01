import { type AnswerRow, answerCodec, answerKey, approvalCodec, approvalRefCodec, approvalRefKey, type ApprovalRow, triagedBy, triageReasonOf } from "@nd-factory/contracts/rows/decisions";
import type { Principal } from "@nd-factory/core/auth";
import type { Target } from "@nd-factory/core/authorize";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Handler, HandlerContext } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { load, parsed, personOf, projectPk, projectTargetOf, sharedVisibleProjects } from "../projects/rows.ts";
import { DEFAULT_PAGE_LIMIT, failed, pageOf } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";
import { WAKE_WINDOW_MS } from "../local/inputs.ts";
import { wakeMachines } from "../local/wake.ts";
import { actionableHoldOf, answerableNow, type AwaitReads, handledElsewhereOf, type Hold, notWaitedOf, pullRequestOf, pullTitlesOf, repositoryOf, requestWithheldReason, sharedAwaitReads } from "./answerable.ts";
import type { DecisionModuleDeps } from "./index.ts";
import { readMaterial, readRelay } from "./material.ts";
import { canRead, isOwnerLogin, loadApproval, soleReaderOf, stateOf, waitingApprovals } from "./waiting.ts";

// waiting_counts.get・approvals.list・approvals.get

type Page = { readonly limit?: number; readonly cursor?: string };
const NOT_FOUND = { result: failed(404, "not_found"), writes: [] };

// 依頼の ID だけを持つ要素の対象。引き当ての行を強い整合で読む。読めない依頼（canRead）は、無い依頼と同じに null とし、どの操作の認可でも 404 にする
export async function approvalTargetOf(db: Db, value: unknown, principal: Principal): Promise<Target | null> {
  const ref = typeof value === "string" ? await load(db, approvalRefCodec, approvalRefKey({ approval_id: value }), "decisions") : null;
  const approval = ref === null ? null : await loadApproval(db, ref.row.project_id, ref.row.approval_id);
  if (approval === null || !canRead(principal, approval.row)) return null;
  const target = await projectTargetOf(db, approval.row.project_id);
  const ownerId = soleReaderOf(approval.row);
  return target?.kind === "project" && ownerId !== undefined ? { ...target, ownerId } : target;
}

// 待っている実行の置き場。持ち主本人にだけ返す
function placeOf(ctx: HandlerContext, row: ApprovalRow) {
  const { origin } = row;
  if (origin === undefined || !isOwnerLogin(ctx.principal, row)) return null;
  return { machine_id: origin.machine_id, container_id: origin.container_id, repository: origin.repository };
}

const listView = (ctx: HandlerContext, row: ApprovalRow, answerable: boolean, hold: Hold | null) => ({
  approval_id: row.approval_id,
  gate: row.gate,
  project_id: row.project_id,
  // オーガナイザーからの開始（#10）はまだ無い
  organizer_id: null,
  organizer_title: null,
  issues: row.issue === undefined ? [] : [row.issue],
  title: row.title,
  estimate: row.estimate ?? null,
  reasked: row.reasked === true,
  state: stateOf(row),
  waiting_since: row.waiting_since ?? null,
  version: row.version,
  place: placeOf(ctx, row),
  answerable,
  hold,
  issuer: row.issuer ?? null,
  unconfirmed: row.unconfirmed ?? null,
  pr: row.pr ?? null,
  material_digest: row.material_digest,
});

const AWAIT_READS = Symbol("decisions.await_reads");

// 1 回の要求の要素どうしで使い回す、待ちの印とリポジトリの読み手
function awaitReadsOf({ requestScope }: HandlerContext): AwaitReads {
  const shared = (requestScope.get(AWAIT_READS) as AwaitReads | undefined) ?? sharedAwaitReads();
  requestScope.set(AWAIT_READS, shared);
  return shared;
}

// 一覧の行。どの行も、人が今答えられるかを同じ判定で添える。waiting は行のプロジェクトの待っている依頼で、同じ承認を後から出し直した依頼を探す
const listViews = (deps: DecisionModuleDeps, ctx: HandlerContext, rows: readonly ApprovalRow[], waiting: readonly ApprovalRow[]) =>
  Promise.all(
    rows.map(async (row) => {
      const nowMs = ctx.clock.epochMs();
      const reads = awaitReadsOf(ctx);
      const triaged_by = stateOf(row) === "waiting" ? triagedBy(row, nowMs, await reads.disconnectionsOfRow(ctx.db, row, nowMs)) : null;
      const asking = { ...deps, db: ctx.db, reads };
      const [answerable, hold] = await Promise.all([answerableNow(asking, row, waiting, nowMs), actionableHoldOf(asking, row, waiting)]);
      return { ...listView(ctx, row, answerable, hold), triaged_by };
    }),
  );

// 待っている依頼のうち、読む人が読めるもの
const waitingOf = async ({ db, principal }: HandlerContext, projects: readonly string[]): Promise<ApprovalRow[]> => (await Promise.all(projects.map((id) => waitingApprovals(db, id)))).flat().filter((row) => canRead(principal, row));

// 枠のバッジの数。一覧と同じく、見えるプロジェクトの待っている依頼のうち、人が今手を打てば進むもの（答えられるものと、リポジトリの登録を待たせているもの）を数える。止まったオーガナイザーは #10 が足すまで 0 件
export const waitingCountsGetHandler =
  (deps: DecisionModuleDeps): Handler =>
  async (_raw, ctx) => {
    const waiting = await waitingOf(ctx, await deps.visibleProjects(ctx.principal));
    const asking = { ...deps, db: ctx.db, reads: awaitReadsOf(ctx) };
    const actionable = await Promise.all(waiting.map(async (row) => (await answerableNow(asking, row, waiting, ctx.clock.epochMs())) || (await actionableHoldOf(asking, row, waiting)) !== null));
    return { result: { ok: true, item: { waiting: actionable.filter(Boolean).length, stopped: 0 } }, writes: [] };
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
    const visible = await sharedVisibleProjects(deps.visibleProjects, ctx);
    // 見えないプロジェクトを指したら、無いプロジェクトと同じ応答にする（I2）
    if (item.project_ids?.some((id) => !visible.includes(id as Id<"prj">))) return NOT_FOUND;
    const projects = [...new Set<string>(item.project_ids ?? visible)];
    if (item.state === "waiting") {
      const rows = await waitingOf(ctx, projects);
      const page = pageOf(rows, (r) => r.approval_id, item);
      return { result: { ok: true, items: await listViews(deps, ctx, page.items, rows), next_cursor: page.next_cursor }, writes: [] };
    }
    const limit = item.limit ?? DEFAULT_PAGE_LIMIT;
    const wanted = (row: ApprovalRow): boolean => canRead(ctx.principal, row) && (item.state === undefined || stateOf(row) === item.state);
    const rows = (await Promise.all(projects.map((id) => newestApprovals(ctx.db, id, wanted, item.cursor, limit + 1)))).flat().sort((a, b) => (a.approval_id < b.approval_id ? 1 : -1));
    const items = rows.slice(0, limit);
    const waiting = items.some((row) => stateOf(row) === "waiting") ? await waitingOf(ctx, projects) : [];
    return { result: { ok: true, items: await listViews(deps, ctx, items, waiting), next_cursor: rows.length > limit ? (items.at(-1)?.approval_id ?? null) : null }, writes: [] };
  };

async function answerOf(db: Db, row: ApprovalRow, reader: Id<"usr">) {
  const answer = row.answer_id === undefined ? null : await load<AnswerRow>(db, answerCodec, answerKey({ project_id: row.project_id, parent_id: row.approval_id, answer_id: row.answer_id }), "decisions");
  if (answer === null) return null;
  const { word, reason, option, step, answered_by: by, answered_at, developer_mode: mark } = answer.row;
  return { word, reason: reason ?? null, option: option ?? null, step: step ?? null, answered_by_name: (await displayNameOf(db, by.user_id as Id<"usr">)) || by.user_id, answered_at, developer_mode: by.user_id === reader ? (mark?.kind ?? null) : null };
}

/** 1 件の応答に要る値を、まとめて読む。待っていない依頼では、答えられるかの材料（notWaited・elsewhere・hold）を読まない */
async function readDetail(deps: DecisionModuleDeps, ctx: HandlerContext, row: ApprovalRow, nowMs: number) {
  const { approval_id } = row;
  const repository = repositoryOf(row);
  const waiting = stateOf(row) === "waiting";
  const reads = awaitReadsOf(ctx);
  const [material, relay, answer, pullRequest, [notWaited, hold], elsewhere, disconnections] = await Promise.all([
    readMaterial(ctx.db, approval_id),
    row.relay === true ? readRelay(ctx.db, approval_id) : null,
    answerOf(ctx.db, row, personOf(ctx)),
    repository === undefined || row.pr === undefined ? null : pullRequestOf(deps.github, ctx.db, row.project_id, repository, row.pr),
    waiting ? waitingApprovals(ctx.db, row.project_id).then((rows) => Promise.all([notWaitedOf(ctx.db, row, rows, reads.sessionWaits), actionableHoldOf({ db: ctx.db, reads }, row, rows)] as const)) : ([null, null] as const),
    waiting ? handledElsewhereOf({ ...deps, db: ctx.db, reads }, row, nowMs) : null,
    reads.disconnectionsOfRow(ctx.db, row, nowMs),
  ]);
  const pullTitles = repository === undefined ? [] : await pullTitlesOf(deps.github, ctx.db, row.project_id, repository, row.pr, material);
  return { waiting, material, relay, answer, pullRequest, notWaited, hold, elsewhere, disconnections, pullTitles };
}
type ApprovalDetail = Awaited<ReturnType<typeof readDetail>>;
type ApprovalPlace = ReturnType<typeof placeOf>;

/** 答えられない理由。待っていない依頼は、だれが読んでも同じ理由にする（#1181） */
function cannotAnswerOf(row: ApprovalRow, { waiting, notWaited }: ApprovalDetail, place: ApprovalPlace) {
  if (!waiting) return null;
  if (notWaited !== null) return notWaited;
  if (row.unconfirmed !== undefined) return "unconfirmed";
  return place === null ? "not_owner" : null;
}

/** 待っている依頼を、今答えられるか。一覧と同じ判定を、ここで読んだ資料と PR の今の値で行う */
const isDetailAnswerable = (row: ApprovalRow, { notWaited, hold, material, pullRequest, elsewhere }: ApprovalDetail): boolean =>
  requestWithheldReason(row, { hold, waited: notWaited === null, elsewhere, pull: row.pr === undefined ? null : { asked_head: material.merge?.head ?? null, now: pullRequest?.github ?? null } }) === null;

/** 返す Pull Request の値。CI が待っている相手（waiting_on）は判定の中だけで使い、返さない */
function pullRequestView(pullRequest: ApprovalDetail["pullRequest"]) {
  if (pullRequest === null || pullRequest.github === null) return pullRequest;
  const { head_sha, changed_files, changed_lines, ci } = pullRequest.github;
  return { url: pullRequest.url, github: { head_sha, changed_files, changed_lines, ci } };
}

/**
 * 答えたばかりでまだ PC へ渡していなければ、その PC を起こし、次のハートビートを待たずに答えを取りに来させる（#1343）。
 * 答える操作の中では確定の前にしか起こせず、nd ランタイムが先に読んで取りこぼすため、フロントが答えた直後に読むここで起こす
 */
async function wakeForAnswer(deps: DecisionModuleDeps, ctx: HandlerContext, row: ApprovalRow, place: ApprovalPlace, answer: ApprovalDetail["answer"], nowMs: number): Promise<void> {
  if (place === null || ctx.principal.kind !== "human" || row.state !== "answered" || row.delivery !== "pending" || answer === null) return;
  if (nowMs - Date.parse(answer.answered_at) < WAKE_WINDOW_MS) await wakeMachines(deps, ctx.db, ctx.principal.userId, { type: "wake", machineId: place.machine_id });
}

/** 渡した結果。delivery_text は、置き場と同じく、持ち主本人のログインにだけ返る */
const deliveryView = (row: ApprovalRow, place: ApprovalPlace) => ({
  delivery: row.delivery ?? null,
  delivery_reason: row.delivery_reason ?? null,
  delivery_text: place === null ? null : (row.delivery_text ?? null),
});

export const approvalsGetHandler =
  (deps: DecisionModuleDeps): Handler =>
  async (raw, ctx) => {
    const { approval_id } = raw as { readonly approval_id: string };
    const approval = ctx.authz.projectId === null ? null : await loadApproval(ctx.db, ctx.authz.projectId, approval_id);
    if (approval === null) return NOT_FOUND;
    const { row } = approval;
    const place = placeOf(ctx, row);
    const nowMs = ctx.clock.epochMs();
    const detail = await readDetail(deps, ctx, row, nowMs);
    const cannotAnswer = cannotAnswerOf(row, detail, place);
    await wakeForAnswer(deps, ctx, row, place, detail.answer, nowMs);
    return {
      result: {
        ok: true,
        item: {
          ...listView(ctx, row, isDetailAnswerable(row, detail), detail.hold),
          ...(row.tracker === undefined ? {} : { tracker: row.tracker }),
          ...deliveryView(row, place),
          can_answer: detail.waiting && cannotAnswer === null && detail.hold === null,
          cannot_answer_reason: cannotAnswer,
          material: detail.material,
          pull_request: pullRequestView(detail.pullRequest),
          pull_titles: detail.pullTitles,
          issue_request: null,
          answer: detail.answer,
          // オーガナイザーが人へ出すときに付け直した取り次ぎの資料と、人へ出た理由（#1385）。フロントは取り次ぎの資料を元の資料より先に出す
          relay: detail.relay,
          relay_by: row.relay_by ?? null,
          triage_reason: triageReasonOf(row, nowMs, detail.disconnections),
        },
      },
      writes: [],
    };
  };

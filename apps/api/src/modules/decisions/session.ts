import { APPROVAL_ANSWERS_MAX, type ApprovalAnswer, type ApprovalAnswerResult, type ApprovalRequest, type HeartbeatContainers, WAITING_APPROVALS_MAX, type WaitingPlace, type WantedApproval } from "@nd-factory/contracts/machine-endpoint";
import { answerCodec, answerKey, type AnswerRow, approvalCodec, type ApprovalRow, openApprovalCodec, openApprovalKey, type OpenApprovalRow } from "@nd-factory/contracts/rows/decisions";
import { type MachineRow, sessionContainerCodec, sessionContainerKey } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import { type Id, newId } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { noticeWrites, numberOf } from "../notices/create.ts";
import { load, loadAll, type Loaded } from "../projects/rows.ts";
import { displayNameOf } from "../teams/seats.ts";
import { approvalItems, returnedRow } from "./items.ts";
import { readMaterial } from "./material.ts";
import { loadApproval } from "./waiting.ts";

// セッションのコンテナの中の実行が待つ承認（docs/nd-factory/detail/decisions.md の「セッションの承認」）。
// 「今どの承認を待っているか」の正は、待っている印の行（OPEN#）1 つにする。印はマシンの知らせで消える

// `ndf ask` の質問の工程の名前（nd ランタイムの session-asks.ts と同じ）
const ASK_STEP = "ask";

type Open = { readonly open: Loaded<OpenApprovalRow>; readonly approval: Loaded<ApprovalRow> | null };

async function openApprovals(db: Db, machineId: string): Promise<Open[]> {
  const rows = await loadAll<OpenApprovalRow>(db, openApprovalCodec, `MACHINE#${machineId}`, "OPEN#", "decisions");
  return await Promise.all(rows.map(async (open) => ({ open, approval: await loadApproval(db, open.row.project_id, open.row.approval_id) })));
}

const undelivered = (row: ApprovalRow): boolean => row.state === "answered" && (row.delivery === "pending" || row.delivery === "delivering");

// 待ちが解けた依頼を閉じる。答える前なら取り消し、答えた後なら、マシンが受け取っていたときだけ届いたとする
async function close(db: Db, { open, approval }: Open, reachable: boolean, log: Logger): Promise<void> {
  const writes: TransactItem[] = [deleteIfVersion({ table: "decisions", key: openApprovalKey(open.row), expect: open.stored, onConflict: "rebuild" })];
  if (approval !== null) {
    const { waiting_since: _waiting, ...row } = approval.row;
    const next: ApprovalRow | null =
      row.state === "waiting" ? { ...row, state: "canceled" } : undelivered(row) ? { ...row, delivery: reachable && row.delivery === "delivering" ? "delivered" : "failed" } : null;
    if (next !== null) writes.push(replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" }));
  }
  // 並んだ書き込みに外れたら、次のハートビートが同じ一覧から続ける
  await writeAtomically(db, writes, log);
}

export type ApprovalsHeartbeat = { readonly approvals_wanted?: WantedApproval[]; readonly has_approval_answers?: true };

/** ハートビートに載った、今待っている承認の一覧を当てる。待ちが解けた依頼を閉じ、依頼の無い承認の資料を求める。一覧が無い一時停止の間は、何も変えない */
async function approvalsHeartbeat(
  db: Db,
  input: { readonly machineId: string; readonly waiting: readonly WaitingPlace[] | undefined; readonly containers: HeartbeatContainers["sessions"]; readonly log: Logger },
): Promise<ApprovalsHeartbeat> {
  const { machineId, waiting, containers, log } = input;
  if (waiting === undefined) return {};
  const opens = await openApprovals(db, machineId);
  const kept: Open[] = [];
  for (const found of opens) {
    const { container_id, digest } = found.open.row;
    const place = waiting.find((p) => p.container_id === container_id);
    // 一覧に無いコンテナは、読めなかったか止まっている。Docker に聞けて、もう無いと分かったときだけ閉じる
    const gone = place === undefined ? containers !== undefined && !containers.some((c) => c.session_id === container_id) : !place.digests.includes(digest);
    if (gone) await close(db, found, place !== undefined, log);
    else kept.push(found);
  }
  const wanted = waiting.flatMap(({ container_id, digests }) => digests.filter((digest) => !kept.some(({ open }) => open.row.container_id === container_id && open.row.digest === digest)).map((digest) => ({ container_id, digest })));
  const answered = kept.some(({ approval }) => approval !== null && undelivered(approval.row));
  return { ...(wanted.length === 0 ? {} : { approvals_wanted: wanted.slice(0, WAITING_APPROVALS_MAX) }), ...(answered ? { has_approval_answers: true as const } : {}) };
}

/** 承認資料を受けて依頼を作る。プロジェクトは、セッションを始めたときに決まっている。応答を失った送り直しには、書かずに recorded を返す */
async function createApproval(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id">, request: ApprovalRequest, clock: Clock, log: Logger): Promise<"recorded" | "closed"> {
  const { container_id, repository, digest } = request;
  const { machine_id, user_id: owner_id } = machine;
  const container = await load(db, sessionContainerCodec, sessionContainerKey({ machine_id, session_id: container_id }), "local");
  const openKey = { machine_id, container_id, digest };
  if (container === null || container.row.repository.toLowerCase() !== repository.toLowerCase()) return "closed";
  if ((await load(db, openApprovalCodec, openApprovalKey(openKey), "decisions")) !== null) return "recorded";
  const { project_id } = container.row;
  const now = clock.iso();
  const approval_id = newId("apr", clock);
  const issue = request.issue === null ? undefined : `${repository}#${request.issue}`;
  const written = await writeAtomically(
    db,
    [
      putIfAbsent({ table: "decisions", item: rowToCreate(openApprovalCodec, { ...openKey, version: 1, approval_id, project_id }), onConflict: "rebuild" }),
      ...approvalItems(
        { project_id, approval_id, origin: { owner_id, machine_id, container_id, repository }, ...(issue === undefined ? {} : { issue }), ...(request.pr === null ? {} : { pr: request.pr }) },
        request,
        now,
      ),
      ...(await noticeWrites(db, { project_id, kind: request.step === ASK_STEP ? "question" : "approval", target_id: approval_id, started_by: owner_id, issues: issue === undefined ? [] : [{ issue }] }, now)),
    ],
    log,
  );
  // 並んだ同じ要求が先に書いていれば、印がある。どちらでもなければ、マシンに送り直させる
  if (written.ok || (await load(db, openApprovalCodec, openApprovalKey(openKey), "decisions")) !== null) return "recorded";
  throw new Error("セッションの承認の依頼を書けない");
}

type Answered =
  | { readonly answer: Loaded<AnswerRow>; readonly word: "approved" | "request_changes"; readonly questionId: null }
  | { readonly answer: Loaded<AnswerRow>; readonly word: "reply"; readonly questionId: string };

/** 依頼に確定した答えと、回答なら判断資料から引いた質問の ID。マシンへ渡せる答えでなければ null */
async function answeredOf(db: Db, row: ApprovalRow): Promise<Answered | null> {
  const { project_id, approval_id, answer_id = "" } = row;
  const answer = await load(db, answerCodec, answerKey({ project_id, parent_id: approval_id, answer_id }), "decisions");
  if (answer === null) return null;
  const { word } = answer.row;
  if (word === "approved" || word === "request_changes") return { answer, word, questionId: null };
  if (word !== "reply") return null;
  const question = (await readMaterial(db, approval_id)).ask;
  return question === undefined ? null : { answer, word, questionId: question.question_id };
}

/** 答えを、マシンへ渡す指示にする */
async function instructionOf(db: Db, row: ApprovalRow, origin: NonNullable<ApprovalRow["origin"]>, { answer, word, questionId }: Answered): Promise<ApprovalAnswer> {
  const { answer_id = "", issue, material_digest: digest } = row;
  const place = { answer_id, container_id: origin.container_id, repository: origin.repository, issue: issue === undefined ? null : numberOf(issue), digest };
  if (word !== "reply") return { ...place, kind: "approval", word, reason: answer.row.reason ?? null };
  const by = (await displayNameOf(db, answer.row.answered_by.user_id as Id<"usr">)) || answer.row.answered_by.user_id;
  return { ...place, kind: "ask", question_id: questionId, option: answer.row.option ?? null, note: answer.row.reason ?? null, by: by.slice(0, 100) };
}

/** 確定した答え。待ちが解けるまで、同じ答えを何度でも返す */
async function approvalAnswers(db: Db, machineId: string, log: Logger): Promise<ApprovalAnswer[]> {
  const out: ApprovalAnswer[] = [];
  for (const { approval } of await openApprovals(db, machineId)) {
    const origin = approval?.row.origin;
    if (approval === null || origin === undefined || !undelivered(approval.row)) continue;
    const answered = await answeredOf(db, approval.row);
    if (answered === null) continue;
    if (approval.row.delivery === "pending") {
      const next: ApprovalRow = { ...approval.row, delivery: "delivering" };
      if (!(await writeAtomically(db, [replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" })], log)).ok) continue;
    }
    out.push(await instructionOf(db, approval.row, origin, answered));
  }
  return out.slice(0, APPROVAL_ANSWERS_MAX);
}

/** 渡せなかった答え。依頼を理由と一緒に待ちへ戻し、もう一度答えられるようにする */
async function answerFailed(db: Db, machineId: MachineRow["machine_id"], result: ApprovalAnswerResult, now: string, log: Logger): Promise<"recorded" | "closed"> {
  const open = await load(db, openApprovalCodec, openApprovalKey({ machine_id: machineId, container_id: result.container_id, digest: result.digest }), "decisions");
  const approval = open === null ? null : await loadApproval(db, open.row.project_id, open.row.approval_id);
  if (approval === null || approval.row.state !== "answered" || approval.row.answer_id !== result.answer_id) return "closed";
  if (!(await writeAtomically(db, [replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next: returnedRow(approval.row, result, now), onConflict: "rebuild" })], log)).ok) throw new Error("答えを渡せなかったことを書けない");
  return "recorded";
}

/** 登録を解除したマシンの、待っている依頼を取り消す */
export async function closeMachineApprovals(db: Db, machineId: string, log: Logger): Promise<void> {
  for (const found of await openApprovals(db, machineId)) await close(db, found, false, log);
}

/** まだその承認を待っているか。印の行が今も同じ依頼を指している */
export async function sessionWaits(db: Db, row: ApprovalRow): Promise<Loaded<OpenApprovalRow> | null> {
  if (row.origin === undefined) return null;
  const open = await load(db, openApprovalCodec, openApprovalKey({ ...row.origin, digest: row.material_digest }), "decisions");
  return open?.row.approval_id === row.approval_id ? open : null;
}

/** エンドポイント machine が、照合と記録の確定の後に呼ぶ部品の組 */
export const approvalMachineRoutes = { heartbeat: approvalsHeartbeat, create: createApproval, answers: approvalAnswers, answerFailed };
export type ApprovalMachineRoutes = typeof approvalMachineRoutes;

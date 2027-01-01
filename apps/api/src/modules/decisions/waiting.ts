import type { UnreadRepositories, WaitingPlace } from "@nd-factory/contracts/machine-endpoint";
import { answerCodec, answerKey, type AnswerRow, approvalCodec, approvalKey, type ApprovalRow, isHeld, isTriaging, openApprovalCodec, openApprovalKey, type OpenApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { AcceptanceStartRow } from "@nd-factory/contracts/rows/local/acceptance-tests";
import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { type Disconnection, disconnectionsOf } from "@nd-factory/contracts/triage-window";
import type { Principal } from "@nd-factory/core/auth";
import type { Db, StoredRow } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readMachine, sha256Hex } from "../machines/rows.ts";
import { startedTestOf } from "../local/acceptance-starts.ts";
import { load, loadAll, type Loaded, parsed, projectPk } from "../projects/rows.ts";

export const loadApproval = (db: Db, projectId: string, approvalId: string) => load(db, approvalCodec, approvalKey({ project_id: projectId, approval_id: approvalId }), "decisions");

/** 依頼の今の状態。廃止したスプリントの依頼（origin が無い）は、待っている実行がもう無いので、答える前のものも取り消しとして見せる（#632） */
export const stateOf = (row: Pick<ApprovalRow, "origin" | "state">): ApprovalRow["state"] => (row.origin === undefined && row.state === "waiting" ? "canceled" : row.state);

/** 答えがあり、依頼を出した実行へ渡し終えていないか */
export const undelivered = (row: ApprovalRow): boolean => row.state === "answered" && (row.delivery === "pending" || row.delivery === "delivering");

/** 依頼のリポジトリの待ちを、全部読めているか。一部だけの一覧でも、読めなかったリポジトリを名前で絞れていれば、ほかのリポジトリは全部読めている（#3868） */
export function isFullyRead(row: Pick<ApprovalRow, "origin"> | null, place: WaitingPlace, unreadRepositories: readonly UnreadRepositories[] | undefined): boolean {
  if (place.complete !== false) return true;
  const unread = unreadRepositories?.find((one) => one.container_id === place.container_id)?.repositories;
  const repository = row?.origin?.repository.toLowerCase();
  return unread !== undefined && repository !== undefined && !unread.some((name) => name.toLowerCase() === repository);
}

/** 承認でない依頼（`ndf ask` の質問と検証依頼）の区分か */
export const isQuestion = (gate: ApprovalRow["gate"]): boolean => gate === "ask" || gate === "verify";

/** 答えを受けてよい状態か。待っていて、確かめられない依頼でない */
export const isOpenToAnswer = (row: ApprovalRow): boolean => stateOf(row) === "waiting" && row.unconfirmed === undefined;

/** 依頼を出した、マシンの持ち主本人のログインか。本人の委任とミッションの AI は含まない */
export const isOwnerLogin = (principal: Principal, { origin }: Pick<ApprovalRow, "origin">): boolean => principal.kind === "human" && origin?.owner_id === principal.userId;

/** 依頼を読めるか。持ち主だけが読める印のある依頼は、本人のほかには無いものとして扱う。プロジェクトを見られるかは、呼び手が先に照らす */
export const canRead = (principal: Principal, row: ApprovalRow): boolean => row.owner_only !== true || isOwnerLogin(principal, row);

/** 持ち主だけが読める依頼の、その持ち主。操作の記録を、プロジェクトでなく持ち主の区切りに置くのに使う（#3796） */
export const soleReaderOf = ({ owner_only, origin }: Pick<ApprovalRow, "owner_only" | "origin">): Id<"usr"> | undefined => (owner_only === true ? (origin?.owner_id as Id<"usr"> | undefined) : undefined);

// 待っている依頼。索引は候補を出すだけで、行を強い整合で読み直す（決定 14）
export async function waitingApprovals(db: Db, projectId: string): Promise<ApprovalRow[]> {
  const out: ApprovalRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.queryIndex("decisions", "waiting", { partition: { column: "project_id", value: projectId } }, { startKey });
    const rows = await Promise.all(page.items.map((r) => loadApproval(db, projectId, String(r["approval_id"]))));
    out.push(...rows.flatMap((r) => (r !== null && stateOf(r.row) === "waiting" ? [r.row] : [])));
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

/** プロジェクトの依頼の行だけを読む。同じ区切りの答えの行（APPROVAL#<依頼>#ANSWER#…）は飛ばす */
export async function approvalsOf(db: Db, projectId: string): Promise<ApprovalRow[]> {
  const out: ApprovalRow[] = [];
  let startKey: StoredRow | null = null;
  do {
    const page: { items: StoredRow[]; lastKey: StoredRow | null } = await db.query("decisions", { partition: { column: "pk", value: projectPk(projectId) }, sort: { column: "sk", op: "begins_with", value: "APPROVAL#" } }, { consistent: true, startKey });
    out.push(...page.items.filter((raw) => !String(raw["sk"]).slice("APPROVAL#".length).includes("#")).map((raw) => parsed(approvalCodec, raw).row));
    startKey = page.lastKey;
  } while (startKey !== null);
  return out;
}

/** 人が答えた依頼の、その答え。取り消し・人でない者の答えと、まだ答えていない依頼は null */
export async function humanAnswerOf(db: Db, row: ApprovalRow): Promise<AnswerRow | null> {
  const { project_id, approval_id, answer_id } = row;
  if (row.state !== "answered" || answer_id === undefined) return null;
  const answer = await load(db, answerCodec, answerKey({ project_id, parent_id: approval_id, answer_id }), "decisions");
  return answer?.row.answered_by.kind === "human" ? answer.row : null;
}

/** 人が承認と答えた依頼の、その答え。却下・取り消し・人でない者の答えと、まだ答えていない依頼は null */
export async function humanApprovalOf(db: Db, row: ApprovalRow): Promise<AnswerRow | null> {
  const answer = await humanAnswerOf(db, row);
  return answer?.word === "approved" ? answer : null;
}

/** その依頼の待ちの印か。同じセッションの同じ資料の印でも、出し直した別の依頼を指していれば違う */
export const isWaitOf = (open: OpenApprovalRow, { origin, material_digest, approval_id }: ApprovalRow): boolean =>
  open.approval_id === approval_id && open.machine_id === origin?.machine_id && open.container_id === origin.container_id && open.digest === material_digest;

/** 依頼を捌く会話のある PC の、接続が切れていた間（#3606）。捌く者を待っていない依頼には要らないので、マシンの行を読まずに空を返す */
export async function disconnectionsOfRow(db: Db, row: Pick<ApprovalRow, "origin" | "triage" | "triage_until">, nowMs: number, read: (db: Db, ownerId: Id<"usr">, machineId: Id<"mch">) => Promise<MachineRow | null> = readMachine): Promise<readonly Disconnection[]> {
  if (!isTriaging(row) || row.origin === undefined) return [];
  const machine = await read(db, row.origin.owner_id as Id<"usr">, row.origin.machine_id as Id<"mch">);
  return machine === null ? [] : disconnectionsOf(machine, nowMs);
}

/** まだその承認を待っているか。印の行が今も同じ依頼を指している */
export async function sessionWaits(db: Db, row: ApprovalRow): Promise<Loaded<OpenApprovalRow> | null> {
  if (row.origin === undefined) return null;
  const open = await load(db, openApprovalCodec, openApprovalKey({ ...row.origin, digest: row.material_digest }), "decisions");
  return open !== null && isWaitOf(open.row, row) ? open : null;
}

/** 待っている印の行と、その依頼 */
export type Open = { readonly open: Loaded<OpenApprovalRow>; readonly approval: Loaded<ApprovalRow> | null };

export const openRows = (db: Db, machineId: string): Promise<Loaded<OpenApprovalRow>[]> => loadAll<OpenApprovalRow>(db, openApprovalCodec, `MACHINE#${machineId}`, "OPEN#", "decisions");

/** マシンのセッションが待っている依頼 */
export async function openApprovals(db: Db, machineId: string): Promise<Open[]> {
  const rows = await openRows(db, machineId);
  return await Promise.all(rows.map(async (open) => ({ open, approval: await loadApproval(db, open.row.project_id, open.row.approval_id) })));
}

/** 受け入れテストの検証依頼の、持ち主がそのテストを始めた記録。受け入れテストでない依頼と、始めていないテストの依頼は null */
export async function startOf(db: Db, { origin, acceptance_test_id: test_id }: Pick<ApprovalRow, "origin" | "acceptance_test_id">, nowMs: number): Promise<Loaded<AcceptanceStartRow> | null> {
  return origin === undefined || test_id === undefined ? null : await startedTestOf(db, { user_id: origin.owner_id, github: origin.repository, test_id }, nowMs);
}

/**
 * マシンのコンテナごとの、待っている依頼が変わると変わる値を引く関数。フロントが 5 秒ごとに読む一覧に添えるので、GitHub を読まない。
 * 依頼が出た・答えた・取り下げた・行が書き換わった（人へ出した、通知の行を作った）ときと、捌く期限を過ぎて人へ出たときと、受け入れテストを始めたか、始めていない状態へ戻したときに変わる
 */
export async function approvalMarksOf(db: Db, machine: MachineRow, nowMs: number): Promise<(containerId: string) => string> {
  const disconnections = disconnectionsOf(machine, nowMs);
  const waiting = await Promise.all(
    (await openApprovals(db, machine.machine_id))
      .flatMap(({ open, approval }) => (approval !== null && stateOf(approval.row) === "waiting" ? [{ containerId: open.row.container_id, row: approval.row }] : []))
      .map(async ({ containerId, row }) => ({ containerId, facts: [row.approval_id, row.version, isHeld(row, nowMs, disconnections), (await startOf(db, row, nowMs))?.row.start_id ?? null] })),
  );
  return (containerId) => sha256Hex(JSON.stringify(waiting.filter((row) => row.containerId === containerId).map((row) => row.facts))).slice(0, 16);
}

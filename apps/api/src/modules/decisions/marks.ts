import { approvalCodec, type ApprovalRow, isTriaging, triageDueAtOf } from "@nd-factory/contracts/rows/decisions";
import { isContainerActive } from "@nd-factory/contracts/rows/local";
import { machineMarkCodec, machineMarkKey, type MachineMarkRow } from "@nd-factory/contracts/rows/local/change-marks";
import type { Disconnection } from "@nd-factory/contracts/triage-window";
import { markFactsWrite } from "@nd-factory/core/change-marks";
import { type MarkChange, replaceRead, type TransactItem, writeOne } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { readContainers } from "../local/consultations.ts";
import { load, type Loaded } from "../projects/rows.ts";
import { disconnectionsOfRow, openApprovals, stateOf } from "./waiting.ts";

// 承認の依頼の書き込みが進める、依頼の元の PC の変化の印（docs/nd-factory/change-marks.md の「印を進める場所」「時刻で変わるもの」）。
// 依頼の行はプロジェクトの区切りにあり、行の鍵から PC が決まらないので、書き手がここを通して指定する。フィーチャートグル change_marks は見ない

type MarkedApproval = Pick<ApprovalRow, "approval_id" | "origin" | "state" | "triage" | "triage_until">;

/** 捌く者（オーガナイザーかバトラー）を待っている依頼か */
const awaitsTriager = (row: MarkedApproval): boolean => stateOf(row) === "waiting" && isTriaging(row);
const windowOf = (row: MarkedApproval | null): string | null => (row !== null && awaitsTriager(row) ? (row.triage_until ?? null) : null);

/** 最も早い捌く期限。期限の前の依頼が無ければ null */
function earliestDueOf(rows: readonly MarkedApproval[], nowMs: number, disconnections: readonly Disconnection[]): string | null {
  const dues = rows.filter(awaitsTriager).flatMap((row) => triageDueAtOf(row, nowMs, disconnections) ?? []);
  return dues.sort()[0] ?? null;
}

/** PC で待っている依頼に、これから書く依頼を重ねた後の、最も早い捌く期限 */
async function dueAfter(db: Db, machineId: string, written: readonly MarkedApproval[], nowMs: number): Promise<string | null> {
  const writtenIds = new Set(written.map((row) => row.approval_id));
  const others = (await openApprovals(db, machineId)).flatMap(({ approval }) => (approval === null || writtenIds.has(approval.row.approval_id) ? [] : [approval.row]));
  const rows = [...others, ...written];
  const triaging = rows.find(awaitsTriager);
  return triaging === undefined ? null : earliestDueOf(rows, nowMs, await disconnectionsOfRow(db, triaging, nowMs));
}

/** 同じ PC の依頼を 1 つのトランザクションで書くときに進める印。before は書く前の行（作るときは null）。捌く期限の変わらない書き込みでは、期限を読み直さない */
export async function approvalMarks(db: Db, changes: readonly { readonly before: MarkedApproval | null; readonly next: MarkedApproval }[], nowMs: number): Promise<readonly MarkChange[]> {
  const machine_id = changes[0]?.next.origin?.machine_id;
  if (machine_id === undefined) return [];
  const isDueChanged = changes.some(({ before, next }) => windowOf(before) !== windowOf(next));
  return [{ machine_id, machine: ["approvals"], ...(isDueChanged ? { next_triage_due_at: await dueAfter(db, machine_id, changes.map(({ next }) => next), nowMs) } : {}) }];
}

/** 読んだ依頼の行と、置き換える行 */
export type ApprovalChange = { readonly read: Loaded<ApprovalRow>; readonly next: ApprovalRow };

/** 依頼の行の置き換え。印は進めない */
export const replaceApproval = ({ read, next }: ApprovalChange): TransactItem => replaceRead({ table: "decisions", codec: approvalCodec, read, next, onConflict: "rebuild" });

/** 同じ PC の依頼の行の置き換え。PC の印を一緒に進める */
export async function replaceApprovals(db: Db, changes: readonly ApprovalChange[], nowMs: number): Promise<TransactItem[]> {
  const marks = await approvalMarks(db, changes.map(({ read, next }) => ({ before: read.row, next })), nowMs);
  return changes.map((change) => ({ ...replaceApproval(change), marks }));
}

/**
 * PC の印の、動いているセッションのチームと最も早い捌く期限を、今の行に合わせる。ハートビートのたびに呼ぶ。
 * 期限が過ぎたことと、切れていた分だけ延びたことは、依頼の行に書かれないので、ここで直す。並んだ書き込みに外れたら、次のハートビートが合わせる。
 * 返す値は、合わせた後の印。印が無いか、合わせられなければ null
 */
export async function settleMachineMark(db: Db, machineId: Id<"mch">, disconnections: readonly Disconnection[], nowMs: number): Promise<MachineMarkRow | null> {
  const mark = await load(db, machineMarkCodec, machineMarkKey({ machine_id: machineId }), "local");
  if (mark === null) return null;
  const [containers, approvals] = await Promise.all([readContainers(db, machineId), openApprovals(db, machineId)]);
  const running_team_ids = [...new Set(containers.filter(isContainerActive).map((row) => row.team_id))].sort();
  const next_triage_due_at = earliestDueOf(approvals.flatMap(({ approval }) => approval?.row ?? []), nowMs, disconnections);
  const facts = { running_team_ids, next_triage_due_at };
  const write = markFactsWrite(mark.row, facts);
  if (write === null) return mark.row;
  return (await writeOne(db, write)).ok ? { ...mark.row, ...facts, version: mark.row.version + 1 } : null;
}

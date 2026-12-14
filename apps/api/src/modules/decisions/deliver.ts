import type { LaneInstruction, LaneInstructionResult } from "@nd-factory/contracts/machine-endpoint";
import { answerCodec, answerKey, approvalCodec, approvalKey, type ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { LaneRow } from "@nd-factory/contracts/rows/sprints";
import { replaceRead, writeAtomically } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Logger } from "@nd-factory/core/log";
import { redact } from "@nd-factory/core/redact";
import { load } from "../projects/rows.ts";
import { changeSprint } from "../sprints/rows.ts";
import { answeredIssues, answerReturned, numberOf } from "../sprints/state.ts";

// 確定した答えを、マシンへの指示にして渡す。届いたかは、課題がその承認を待たなくなったことで分かる（sprints/rows.ts）

const loadApproval = (db: Db, lane: LaneRow, approvalId: string) => load(db, approvalCodec, approvalKey({ project_id: lane.project_id, approval_id: approvalId }), "decisions");

// 待っている承認が替わるまで、同じ答えを何度でも返す。渡したことを記せなければ、次の回に返す
export async function answerInstructions(db: Db, lane: LaneRow, log: Logger): Promise<LaneInstruction[]> {
  const out: LaneInstruction[] = [];
  for (const issue of answeredIssues(lane)) {
    const approval = await loadApproval(db, lane, issue.approval?.id as string);
    const answerId = approval?.row.answer_id;
    if (approval === null || answerId === undefined) continue;
    const answer = await load(db, answerCodec, answerKey({ project_id: lane.project_id, parent_id: approval.row.approval_id, answer_id: answerId }), "decisions");
    const word = answer?.row.word;
    if (answer === null || (word !== "approved" && word !== "request_changes")) continue;
    if (approval.row.delivery === "pending") {
      const next: ApprovalRow = { ...approval.row, delivery: "delivering" };
      if (!(await writeAtomically(db, [replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" })], log)).ok) continue;
    }
    out.push({
      lane_id: lane.lane_id,
      generation: lane.generation,
      kind: "answer",
      repository: lane.repository,
      issue: numberOf(issue.issue),
      answer_id: answerId,
      digest: approval.row.material_digest,
      word,
      reason: answer.row.reason ?? null,
    });
  }
  return out;
}

// 渡せなかった答え。依頼を理由と一緒に待ちへ戻し、もう一度答えられるようにする。確定した答えの行は書き換えない
export async function answerFailed(db: Db, lane: LaneRow, result: Extract<LaneInstructionResult, { state: "answer_failed" }>, now: string, log: Logger): Promise<"recorded" | "closed"> {
  const approvalId = answeredIssues(lane).find((i) => numberOf(i.issue) === result.issue)?.approval?.id;
  const approval = lane.generation !== result.generation || approvalId === undefined ? null : await loadApproval(db, lane, approvalId);
  if (approval === null || approval.row.answer_id !== result.answer_id) return "closed";
  const { answer_id: _answer, delivery_text: _text, ...row } = approval.row;
  const next: ApprovalRow = {
    ...row,
    state: "waiting",
    waiting_since: now,
    delivery: "failed",
    delivery_reason: result.reason,
    ...(result.text === null ? {} : { delivery_text: redact(result.text) as string }),
  };
  const lanes = await changeSprint(
    db,
    lane,
    now,
    (read) => {
      const current = read.lanes.get(lane.lane_id)?.row;
      const waits = current !== undefined && answeredIssues(current).some((i) => i.approval?.id === approval.row.approval_id);
      return waits ? [answerReturned(current, approval.row.approval_id, now)] : [];
    },
    { extra: [replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" })], log },
  );
  // 並んだ書き込みに外れ続けた。記したと言わず、マシンに送り直させる
  if (lanes === null) throw new Error("答えを渡せなかったことを書けない");
  return "recorded";
}

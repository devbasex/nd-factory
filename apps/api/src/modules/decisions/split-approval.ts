import { type AnswerRow, approvalRefCodec, approvalRefKey, type ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import type { ProjectRow } from "@nd-factory/contracts/rows/projects";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import { load, type Loaded, loadProject } from "../projects/rows.ts";
import { readMaterial } from "./material.ts";
import { approvalsOf, humanAnswerOf, loadApproval } from "./waiting.ts";

// 機能を別のリポジトリへ移す範囲の承認（#3675。docs/nd-factory/mission-setting-plans.md の「確定のカードを出さずに作るプロジェクト」）。
// 記録は、本人がフロントで答えた設計の承認の質問である。呼び手の申告は依頼の ID だけを受け、ほかはすべて行と資料から読む

/** NDF の承認の質問の、承認する選択肢の名前（NDF の issue_body.APPROVE） */
const APPROVE_OPTION = "承認する";

/** ミッションの AI が作りたいプロジェクト */
export type SplitProject = { readonly team_id: string; readonly split_approval_id?: string | undefined; readonly primary_repository?: string | undefined; readonly sub_repositories?: readonly string[] | undefined };

type SplitApproval = { readonly approval: ApprovalRow; readonly source: Loaded<ProjectRow> };

const isApproved = (answer: AnswerRow | null): answer is AnswerRow => answer?.word === "reply" && answer.option === APPROVE_OPTION;

/** 同じ Issue の設計の、後から出た承認の質問へ、人が「承認する」のほかの答えをしているか */
async function isOverturned(db: Db, { project_id, approval_id, origin }: ApprovalRow, issue: number): Promise<boolean> {
  // ID は作った順に並ぶ
  const later = (await approvalsOf(db, project_id)).filter((row) => row.gate === "ask" && row.approval_id > approval_id && row.origin?.repository === origin?.repository);
  const overturned = await Promise.all(
    later.map(async (row) => {
      const answer = await humanAnswerOf(db, row);
      return answer !== null && !isApproved(answer) && (await readMaterial(db, row.approval_id)).ask?.design?.issue === issue;
    }),
  );
  return overturned.includes(true);
}

/**
 * プロジェクトを、確定のカードを出さずに作ってよい根拠の承認と、元のプロジェクト。確かめられないことが 1 つでもあれば null（本人がカードで確定する）。
 * 本人が承認した設計が、作るプロジェクトのリポジトリのすべてを移す先に挙げていて、作るチームが元のプロジェクトの今のチームと同じときだけ返す
 */
export async function splitApprovalOf(db: Db, userId: Id<"usr">, { team_id, split_approval_id: approval_id, primary_repository, sub_repositories = [] }: SplitProject): Promise<SplitApproval | null> {
  if (approval_id === undefined || primary_repository === undefined) return null;
  const ref = await load(db, approvalRefCodec, approvalRefKey({ approval_id }), "decisions");
  const approval = ref === null ? undefined : (await loadApproval(db, ref.row.project_id, approval_id))?.row;
  // owner_only は、プロジェクトに登録していないリポジトリの質問で、置いたプロジェクトが元のプロジェクトとは限らない
  if (approval === undefined || approval.gate !== "ask" || approval.owner_only === true || approval.origin?.owner_id !== userId) return null;
  const answer = await humanAnswerOf(db, approval);
  if (!isApproved(answer) || answer.answered_by.user_id !== userId) return null;
  const design = (await readMaterial(db, approval_id)).ask?.design;
  const targets = new Set(design?.targets.map((name) => name.toLowerCase()));
  if (design === undefined || ![primary_repository, ...sub_repositories].every((name) => targets.has(name.toLowerCase()))) return null;
  // 見られる人は割り当てたチームで決まるので、チームが同じなら増えない
  const source = await loadProject(db, approval.project_id);
  if (source === null || source.row.current_team_id !== team_id || (await isOverturned(db, approval, design.issue))) return null;
  return { approval, source };
}

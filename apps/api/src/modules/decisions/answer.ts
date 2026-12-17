import { answerCodec, approvalCodec, type ApprovalRow, openApprovalKey } from "@nd-factory/contracts/rows/decisions";
import { checkIfVersion, putIfAbsent, replaceRead, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { personOf } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";
import { readMaterial } from "./material.ts";
import { sessionWaits } from "./session.ts";
import { loadApproval } from "./waiting.ts";

// approvals.answer。答えと依頼を 1 つのトランザクションで確定し、待っている印が残っていることを条件にする。委任は認可が先に拒む（I4）

type Item = {
  readonly approval_id: string;
  readonly version: number;
  readonly material_digest: string;
  readonly idempotency_key: string;
  readonly answer: "approved" | "request_changes" | "rejected" | "reply";
  readonly reason?: string;
  readonly option?: string;
};

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

// 回答は、選択肢の名前か文の少なくともどちらかを持ち、選択肢の名前は質問の選択肢のどれか
async function validReply(ctx: HandlerContext, approvalId: string, item: Item): Promise<boolean> {
  if (item.option === undefined) return item.reason !== undefined && item.reason.trim() !== "";
  const ask = (await readMaterial(ctx.db, approvalId)).ask;
  return ask?.options.some((o) => o.label === item.option) === true;
}

export const approvalsAnswerHandler =
  (): Handler =>
  async (raw, ctx) => {
    const item = raw as Item;
    const projectId = ctx.authz.projectId;
    const approval = projectId === null ? null : await loadApproval(ctx.db, projectId, item.approval_id);
    if (approval === null) return refuse(404, "not_found");
    const { origin } = approval.row;
    // 廃止したスプリントの依頼（origin が無い）は、待っている実行がもう無い
    if (origin === undefined) return refuse(409, "state_mismatch");
    // 答えると、マシンの持ち主の権限で続きが動く
    const owner = origin.owner_id as Id<"usr">;
    if (personOf(ctx) !== owner) return refuse(403, "not_machine_owner");
    // 起票しない答えは、起票の依頼だけが持つ
    if (item.answer === "rejected") return refuse(400, "item_invalid");
    // `ndf ask` の質問は回答だけで答え、承認の語では答えない。マージとリリースの承認は、回答では受けない
    if ((approval.row.gate === "ask") !== (item.answer === "reply")) return refuse(400, "item_invalid");
    if (item.answer === "reply" && !(await validReply(ctx, approval.row.approval_id, item))) return refuse(400, "item_invalid");
    const open = await sessionWaits(ctx.db, approval.row);
    if (approval.row.state !== "waiting" || open === null) return refuse(409, "state_mismatch");
    // 見ていない中身を承認させない（I5）
    if (approval.row.version !== item.version || approval.row.material_digest !== item.material_digest) return refuse(409, "version_mismatch");

    const now = ctx.clock.iso();
    const name = item.answer === "reply" ? await displayNameOf(ctx.db, owner) : "";
    const { waiting_since: _waiting, delivery: _delivery, delivery_reason: _reason, delivery_text: _text, ...row } = approval.row;
    const next: ApprovalRow = { ...row, state: "answered", answer_id: item.idempotency_key, delivery: "pending" };
    return {
      result: { ok: true, item: { approval_id: item.approval_id, state: next.state, version: row.version + 1 } },
      // どれかが変わっていたら読み直す。先に確定した答えがあれば、読み直しで state_mismatch になる
      writes: [
        // 待ちが解けた後の答えを通さない
        checkIfVersion({ table: "decisions", key: openApprovalKey(open.row), expect: open.stored, onConflict: "rebuild" }),
        replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" }),
        putIfAbsent({
          table: "decisions",
          item: rowToCreate(answerCodec, {
            version: 1,
            answer_id: item.idempotency_key,
            project_id: row.project_id,
            parent_id: item.approval_id,
            word: item.answer,
            ...(item.reason === undefined ? {} : { reason: item.reason }),
            ...(item.option === undefined ? {} : { option: item.option }),
            material_digest: item.material_digest,
            answered_by: { kind: "human", user_id: owner },
            ...(name === "" ? {} : { answered_by_name: name }),
            answered_at: now,
          }),
          onConflict: "rebuild",
        }),
      ],
    };
  };

import { answerCodec, approvalCodec, approvalKey, type ApprovalRow } from "@nd-factory/contracts/rows/decisions";
import { putIfAbsent, replaceRead, rowToCreate } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { load, personOf } from "../projects/rows.ts";
import { buildChange, readSprint } from "../sprints/rows.ts";
import { approvalAnswered, awaiting } from "../sprints/state.ts";
import { failed } from "../teams/rules.ts";

// approvals.answer。答え・依頼・レーンの課題を 1 つのトランザクションで確定する。委任は認可が先に拒む（I4）

type Item = {
  readonly approval_id: string;
  readonly version: number;
  readonly material_digest: string;
  readonly idempotency_key: string;
  readonly answer: "approved" | "request_changes" | "drop" | "rejected";
  readonly reason?: string;
};

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

export const approvalsAnswerHandler =
  (): Handler =>
  async (raw, ctx) => {
    const item = raw as Item;
    const projectId = ctx.authz.projectId;
    const approval = projectId === null ? null : await load(ctx.db, approvalCodec, approvalKey({ project_id: projectId, approval_id: item.approval_id }), "decisions");
    const read = approval === null ? null : await readSprint(ctx.db, approval.row);
    const lane = read?.lanes.get(approval?.row.lane_id ?? "")?.row;
    if (approval === null || read === null || lane === undefined) return refuse(404, "not_found");
    // 答えると、マシンの持ち主の権限で続きが動く
    if (personOf(ctx) !== lane.owner_id) return refuse(403, "not_machine_owner");
    // 起票しない答えは、起票の依頼だけが持つ
    if (item.answer === "rejected") return refuse(400, "item_invalid");
    if (approval.row.state !== "waiting" || awaiting(lane, item.approval_id) === undefined) return refuse(409, "state_mismatch");
    // 見ていない中身を承認させない（I5）
    if (approval.row.version !== item.version || approval.row.material_digest !== item.material_digest) return refuse(409, "version_mismatch");

    const now = ctx.clock.iso();
    const drop = item.answer === "drop";
    const built = await buildChange(ctx.db, read, [approvalAnswered(lane, item.approval_id, drop, now)], now, { endReason: "canceled" });
    const { waiting_since: _waiting, delivery: _delivery, delivery_reason: _reason, delivery_text: _text, ...row } = approval.row;
    // 外した課題の答えは NDF へ渡さないので、送達の状態を持たない
    const next: ApprovalRow = { ...row, state: "answered", answer_id: item.idempotency_key, ...(drop ? {} : { delivery: "pending" as const }) };
    return {
      result: { ok: true, item: { approval_id: item.approval_id, state: next.state, version: row.version + 1 } },
      // どれかが変わっていたら読み直す。先に確定した答えがあれば、読み直しで state_mismatch になる
      writes: [
        ...built.writes,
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
            material_digest: item.material_digest,
            answered_by: { kind: "human", user_id: lane.owner_id },
            answered_at: now,
          }),
          onConflict: "rebuild",
        }),
      ],
    };
  };

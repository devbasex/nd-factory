import { answerCodec, approvalCodec, type ApprovalRow, openApprovalKey } from "@nd-factory/contracts/rows/decisions";
import { checkIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { personOf } from "../projects/rows.ts";
import { buildChange, readSprint } from "../sprints/rows.ts";
import { approvalAnswered, awaiting } from "../sprints/state.ts";
import { failed } from "../teams/rules.ts";
import { readMaterial } from "./material.ts";
import { sessionWaits } from "./session.ts";
import { loadApproval } from "./waiting.ts";

// approvals.answer。答え・依頼・レーンの課題を 1 つのトランザクションで確定する。委任は認可が先に拒む（I4）

type Item = {
  readonly approval_id: string;
  readonly version: number;
  readonly material_digest: string;
  readonly idempotency_key: string;
  readonly answer: "approved" | "request_changes" | "drop" | "rejected" | "reply";
  readonly reason?: string;
  readonly option?: string;
};

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

type Held = {
  readonly kind: "lane" | "session";
  // マシンの持ち主
  readonly owner: Id<"usr">;
  // まだその承認を待っているか
  readonly waits: boolean;
  // 待っている側の行の書き込み。答えと同じトランザクションに入れ、待ちが解けた後の答えを通さない
  readonly writes: (drop: boolean, now: string) => Promise<readonly TransactItem[]>;
};

// 承認を待っている側。レーンの課題か、セッションの印の行。どちらも無ければ null
async function heldBy(ctx: HandlerContext, row: ApprovalRow): Promise<Held | null> {
  if (row.origin !== undefined) {
    const open = await sessionWaits(ctx.db, row);
    const check = open === null ? [] : [checkIfVersion({ table: "decisions", key: openApprovalKey(open.row), expect: open.stored, onConflict: "rebuild" })];
    return { kind: "session", owner: row.origin.owner_id as Id<"usr">, waits: open !== null, writes: async () => check };
  }
  const { sprint_id, lane_id } = row;
  const read = sprint_id === undefined ? null : await readSprint(ctx.db, { project_id: row.project_id, sprint_id });
  const lane = read?.lanes.get(lane_id ?? "")?.row;
  if (read === null || lane === undefined) return null;
  return {
    kind: "lane",
    owner: lane.owner_id as Id<"usr">,
    waits: awaiting(lane, row.approval_id) !== undefined,
    writes: async (drop, now) => (await buildChange(ctx.db, read, [approvalAnswered(lane, row.approval_id, drop, now)], now, { endReason: "canceled" })).writes,
  };
}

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
    const held = await heldBy(ctx, approval.row);
    if (held === null) return refuse(404, "not_found");
    // 答えると、マシンの持ち主の権限で続きが動く
    if (personOf(ctx) !== held.owner) return refuse(403, "not_machine_owner");
    // 起票しない答えは起票の依頼だけが、課題を外す答えはスプリントの課題だけが持つ
    if (item.answer === "rejected" || (item.answer === "drop" && held.kind === "session")) return refuse(400, "item_invalid");
    // `ndf ask` の質問は回答だけで答え、承認の語では答えない。マージとリリースの承認は、回答では受けない
    if ((approval.row.gate === "ask") !== (item.answer === "reply")) return refuse(400, "item_invalid");
    if (item.answer === "reply" && !(await validReply(ctx, approval.row.approval_id, item))) return refuse(400, "item_invalid");
    if (approval.row.state !== "waiting" || !held.waits) return refuse(409, "state_mismatch");
    // 見ていない中身を承認させない（I5）
    if (approval.row.version !== item.version || approval.row.material_digest !== item.material_digest) return refuse(409, "version_mismatch");

    const now = ctx.clock.iso();
    const drop = item.answer === "drop";
    const also = await held.writes(drop, now);
    const { waiting_since: _waiting, delivery: _delivery, delivery_reason: _reason, delivery_text: _text, ...row } = approval.row;
    // 外した課題の答えは NDF へ渡さないので、送達の状態を持たない
    const next: ApprovalRow = { ...row, state: "answered", answer_id: item.idempotency_key, ...(drop ? {} : { delivery: "pending" as const }) };
    return {
      result: { ok: true, item: { approval_id: item.approval_id, state: next.state, version: row.version + 1 } },
      // どれかが変わっていたら読み直す。先に確定した答えがあれば、読み直しで state_mismatch になる
      writes: [
        ...also,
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
            answered_by: { kind: "human", user_id: held.owner },
            answered_at: now,
          }),
          onConflict: "rebuild",
        }),
      ],
    };
  };

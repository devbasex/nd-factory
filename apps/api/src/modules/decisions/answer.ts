import { answerCodec, approvalCodec, type AnswerRow, type ApprovalRow, openApprovalKey, type OpenApprovalRow } from "@nd-factory/contracts/rows/decisions";
import { acceptanceStartKey } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { checkIfVersion, deleteIfVersion, putIfAbsent, replaceRead, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { developerMarkOf } from "@nd-factory/core/auth";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { type Loaded, personOf } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";
import { type AnswerFields, isVerifyWord, validAnswer } from "./answer-rules.ts";
import { readMaterial } from "./material.ts";
import { notWaitedOf } from "./answerable.ts";
import { loadApproval, sessionWaits, startOf, waitingApprovals } from "./waiting.ts";

// approvals.answer。答えと依頼を 1 つのトランザクションで確定し、待っている印が残っていることを条件にする。委任は認可が先に拒む（I4）

type Item = AnswerFields & {
  readonly approval_id: string;
  readonly version: number;
  readonly material_digest: string;
  readonly idempotency_key: string;
};

/** 答えの行のうち、答えた側が決める欄。依頼を指す欄（project_id・parent_id・material_digest）は依頼の行から取る */
export type AnswerOf = Omit<AnswerRow, "incarnation" | "schema_version" | "version" | "project_id" | "parent_id" | "material_digest">;

/**
 * 答えを確定する書き込み。フロントの回答とオーガナイザーの答えで同じで、依頼を答えた状態にし（送達は pending）、答えの行を足す。
 * 待っている印と依頼のどれかが変わっていたら読み直す。先に確定した答えがあれば、読み直しで state_mismatch になる
 */
export function answeredWrites(open: Loaded<OpenApprovalRow>, approval: Loaded<ApprovalRow>, answer: AnswerOf): TransactItem[] {
  const { waiting_since: _waiting, delivery: _delivery, delivery_reason: _reason, delivery_text: _text, ...row } = approval.row;
  const next: ApprovalRow = { ...row, state: "answered", answer_id: answer.answer_id, delivery: "pending" };
  return [
    // 待ちが解けた後の答えを通さない
    checkIfVersion({ table: "decisions", key: openApprovalKey(open.row), expect: open.stored, onConflict: "rebuild" }),
    replaceRead({ table: "decisions", codec: approvalCodec, read: approval, next, onConflict: "rebuild" }),
    putIfAbsent({
      table: "decisions",
      item: rowToCreate(answerCodec, { ...answer, version: 1, project_id: row.project_id, parent_id: row.approval_id, material_digest: row.material_digest }),
      onConflict: "rebuild",
    }),
  ];
}

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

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
    // `ndf ask` の質問と検証依頼は、その答えだけで答え、承認の語では答えない。マージとリリースの承認は、回答では受けない
    const needsMaterial = approval.row.gate === "ask" || approval.row.gate === "verify";
    if (!validAnswer(approval.row.gate, item, needsMaterial ? await readMaterial(ctx.db, approval.row.approval_id) : {})) return refuse(400, "item_invalid");
    const open = await sessionWaits(ctx.db, approval.row);
    if (approval.row.state !== "waiting" || open === null) return refuse(409, "state_mismatch");
    // 同じ承認を後から別の依頼が出し直したら、前の依頼への答えは待つ実行へ届かない（#1181）
    if ((await notWaitedOf(ctx.db, approval.row, await waitingApprovals(ctx.db, approval.row.project_id))) !== null) return refuse(409, "state_mismatch");
    // 見ていない中身を承認させない（I5）
    if (approval.row.version !== item.version || approval.row.material_digest !== item.material_digest) return refuse(409, "version_mismatch");

    const now = ctx.clock.iso();
    // 始めた受け入れテストの答えには、代えたことを添える。「後で」（できない）なら始めた記録を消し、まだ始めていない状態へ戻す
    const start = await startOf(ctx.db, approval.row, ctx.clock.epochMs());
    // 回答した人の呼び名は、NDF が回答に残す（`ndf ask` の質問と検証依頼）
    const mark = developerMarkOf(ctx.principal);
    const name = item.answer === "reply" || isVerifyWord(item.answer) ? await displayNameOf(ctx.db, owner) : "";
    return {
      result: { ok: true, item: { approval_id: item.approval_id, state: "answered", version: approval.row.version + 1 } },
      writes: [
        ...answeredWrites(open, approval, {
          answer_id: item.idempotency_key,
          word: item.answer,
          ...(item.reason === undefined ? {} : { reason: item.reason }),
          ...(item.option === undefined ? {} : { option: item.option }),
          ...(item.step === undefined ? {} : { step: item.step }),
          ...(start?.row.substituted === true ? { substitution: { required: start.row.required, actual: start.row.actual } } : {}),
          answered_by: { kind: "human", user_id: owner },
          ...(mark === undefined ? {} : { developer_mode: mark }),
          ...(name === "" ? {} : { answered_by_name: name }),
          answered_at: now,
        }),
        ...(start === null || item.answer !== "cannot" ? [] : [deleteIfVersion({ table: "local", key: acceptanceStartKey(start.row), expect: start.stored, onConflict: "rebuild" })]),
      ],
    };
  };

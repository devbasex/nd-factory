import { answerCodec, type AnswerRow, type ApprovalRow, openApprovalKey, type OpenApprovalRow } from "@nd-factory/contracts/rows/decisions";
import { repositoryKey, type RepositoryRow } from "@nd-factory/contracts/rows/projects";
import { acceptanceStartKey } from "@nd-factory/contracts/rows/local/acceptance-tests";
import { checkIfVersion, deleteIfVersion, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import { developerMarkOf } from "@nd-factory/core/auth";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Db } from "@nd-factory/core/db";
import type { Id } from "@nd-factory/core/ids";
import type { AnswerResume } from "../local/session-containers/message-resumes.ts";
import { canSee } from "../notices/create.ts";
import { type Loaded, personOf } from "../projects/rows.ts";
import { failed } from "../teams/rules.ts";
import { displayNameOf } from "../teams/seats.ts";
import { type AnswerFields, isVerifyWord, validAnswer } from "./answer-rules.ts";
import { replaceApproval, replaceApprovals } from "./marks.ts";
import { readMaterial } from "./material.ts";
import { HOLD_CAUSE, notWaitedOf, registrationOf } from "./answerable.ts";
import { isOpenToAnswer, loadApproval, sessionWaits, startOf, waitingApprovals } from "./waiting.ts";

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
 * 待っている印と依頼のどれかが変わっていたら読み直す。先に確定した答えがあれば、読み直しで state_mismatch になる。
 * 変化の印は、マシンの持ち主がプロジェクトのチームに席を持つときだけ進める。席を外れた人に、プロジェクトの変化を番号から知らせない
 */
export async function answeredWrites(db: Db, open: Loaded<OpenApprovalRow>, approval: Loaded<ApprovalRow>, answer: AnswerOf): Promise<TransactItem[]> {
  const { waiting_since: _waiting, delivery: _delivery, delivery_reason: _reason, delivery_text: _text, ...row } = approval.row;
  const next: ApprovalRow = { ...row, state: "answered", answer_id: answer.answer_id, delivery: "pending" };
  const { origin } = row;
  const isSeated = origin !== undefined && (await canSee(db, origin.owner_id, row.project_id));
  const change = { read: approval, next };
  const answerItem = putIfAbsent({
    table: "decisions",
    item: rowToCreate(answerCodec, { ...answer, version: 1, project_id: row.project_id, parent_id: row.approval_id, material_digest: row.material_digest }),
    onConflict: "rebuild",
  });
  return [
    // 待ちが解けた後の答えを通さない
    checkIfVersion({ table: "decisions", key: openApprovalKey(open.row), expect: open.stored, onConflict: "rebuild" }),
    ...(isSeated ? await replaceApprovals(db, [change], Date.parse(answer.answered_at)) : [replaceApproval(change)]),
    // 答えは PC が受け取るので、asks も進める
    { ...answerItem, marks: isSeated ? [{ machine_id: origin.machine_id, machine: ["asks"] }] : [] },
  ];
}

const refuse = (status: number, reason: string): HandlerOutput => ({ result: failed(status, reason), writes: [] });

/** 依頼の種類に合う答えか */
async function isAnswerFor(ctx: HandlerContext, { gate, approval_id }: ApprovalRow, item: Item): Promise<boolean> {
  // 起票しない答えは、起票の依頼だけが持つ
  if (item.answer === "rejected") return false;
  // `ndf ask` の質問と検証依頼は、その答えだけで答え、承認の語では答えない。マージとリリースの承認は、回答では受けない
  const needsMaterial = gate === "ask" || gate === "verify";
  return validAnswer(gate, item, needsMaterial ? await readMaterial(ctx.db, approval_id) : {});
}

/** registration は、答えるのに要るリポジトリの登録の行。要らない依頼では undefined */
type Answerable = { readonly approval: Loaded<ApprovalRow>; readonly open: Loaded<OpenApprovalRow>; readonly owner: Id<"usr">; readonly registration: Loaded<RepositoryRow> | undefined };

/** 答えてよい依頼と、待っている印と、答える人（マシンの持ち主）と、答えるのに要る登録の行。答えられなければ refused に断りを返す */
async function answerableOf(ctx: HandlerContext, item: Item): Promise<Answerable | { readonly refused: HandlerOutput }> {
  const refused = (status: number, reason: string) => ({ refused: refuse(status, reason) });
  const projectId = ctx.authz.projectId;
  const approval = projectId === null ? null : await loadApproval(ctx.db, projectId, item.approval_id);
  if (approval === null) return refused(404, "not_found");
  const { row } = approval;
  // 廃止したスプリントの依頼（origin が無い）は、待っている実行がもう無い
  if (row.origin === undefined) return refused(409, "state_mismatch");
  // 答えると、マシンの持ち主の権限で続きが動く
  const owner = row.origin.owner_id as Id<"usr">;
  if (personOf(ctx) !== owner) return refused(403, "not_machine_owner");
  if (!(await isAnswerFor(ctx, row, item))) return refused(400, "item_invalid");
  const open = await sessionWaits(ctx.db, row);
  if (!isOpenToAnswer(row) || open === null) return refused(409, "state_mismatch");
  // 同じ承認を同じセッションが後から出し直したら、前の依頼への答えは待つ実行へ届かない（#1181）
  if ((await notWaitedOf(ctx.db, row, await waitingApprovals(ctx.db, row.project_id))) !== null) return refused(409, "state_mismatch");
  // 登録していないリポジトリは、人が見た中身と本番へ出る中身が同じかを確かめられないので、登録するまで待たせる（#3493）
  const registration = await registrationOf(ctx.db, row);
  if (registration === null) return refused(HOLD_CAUSE.reason.status, HOLD_CAUSE.reason.code);
  // 見ていない中身を承認させない（I5）
  if (row.version !== item.version || row.material_digest !== item.material_digest) return refused(409, "version_mismatch");
  return { approval, open, owner, registration };
}

/** 確定する答えの欄。start は始めた受け入れテストの記録 */
async function answerFieldsOf(ctx: HandlerContext, item: Item, owner: Id<"usr">, start: Awaited<ReturnType<typeof startOf>>, now: string): Promise<AnswerOf> {
  // 回答した人の呼び名は、NDF が回答に残す（`ndf ask` の質問と検証依頼）
  const mark = developerMarkOf(ctx.principal);
  const name = item.answer === "reply" || isVerifyWord(item.answer) ? await displayNameOf(ctx.db, owner) : "";
  return {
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
  };
}

/** 本人が自分で確定した答えか。バトラー・オーガナイザー・送り直し（system）と、開発者モードの接続の AI が答えたものは当たらない */
export const isOwnAnswer = ({ answered_by, developer_mode }: Pick<AnswerRow, "answered_by" | "developer_mode">): boolean => answered_by.kind === "human" && developer_mode === undefined;

export const approvalsAnswerHandler =
  (answerResume: AnswerResume): Handler =>
  async (raw, ctx) => {
    const item = raw as Item;
    const found = await answerableOf(ctx, item);
    if ("refused" in found) return found.refused;
    const { approval, open, owner, registration } = found;

    const now = ctx.clock.iso();
    // 始めた受け入れテストの答えには、代えたことを添える。「後で」（できない）なら始めた記録を消し、まだ始めていない状態へ戻す
    const start = await startOf(ctx.db, approval.row, ctx.clock.epochMs());
    const answer = await answerFieldsOf(ctx, item, owner, start, now);
    const { origin } = approval.row;
    // 止まっているセッションなら、答えと同じトランザクションで再開を指示するか、再開を求める印を残す（#3834）
    const resume = origin === undefined || !isOwnAnswer(answer) ? { writes: [] } : await answerResume(ctx, origin, now);
    return {
      ...(resume.afterCommit === undefined ? {} : { afterCommit: resume.afterCommit }),
      result: { ok: true, item: { approval_id: item.approval_id, state: "answered", version: approval.row.version + 1 } },
      writes: [
        ...(await answeredWrites(ctx.db, open, approval, answer)),
        // 読んだ直後に登録が外れたら確定せず、読み直して待たせる
        ...(registration === undefined ? [] : [checkIfVersion({ table: "projects", key: repositoryKey(registration.row), expect: registration.stored, onConflict: "rebuild" })]),
        ...(start === null || item.answer !== "cannot" ? [] : [deleteIfVersion({ table: "local", key: acceptanceStartKey(start.row), expect: start.stored, onConflict: "rebuild" })]),
        ...resume.writes,
      ],
    };
  };

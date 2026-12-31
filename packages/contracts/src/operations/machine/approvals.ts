import { z } from "zod";
import { idOf } from "../../ids.ts";
import { ISSUE_STEP, sha256Hex, STOP_TEXT_MAX, uuid } from "../../rows/common.ts";
import { ANSWER_REASON_MAX, approvalIssuer, approvalMaterial, askMaterial, askOption, deliveryReason, unreadWaitings, VERIFY_STEPS_MAX } from "../../rows/decisions.ts";
import { substitution } from "../../rows/local/acceptance-environments.ts";
import { heldRefusal, refusal } from "../../refusal.ts";
import { githubRepo, issueTracker, utcDateTime } from "../../values.ts";
import { ownedBy, PERIODIC } from "../marks.ts";
import { batchItemResult, requestIntervalSeconds } from "./shared.ts";

const { self } = ownedBy("#8");

export const APPROVALS_OPERATIONS = [
  // 同じ問いへ前の答えを送り直した依頼を、主体 system で操作の記録に残す
  self("machine", "machine.approvals.create", "write", { auditKeys: ["approval_id"] }),
  self("machine", "machine.approval_answers.list", "write", PERIODIC),
  self("machine", "machine.approval_answer_results.create", "write"),
] as const;

// ---- セッションの承認 ----

// セッションのコンテナの中の実行を指す。会話のコンテナの ID は、セッションの ID と同じ。issue が null なら、Issue を持たないリリースの確認か質問
const approvalIdent = { container_id: idOf("ses"), repository: githubRepo, issue: z.int().min(1).nullable() };
// 承認の依頼 1 件の材料。要約値は、切る前・伏せ字の前の値から nd ランタイムだけが計算する。
// issuer は依頼を出した者（#1385）。送らない前の nd ランタイムの依頼は、オーガナイザーが出したものとして今のとおり人へ出す。
// tracker は依頼のリポジトリのチケットの管理先で、GitHub でないときだけ付ける（#2359）
export const approvalRequest = z.strictObject({ ...approvalIdent, pr: z.int().min(1).nullable(), step: ISSUE_STEP, what: z.string().min(1).max(200), digest: sha256Hex, material: approvalMaterial, issuer: approvalIssuer.optional(), tracker: issueTracker.optional() });
export type ApprovalRequest = z.infer<typeof approvalRequest>;
// closed は、その承認をもう待っていない。何も変えない。held（リポジトリが未登録など）と refused は、理由と次にすることを添える。
// 使える機能 approval_refusals を知らせない版は読めないので、API は知らせる版にだけ返す（#3493）
export const approvalResponse = z.discriminatedUnion("result", [
  z.strictObject({ result: z.enum(["recorded", "closed"]), request_interval_seconds: requestIntervalSeconds }),
  refusal.extend({ result: refusal.shape.result.extract(["refused", "held"]), request_interval_seconds: requestIntervalSeconds }),
]);

// セッションのコンテナごとの、今待っている承認の要約値。読めなかったコンテナは載せない（サーバーは前の依頼を保つ）。
// complete は、待っているものを全部読めて、切ってもいなければ真。偽なら、サーバーは digests に無い依頼を取り消さず、確かめられない依頼として残す。
// unread は、偽のときの、読めなかった理由と件数。どちらも送らない前の版の一覧は、全部とみなす（#3558）
export const WAITING_APPROVALS_MAX = 50;
export const waitingPlace = z.strictObject({ container_id: idOf("ses"), repository: githubRepo, digests: z.array(sha256Hex).max(WAITING_APPROVALS_MAX), complete: z.boolean().optional(), unread: unreadWaitings.optional() });
export type WaitingPlace = z.infer<typeof waitingPlace>;
// 全部を読めなかった理由が、主リポジトリでないクローンの `ndf run --status` を読めないことだけで、そのリポジトリの名前がどれも分かるセッションと、その名前。
// 載っていれば、サーバーは complete が偽でも、ここに無いリポジトリの、digests に無い依頼を取り消す（#3868）
export const UNREAD_REPOSITORIES_MAX = 50;
export const unreadRepositories = z.strictObject({ container_id: idOf("ses"), repositories: z.array(githubRepo).min(1).max(UNREAD_REPOSITORIES_MAX) });
export type UnreadRepositories = z.infer<typeof unreadRepositories>;
// 依頼をまだ作っていない承認。nd ランタイムは machine.approvals.create で承認資料を送る
export const wantedApproval = z.object({ container_id: idOf("ses"), digest: sha256Hex });
export type WantedApproval = z.infer<typeof wantedApproval>;
// 届いているが、リポジトリの登録などが済むまで回答できない承認
export const heldApproval = heldRefusal.pick({ reason: true, next: true }).extend({ container_id: idOf("ses"), digest: sha256Hex });

// 1 回のやりとりに載る答えの数
export const APPROVAL_ANSWERS_MAX = 64;
export const approvalAnswersRequest = z.strictObject({});
const answerIdent = { answer_id: uuid, ...approvalIdent, digest: sha256Hex };
// 答えた時刻。ミッションのセッションに置く承認の証拠に書く。使える機能 approval_evidence を知らせない版は知らない項目で応答の全体を読めないので、付けない
const answeredAt = { answered_at: utcDateTime.optional() };
// 人が読んだ承認（digest）への答え。その承認を待たなくなるまで、同じ形で返す
export const approvalAnswer = z.discriminatedUnion("kind", [
  z.strictObject({ ...answerIdent, ...answeredAt, kind: z.literal("approval"), word: z.enum(["approved", "request_changes"]), reason: z.string().min(1).max(ANSWER_REASON_MAX).nullable() }),
  // `ndf ask` の質問への回答。コンテナの中で `ndf ask answer` を打つ。渡せなければ結果の issue は null
  z.strictObject({
    ...answerIdent,
    ...answeredAt,
    kind: z.literal("ask"),
    question_id: askMaterial.shape.question_id,
    option: askOption.shape.label.nullable(),
    note: z.string().min(1).max(ANSWER_REASON_MAX).nullable(),
    // 回答した人の呼び名。NDF が回答に残す
    by: z.string().min(1).max(100),
    // 検証依頼の「期待と違う」で、違った手順の番号。ほかの回答には無い。検証依頼は、それを読める nd ランタイムだけが送るので、前の版には届かない
    step: z.int().min(1).max(VERIFY_STEPS_MAX).optional(),
    // 受け入れテストを、要る環境の代わりに別の環境で行ったこと。代えていない回答には無い。行の ID を付けた検証依頼への回答だけが持ち、行の ID を送る nd ランタイムはこれを読めるので、前の版には届かない
    substitution: substitution.optional(),
    // 人が読んだ中身が、何回目の直しの後か（#3581）。使える機能 ask_revision を知らせない版は知らない項目で応答の全体を読めないので、付けない
    revision: askMaterial.shape.revision,
  }),
]);
export type ApprovalAnswer = z.infer<typeof approvalAnswer>;
export const approvalAnswersResponse = z.strictObject({ answers: z.array(approvalAnswer).max(APPROVAL_ANSWERS_MAX), request_interval_seconds: requestIntervalSeconds });

// 渡せなかった答え。渡ったことは、その承認を待たなくなったことで分かるので知らせない
export const approvalAnswerResult = z.strictObject({ ...answerIdent, state: z.literal("failed"), reason: deliveryReason, text: z.string().max(STOP_TEXT_MAX).nullable() });
export type ApprovalAnswerResult = z.infer<typeof approvalAnswerResult>;
export const approvalAnswerResultsRequest = z.strictObject({ results: z.array(approvalAnswerResult).min(1).max(APPROVAL_ANSWERS_MAX) });
// closed は、もう答えを待っていない依頼の結果。何も変えない
export const approvalAnswerResultsResponse = z.strictObject({ results: z.array(batchItemResult).max(APPROVAL_ANSWERS_MAX), request_interval_seconds: requestIntervalSeconds });

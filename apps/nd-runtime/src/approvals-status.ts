import { join } from "node:path";
import { ITEM_REASONS, type ReasonDef, REQUEST_REASONS } from "@nd-factory/contracts/reasons";
import { type ApprovalIntake, approvalIntakes } from "@nd-factory/contracts/runtime-channel/sessions";
import type { TriageOutcome } from "./approval-triages.ts";
import { readJsonFile } from "./questions.ts";
import { type FailedOutcome, nextOfRejected, nextText } from "./rejected-requests.ts";

// 承認の受付の結果（サーバーが受けた・待たせている・断った）。nd ランタイムが共有の場所の 1 つのファイルに毎回まるごと書き、コンテナの中の `nd-approvals` が読む
// （docs/nd-factory/detail/decisions.md の「登録していないリポジトリの承認」、#3493）。表示だけに使い、書き換えられても承認の状態は変わらない

/** コンテナ 1 つの共有の場所 dir の、受付の結果のファイル */
export const approvalsStatusPath = (dir: string): string => join(dir, "approvals-status.json");

export type Refused = Pick<ApprovalIntake, "reason" | "next">;

// ---- 理由の文 ----

/** 登録していないリポジトリの承認を、登録するまで待たせている */
export const UNREGISTERED = "repository_unregistered";
/** 理由のコードの文。無いコードは、コードのまま出す */
const REASON_TEXTS: ReadonlyMap<string, string> = new Map([
  [UNREGISTERED, "リポジトリが未登録です"],
  ["not_found", "サーバーに、このセッションの記録がありません"],
  ["body_invalid", "承認の資料の形が違います"],
  ["content_rejected", "承認の資料に、保存できない値があります"],
  ["feature_disabled", "この機能は、この nd-factory では使えません"],
]);
/** 会話への知らせに、コードを出してよい理由 */
export const INTAKE_REASONS: readonly Pick<ReasonDef, "code">[] = [...REQUEST_REASONS, ...ITEM_REASONS, ...[...REASON_TEXTS.keys()].map((code) => ({ code }))];

const refusedText = ({ reason, next }: Refused): string => {
  const why = reason === null ? "理由は分かりません" : (REASON_TEXTS.get(reason) ?? reason);
  return next === null ? why : `${why}。${nextText(next)}`;
};

/** `nd-approvals` の行の「受付」の欄。intake は、ファイルが無い・読めない・その承認が載っていないとき undefined */
export function intakeText(intake: ApprovalIntake | undefined): string {
  switch (intake?.status) {
    case undefined:
      return "受付は確かめられません";
    case "accepted":
      return "受付済み";
    case "pending":
      return "送る前";
    case "held":
      return `待たせています: ${intake.reason === UNREGISTERED ? `${REASON_TEXTS.get(UNREGISTERED)}。持ち主が登録すると続きます` : refusedText(intake)}`;
    case "refused":
      return `断られました: ${refusedText(intake)}`;
  }
}

/** 待たせている依頼への返しに添える文 */
export const heldTriageText = (reason: string): string =>
  `${reason === UNREGISTERED ? "リポジトリがプロジェクトに登録されていないため、" : ""}待たせています。依頼は持ち主に届いています。出し直さないでください`;

/** 前に断られていて依頼の行が無い承認への返しは、`not_found` でなく、断られたときの理由にする */
export function withEarlierRefusal(outcome: TriageOutcome, intake: ApprovalIntake | undefined): TriageOutcome {
  if (outcome.result !== "refused" || outcome.reason !== "not_found" || intake?.status !== "refused") return outcome;
  return { ...outcome, reason: intake.reason ?? outcome.reason, text: `承認の依頼が断られているため、捌けません。${refusedText(intake)}` };
}

/** 要求ごと断られた返しに、サーバーの理由と、次にすることを添える。直し方の文が既にあれば、それを残す */
export function withRejection(outcome: TriageOutcome, rejected: FailedOutcome | undefined): TriageOutcome {
  if (rejected === undefined || outcome.result !== "refused") return outcome;
  return { ...outcome, reason: rejected.reason ?? "unknown", text: outcome.text ?? nextText(nextOfRejected(rejected)) };
}

/** 共有の場所 dir に置かれた受付の結果を、要約値から引く表。無いか読めなければ空 */
export async function readIntakes(dir: string): Promise<ReadonlyMap<string, ApprovalIntake>> {
  return new Map((await readJsonFile(approvalsStatusPath(dir), approvalIntakes))?.map((intake) => [intake.digest, intake]));
}

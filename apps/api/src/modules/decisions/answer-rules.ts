import { type ApprovalGate, type ApprovalMaterial, VERIFY_WORDS, type VerifyWord } from "@nd-factory/contracts/rows/decisions";

// 区分ごとに受ける答えの決まり。人の答え（approvals.answer）と、オーガナイザーが自分で答える返し（machine.approval_triages.create）が同じものを使う

/** 答え 1 つ。reason は添える文、option は質問の選択肢の名前、step は検証依頼の「期待と違う」で違った手順の番号 */
export type AnswerFields = {
  readonly answer: "approved" | "request_changes" | "rejected" | "reply" | VerifyWord;
  readonly reason?: string;
  readonly option?: string;
  readonly step?: number;
};

export const isVerifyWord = (word: AnswerFields["answer"]): word is VerifyWord => (VERIFY_WORDS as readonly string[]).includes(word);

// 区分ごとに受ける答えの語。`ndf ask` の質問は回答（reply）だけ、検証依頼はその 3 つの答えだけ、ほかは承認の語だけで答える
const wordFits = (gate: ApprovalGate, word: AnswerFields["answer"]): boolean => {
  if (gate === "ask") return word === "reply";
  if (gate === "verify") return isVerifyWord(word);
  return word !== "reply" && !isVerifyWord(word);
};

// 回答は、選択肢の名前か文の少なくともどちらかを持ち、選択肢の名前は質問の選択肢のどれか
const validReply = (item: AnswerFields, material: Pick<ApprovalMaterial, "ask">): boolean =>
  item.option === undefined ? item.reason !== undefined && item.reason.trim() !== "" : material.ask?.options.some((o) => o.label === item.option) === true;

// 検証依頼の答え。添える文は空白だけでなく、違った手順の番号は依頼の手順の中にある
function validVerify(item: AnswerFields, material: Pick<ApprovalMaterial, "verify">): boolean {
  if (item.answer !== "as_expected" && (item.reason === undefined || item.reason.trim() === "")) return false;
  if (item.answer !== "different") return true;
  return material.verify !== undefined && item.step !== undefined && item.step <= material.verify.steps.length;
}

/** 区分の答えとして受けられるか。起票しない答え（rejected）は、フロントの起票の依頼だけが使うので、ここでは区分の語として見る */
export function validAnswer(gate: ApprovalGate, item: AnswerFields, material: Pick<ApprovalMaterial, "ask" | "verify">): boolean {
  if (!wordFits(gate, item.answer)) return false;
  if (item.answer === "reply") return validReply(item, material);
  if (isVerifyWord(item.answer)) return validVerify(item, material);
  // 差し戻しの理由が要ることは、入力の形（人の答え）と返しの検査（オーガナイザーの答え）が見る
  return true;
}

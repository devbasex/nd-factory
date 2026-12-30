import { ndfAskShowCommand } from "@nd-factory/contracts/ndf-run";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { type Approval, GATE_KEYS } from "./approval-material.tsx";

// 資料から会話へ聞く「質問する」と、その問い合わせの文（docs/nd-factory/detail/decisions.md の「質問を会話の中で受ける」）。
// 会話の横のパネル（R17）と「承認待ち・問い合わせ」の詳細（R16）が、同じ文を入力欄へ入れる

/** `ndf ask` の質問か検証依頼なら、その質問の ID。ほかの承認では null */
export const questionIdOf = ({ material }: Approval): string | null => material?.ask?.question_id ?? material?.verify?.question_id ?? null;

/** 依頼の対象。Issue が無ければ、依頼の出たリポジトリ（検証依頼は対象の番号も付ける）。どれも分からなければ空 */
const targetOf = ({ issues, place, material }: Approval): string => (issues.length > 0 ? issues.join(" ") : `${place?.repository ?? ""}${material?.verify?.target.ref ?? ""}`);

/** 問い合わせの文。質問と検証依頼には、受けたオーガナイザーが全文を引けるように ID・区分・対象を添える */
function askDraftOf(t: ReturnType<typeof useI18n>["t"], approval: Approval): string {
  const head = t("local.approval.askDraft", { title: approval.title });
  const id = questionIdOf(approval);
  if (id === null) return head;
  const target = targetOf(approval);
  return [
    head,
    t("local.approval.askDraftId", { id, command: ndfAskShowCommand(id) }),
    t("local.approval.askDraftKind", { kind: t(GATE_KEYS[approval.gate]) }),
    ...(target === "" ? [] : [t("local.approval.askDraftTarget", { target })]),
  ].join("\n");
}

/** 「質問する」。onAsk は、会話の入力欄に下書きを入れる口。送れない会話（null）と、まだ読めていない依頼では出さない */
export function AskButton({ approval, onAsk }: { approval: Approval | null; onAsk: ((draft: string) => void) | null }) {
  const { t } = useI18n();
  return onAsk === null || approval === null ? null : <Button onClick={() => onAsk(askDraftOf(t, approval))}>{t("local.approval.ask")}</Button>;
}

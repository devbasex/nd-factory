import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { Approval } from "./approval-material.tsx";

// 上限で切った項目の名前と、減らした件数（docs/nd-factory/detail/decisions.md の「判断資料」と「検証依頼」）

type Material = NonNullable<Approval["material"]>;

/** 質問の項目の、フロントでの名前。キーは nd ランタイムと API が truncated に入れる名前 */
const ASK_LABELS: Readonly<Record<string, MessageKey>> = {
  source: "local.ask.source",
  question: "local.ask.decide",
  blocked: "local.ask.blocked",
  findings: "local.ask.findings",
  evidence: "local.ask.tabs.evidence",
  links: "local.ask.evidenceKinds.link",
  options: "local.ask.changes",
  compare: "local.ask.compare",
  sample: "local.ask.sample",
  recommendation: "local.ask.reason",
  changes_if: "local.ask.changesIf",
  reversible: "local.ask.reversible",
};

/** 検証依頼の項目の、フロントでの名前 */
const VERIFY_LABELS: Readonly<Record<string, MessageKey>> = {
  title: "local.verify.title",
  target: "local.verify.target",
  purpose: "local.verify.purpose",
  why_you: "local.verify.whyYou",
  cost: "local.verify.cost",
  preparation: "local.verify.preparation",
  steps: "local.verify.steps",
  rollback: "local.verify.rollback",
};

/** 上限で切った項目の名前。件数を減らした項目には、減らした数を添える。切っていなければ何も出さない */
export function TruncatedNote({ material }: { material: Material | null }) {
  const { t } = useI18n();
  if (material === null || material.truncated.length === 0) return null;
  const labels = material.ask !== undefined ? ASK_LABELS : material.verify !== undefined ? VERIFY_LABELS : {};
  const names = material.truncated.map((name) => {
    const key = labels[name];
    const label = key === undefined ? name : t(key);
    const count = material.omitted?.find((o) => o.name === name)?.count;
    return count === undefined ? label : t("screens.approvalDetail.items.omitted", { name: label, count });
  });
  return <p className="nd-note">{t("screens.approvalDetail.items.truncated", { names: names.join(", ") })}</p>;
}

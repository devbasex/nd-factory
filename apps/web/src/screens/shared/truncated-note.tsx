import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";
import { formatNumber } from "../../i18n/format.ts";
import type { MessageKey, Translator } from "../../i18n/translate.ts";
import type { Approval } from "./approval-material.tsx";

// 上限で切った一覧の残りの数と、切った項目の名前・減らした件数（docs/nd-factory/refusal-rules.md の「断る・待たせる・減らすときに出すもの」、docs/nd-factory/detail/decisions.md の「判断資料」と「検証依頼」）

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

/** 依頼の前置きの項目の、フロントでの名前 */
const BRIEF_LABELS: Readonly<Record<string, MessageKey>> = {
  asks_for: "local.outline.head.asksFor",
  target: "local.outline.head.target",
  premise: "local.outline.head.premise",
  problem: "local.outline.head.problem",
  to_decide: "local.outline.head.toDecide",
  background: "local.outline.head.background",
  happens_next: "local.outline.head.happensNext",
  revisions: "local.outline.head.revisions",
};

/** 依頼の項目の、フロントでの名前。知らない項目は NDF の名前のまま返す */
export function fieldLabel(name: string, t: Translator): string {
  const key = BRIEF_LABELS[name] ?? ASK_LABELS[name] ?? VERIFY_LABELS[name];
  return key === undefined ? name : t(key);
}

/** 前置きの、上限で切った項目の名前 */
export function HeadTruncatedNote({ names }: { names: readonly string[] }) {
  const { t } = useI18n();
  return names.length === 0 ? null : <p className="nd-note">{t("screens.approvalDetail.items.truncated", { names: names.map((name) => fieldLabel(name, t)).join(", ") })}</p>;
}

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

/**
 * 上限で切った一覧の下に、残りの数と、全部を見る方法を出す。all は全部を見る方法の文かリンク。
 * 残りの数が届いていないか、切っていなければ何も出さない。
 * 残りの数を返す API の一覧（#3687・#3688・#3689）が使う
 * @internal
 */
export function RemainingNote({ remaining, all }: { remaining: number | undefined; all: ReactNode }) {
  const { t, locale } = useI18n();
  if (remaining === undefined || remaining === 0) return null;
  return (
    <p className="nd-note" data-part="remaining">
      {t("common.remaining", { items: formatNumber(remaining, locale) })} {all}
    </p>
  );
}

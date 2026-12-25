import type { ReactNode } from "react";
import { useI18n } from "../../i18n/context.ts";
import { DetailList } from "../../ui/detail-list.tsx";
import { RefText } from "../../ui/github-ref.tsx";
import { StatusBadge } from "../../ui/status-badge.tsx";
import type { Approval } from "./approval-material.tsx";
import { criteriaChanges } from "./criteria-changes.ts";

// 要求の承認の資料（docs/nd-factory/detail/decisions.md の「要求の承認の資料」、#2559）。Issue を開かずに、作ってよいかを決められるようにする。
// どの項目も省けるので、ある項目だけを節にする

function Items({ lines }: { lines: readonly string[] }) {
  return (
    <ul>
      {lines.map((line, index) => (
        <li key={index}>
          <RefText text={line} />
        </li>
      ))}
    </ul>
  );
}

/** 前に承認した受け入れ条件との違い。追加・削除・変更を語の札で見分ける */
function CriteriaDiff({ approved, current }: { approved: readonly string[]; current: readonly string[] }) {
  const { t } = useI18n();
  const { added, removed, changed } = criteriaChanges(approved, current);
  const lines: { kind: "added" | "removed" | "changed"; body: ReactNode }[] = [
    ...changed.map(({ before, after }) => ({
      kind: "changed" as const,
      body: (
        <DetailList
          items={[
            { name: t("screens.approvalDetail.items.before"), value: <RefText text={before} /> },
            { name: t("screens.approvalDetail.items.after"), value: <RefText text={after} /> },
          ]}
        />
      ),
    })),
    ...added.map((text) => ({ kind: "added" as const, body: <RefText text={text} /> })),
    ...removed.map((text) => ({ kind: "removed" as const, body: <RefText text={text} /> })),
  ];
  return (
    <section data-requirement="changes">
      <h3>{t("screens.approvalDetail.requirement.changes")}</h3>
      {lines.length === 0 ? (
        <p>{t("screens.approvalDetail.requirement.noChanges")}</p>
      ) : (
        <ul className="nd-checks">
          {lines.map(({ kind, body }, index) => (
            <li key={index} data-change={kind}>
              <StatusBadge tone="neutral" labelKey={`screens.approvalDetail.requirement.${kind}`} />
              <div>{body}</div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function RequirementMaterial({ material }: { material: NonNullable<Approval["material"]> }) {
  const { t } = useI18n();
  const { purpose, acceptance_criteria: criteria = [], approved_criteria: approved = [], unchanged = [], decisions = [] } = material;
  return (
    <>
      {purpose === undefined ? null : (
        <section data-requirement="purpose">
          <h3>{t("screens.approvalDetail.requirement.purpose")}</h3>
          <p className="nd-plain">
            <RefText text={purpose} />
          </p>
        </section>
      )}
      {/* 今の受け入れ条件が届いていなければ比べない。比べると、すべて消したように見える */}
      {approved.length === 0 || material.acceptance_criteria === undefined ? null : <CriteriaDiff approved={approved} current={criteria} />}
      {criteria.length === 0 ? null : (
        <section data-requirement="criteria">
          <h3>{t("screens.approvalDetail.items.criteria")}</h3>
          <Items lines={criteria} />
        </section>
      )}
      {unchanged.length === 0 ? null : (
        <section data-requirement="unchanged">
          <h3>{t("screens.approvalDetail.requirement.unchanged")}</h3>
          <Items lines={unchanged} />
        </section>
      )}
      {decisions.length === 0 ? null : (
        <section data-requirement="decisions">
          <h3>{t("screens.approvalDetail.requirement.decisions")}</h3>
          <ul>
            {decisions.map((decision, index) => (
              <li key={index}>
                <strong>
                  <RefText text={decision.decide} />
                </strong>
                <DetailList
                  items={[
                    { name: t("screens.approvalDetail.requirement.recommendation"), value: <RefText text={decision.recommendation} /> },
                    { name: t("screens.approvalDetail.requirement.reason"), value: <RefText text={decision.reason} /> },
                  ]}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

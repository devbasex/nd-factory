import { type DevelopmentProgressLink, type DevelopmentProgressRow, isWaitingForPerson } from "@nd-factory/contracts/development/progress";
import { useMemo } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { formatDateTime } from "../../i18n/format.ts";
import { projectSettingsPath } from "../../routes/route-table.ts";
import { developmentProgressOf } from "../../transcript/development-progress.ts";
import type { AssistantBlock } from "../../transcript/types.ts";
import { NEW_TAB } from "../shared/refusal-next-step.tsx";
import { preparingPath } from "./new-session-dialog.tsx";

// 開発への移行の進みのカード（docs/nd-factory/detail/development-start.md の「進みのカード」）。結果にある状態を描くだけで、API は呼ばない

type Block = Extract<AssistantBlock, { type: "tool_use" }>;

function Target({ link }: { link: DevelopmentProgressLink }) {
  switch (link.to) {
    case "github":
      return <a href={link.url} {...NEW_TAB}>{link.text}</a>;
    case "project":
      return <Link to={projectSettingsPath(link.project_id)}>{link.text}</Link>;
    case "session":
      return <Link to={preparingPath(link.machine_id, link.session_id)}>{link.text}</Link>;
  }
}

/** 本人の操作を待つ行を先に並べる。ほかは、進む順のまま */
const waitingFirst = (rows: readonly DevelopmentProgressRow[]): DevelopmentProgressRow[] => rows.toSorted((a, b) => Number(isWaitingForPerson(b.state)) - Number(isWaitingForPerson(a.state)));

export function DevelopmentProgressCard({ block }: { block: Block }) {
  const { t, locale, timeZone } = useI18n();
  const card = useMemo(() => developmentProgressOf(block.result), [block.result]);
  if (card === null) return null;
  return (
    <section className="nd-handoff-card" aria-label={t("local.progress.title")}>
      <h3>{t("local.progress.title")}</h3>
      <p className="nd-note">{t("local.progress.lead", { at: formatDateTime(card.at, { locale, timeZone }) })}</p>
      <dl className="nd-detail">
        {waitingFirst(card.rows).map(({ kind, state, links }) => (
          <div key={kind} data-row={kind}>
            <dt>{t(`local.progress.kind.${kind}`)}</dt>
            <dd>
              {isWaitingForPerson(state) ? <strong>{t(`local.progress.state.${state}`)}</strong> : t(`local.progress.state.${state}`)}
              {links.map((link, i) => (
                <span key={i}>
                  {" "}
                  <Target link={link} />
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

import { useContext } from "react";
import { Link } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { projectSettingsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import type { RefusalNext } from "./refusal-next.ts";

// 断られた操作の次の一手を、押した所に出す部品。開く所は新しいタブで開き、このページに入力した内容を残す

/** 入力した内容を残すため、新しいタブで開くリンクの属性 */
export const NEW_TAB = { target: "_blank", rel: "noopener noreferrer" } as const;

/** リポジトリの登録へ進む一手。登録できるのはチームのオーナーだけなので、オーナーには設定を開くリンクを、ほかの人には頼む文を出す */
export function RegisterStep({ projectId, newTab = false }: { projectId: string; newTab?: boolean }) {
  const { t } = useI18n();
  const { teams, projects } = useContext(SessionFeedContext);
  const teamId = projects.find((project) => project.project_id === projectId)?.team_id;
  const isOwner = teams?.some((team) => team.team_id === teamId && team.my_role === "owner") === true;
  if (!isOwner) return t("screens.approvals.hold.askOwner");
  return (
    <Link className="nd-link-block" to={`${projectSettingsPath(projectId)}?item=repositories`} {...(newTab ? NEW_TAB : {})}>
      {t("screens.approvals.hold.openSettings")}
    </Link>
  );
}

/** 次の一手として開く所か、待てばよいことの文 */
export function OpenStep({ next }: { next: RefusalNext }) {
  const { t } = useI18n();
  if (next.kind === "wait") return t("write.refused.wait");
  if ("projectId" in next) return <RegisterStep projectId={next.projectId} newTab />;
  if (next.href === null) return null;
  if (next.external) {
    return (
      <a className="nd-link-block" href={next.href} {...NEW_TAB}>
        {t(next.labelKey)}
      </a>
    );
  }
  return (
    <Link className="nd-link-block" to={next.href} {...NEW_TAB}>
      {t(next.labelKey)}
    </Link>
  );
}

export type RefusalNextStepProps = {
  next: RefusalNext;
  busy: boolean;
  /** 断られたときの内容を、もう一度送る。押すまで送らない */
  onAgain: () => void;
};

/** 次の一手と、断られたときの内容でもう一度押すボタン。理由の文は呼ぶ側が出す */
export function RefusalNextStep({ next, busy, onAgain }: RefusalNextStepProps) {
  const { t } = useI18n();
  return (
    <div data-part="refusal-next" data-next={next.kind}>
      <p>
        <OpenStep next={next} />
      </p>
      <p className="nd-note">{t(next.kind === "wait" ? "write.refused.keptWait" : "write.refused.kept")}</p>
      <Button busy={busy} onClick={onAgain}>
        {t("write.refused.again")}
      </Button>
    </div>
  );
}

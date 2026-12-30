import { useContext } from "react";
import { Link } from "react-router";
import type { ListRow } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { type MessageKey, reasonKey } from "../../i18n/translate.ts";
import { projectSettingsPath } from "../../routes/route-table.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";

// 待たせている依頼（リポジトリの登録などが済むまで回答できない承認）の印・理由・次の一手（#3493）。一覧の行と詳細が同じものを使う

export type Hold = NonNullable<ListRow<"approvals.list">["hold"]>;

export const holdReasonKey = (hold: Hold): MessageKey => reasonKey(hold.reason);

/** 「登録を待っています」の印。登録で進まない待たせ方には付けない */
export const HoldBadge = ({ hold }: { hold: Hold }) => (hold.next === "register" ? <StatusBadge tone="pending" labelKey="screens.approvals.hold.waiting" /> : null);

/** 次の一手。リポジトリを登録できるのはチームのオーナーだけなので、オーナーには設定を開くリンクを、ほかの人には頼む文を出す */
export function HoldNext({ hold, projectId }: { hold: Hold; projectId: string }) {
  const { t } = useI18n();
  const { teams, projects } = useContext(SessionFeedContext);
  if (hold.next !== "register") return null;
  const teamId = projects.find((project) => project.project_id === projectId)?.team_id;
  const isOwner = teams?.some((team) => team.team_id === teamId && team.my_role === "owner") === true;
  return (
    <p className="nd-note" data-part="hold-next">
      {isOwner ? (
        <Link className="nd-link-block" to={`${projectSettingsPath(projectId)}?item=repositories`}>
          {t("screens.approvals.hold.openSettings")}
        </Link>
      ) : (
        t("screens.approvals.hold.askOwner")
      )}
    </p>
  );
}

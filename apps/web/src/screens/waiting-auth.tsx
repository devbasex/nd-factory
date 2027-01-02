import { useContext } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatElapsed } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import type { AuthSession } from "./frame/bell-items.ts";
import { SessionFeedContext } from "./local/session-feed.ts";
import { sessionPath } from "./local/session-nav.tsx";
import { connectorTypeOf, connectRejectedKey, serviceNameOf, startConnecting, usePressing } from "./shared/connector-connecting.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { AnswerProject } from "./shared/shown-project.tsx";

// 「承認待ち・問い合わせ」で選んだ、コネクタの認証の依頼（docs/nd-factory/connector-auth-requests.md）。「認証」は、「プラグイン」のページの「接続する」「接続し直す」と同じ操作である

// 断られる理由のうち not_found は、認証が済んだか、作り直された依頼
const rejectedKey = (status: number, reason: string): MessageKey => (reason === "not_found" ? "screens.approvals.auth.late" : connectRejectedKey(status, reason));

type Props = { client: RouteClient<"R16">; io: ScreenIo; request: ListRow<"connector_auth_requests.list">; sessions: readonly AuthSession[]; onAnswered: (message: MessageKey) => void };

export function AuthWaiting({ client, io, request, sessions, onAnswered }: Props) {
  const { t, locale, timeZone } = useI18n();
  const { teams } = useContext(SessionFeedContext);
  const pressing = usePressing(useSettingsAction(client, io, { returnTo: "/approvals", failed: "screens.connectors.failed", rejectedKey }));
  const { action, press, run } = pressing;
  const online = io.online();
  const { request_id, connector, connection_id, team_id, host, created_at } = request;
  const name = serviceNameOf(request, locale);
  const team = teams?.find((one) => one.team_id === team_id)?.name;
  const type = connectorTypeOf(connector);
  const authenticate = () => startConnecting(pressing, request_id, { connector, name, host }, connection_id === null ? { team_id } : { connection_id }, () => onAnswered("screens.approvals.notes.authDone"));
  const decline = () => press(request_id, () => run("connector_auth_requests.decline", undefined, { ids: { request_id } }, "screens.approvals.notes.authDeclined", () => onAnswered("screens.approvals.notes.authDeclined")));
  return (
    <>
      <DetailList
        items={[
          {
            name: t("screens.approvals.auth.sessions"),
            value: sessions.map(({ id, name: session, place }) => {
              const text = session ?? t("screens.approvals.auth.unnamed");
              return (
                <div key={id} data-session={id}>
                  {place === null ? text : <Link to={sessionPath(place)}>{text}</Link>}
                </div>
              );
            }),
          },
          { name: t("screens.approvals.auth.target"), value: team === undefined ? name : t("screens.approvals.auth.ofTeam", { team, service: name }) },
          { name: t("screens.approvals.auth.waited"), value: <time dateTime={created_at}>{formatElapsed(created_at, io.clock.epochMs(), { locale, timeZone })}</time> },
        ]}
      />
      {type?.type === "login" ? <p className="nd-note">{t("screens.approvals.auth.loginBefore", { name, host: new URL(type.origin).hostname })}</p> : null}
      <div className="nd-answer-bar">
        <AnswerProject />
        <Button variant="primary" needsConnection={!online} busy={action.busy} onClick={authenticate}>
          {t("screens.approvals.auth.authenticate")}
        </Button>
        <Button needsConnection={!online} busy={action.busy} onClick={decline}>
          {t("screens.approvals.auth.decline")}
        </Button>
      </div>
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </>
  );
}

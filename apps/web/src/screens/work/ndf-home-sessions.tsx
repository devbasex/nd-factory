import { isContainerActive } from "@nd-factory/contracts/rows/local";
import { type ReactNode, useContext } from "react";
import { Link, useLocation } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { Button } from "../../ui/button.tsx";
import { controlBlock } from "../local/session-control.tsx";
import { UnsavedCounts } from "../local/unsaved-counts.tsx";
import { SessionFeedContext } from "../local/session-feed.ts";
import { containerKey } from "../local/session-list.ts";
import { containerPath, useSessionName } from "../local/session-nav.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";

// ndf-home の指す先を変える前に見る、その ndf-home のセッション（docs/nd-factory/detail/ndf-home-removal.md の「登録の解除」）。
// 動いているものがあれば、理由・名前・止める入口を出す。止めてあるものは、再開できなくなることと、push していない変更を知らせる

type Container = ListRow<"session_containers.list">;

/** その ndf-home の、動いているセッションと、止めてあるセッション */
export function homeSessions(containers: readonly Container[], projectId: string): { active: Container[]; stopped: Container[] } {
  const own = containers.filter((c) => c.project_id === projectId);
  return { active: own.filter(isContainerActive), stopped: own.filter((c) => !isContainerActive(c)) };
}

const leftBranches = (container: Container) => container.stop_left?.unpushed ?? [];
const hasUnpushed = (container: Container): boolean => container.unsaved !== null || leftBranches(container).length > 0;

/** push していない変更。無ければ何も出さない */
function Unpushed({ container }: { container: Container }) {
  const { t } = useI18n();
  if (!hasUnpushed(container)) return null;
  return (
    <span className="nd-note" data-part="unpushed">
      {container.unsaved === null ? null : <UnsavedCounts unsaved={container.unsaved} />}
      {leftBranches(container).map(({ repository, branch, reason }) => (
        <span key={`${repository}/${branch}`}> {t("local.control.left.branch", { repository, branch, reason: t(`local.control.left.reason.${reason}`) })}</span>
      ))}
    </span>
  );
}

type ListProps = { part: string; lead: MessageKey; sessions: readonly Container[]; linked?: boolean; children?: (container: Container) => ReactNode };

/** 理由と、セッションの名前の一覧。無ければ何も出さない。linked は、名前からセッションを開けるようにする */
export function HomeSessionList({ part, lead, sessions, linked = false, children }: ListProps) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const nameOf = useSessionName(feed);
  if (sessions.length === 0) return null;
  return (
    <div data-part={part}>
      <p>{t(lead)}</p>
      <ul className="nd-queue">
        {sessions.map((container) => (
          <li key={containerKey(container)} className="nd-queue-row" data-session={container.session_id}>
            {linked ? <Link className="nd-link-block" to={containerPath(feed, container)}>{nameOf(container)}</Link> : <span>{nameOf(container)}</span>}
            <Unpushed container={container} />
            {children?.(container)}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 動いているセッションがあって断るときの、理由・セッションの名前・止める入口。push していない変更の残る、止めてあるセッションも先に知らせる */
export function BlockingSessions({ client, io, projectId }: { client: RouteClient<"R14">; io: ScreenIo; projectId: string }) {
  const { t } = useI18n();
  const feed = useContext(SessionFeedContext);
  const action = useSettingsAction(client, io, { returnTo: useLocation().pathname, failed: "local.answer.actionFailed", reload: feed.reload });
  const { active, stopped } = homeSessions(feed.containers, projectId);
  if (active.length === 0) return null;
  const stop = ({ machine_id, session_id }: Container) => action.run("session_containers.stop", {}, { ids: { machine_id, session_id } }, "local.control.stopSent");
  return (
    <section role="alert" data-part="blocking-sessions">
      <HomeSessionList part="active-sessions" lead="screens.work.sessions.active" sessions={active} linked>
        {(container) => {
          if (container.state === "stopping" || container.state === "deleting") return <span className="nd-note">{t(`local.control.progress.${container.state}`)}</span>;
          const block = controlBlock("stop", { online: io.online(), machine: feed.machines.find((m) => m.machine_id === container.machine_id) ?? null, teamId: null });
          return (
            <>
              <Button disabled={action.busy || block !== null} onClick={() => stop(container)}>
                {t("local.control.stop")}
              </Button>
              {block === null ? null : <span className="nd-note">{t(block)}</span>}
            </>
          );
        }}
      </HomeSessionList>
      <HomeSessionList part="unpushed-sessions" lead="screens.work.sessions.unpushed" sessions={stopped.filter(hasUnpushed)} linked />
      <ActionNotes action={action} online={io.online()} />
      <AskDialog action={action} />
    </section>
  );
}

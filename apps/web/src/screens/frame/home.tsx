import { useContext, useEffect, useState } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { type ScreenDevice, STATE_TARGET } from "../../app/device-view.ts";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { sessionKey } from "../local/group-sessions.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { SetupContext } from "../setup/setup-feed.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, BlindDialog } from "../shared/settings-parts.tsx";
import { CreateTeam } from "../team-create.tsx";

// R2 最初の画面。セットアップの途中ならセットアップ（R18）へ、そうでなければ最後に開いたセッションの会話（R17）へ移し、
// 無ければ次にすることを案内する（web-routes.md の「画面マップ」）

type Opened = { machine_id: string; container_id: string; session_id: string };

const openedOf = (value: unknown): Opened | null => {
  const found = value as Partial<Opened> | null;
  // 前の版の画面は、別の形の値（オーガナイザーの ID）を置いていた
  return typeof found?.machine_id === "string" && typeof found.container_id === "string" && typeof found.session_id === "string" ? (found as Opened) : null;
};

// 端末に残した、最後に開いたセッション。読み終わるまでは undefined
function useLastOpened(device: ScreenDevice | null, opening: boolean): Opened | null | undefined {
  const [read, setRead] = useState<{ device: ScreenDevice; opened: Opened | null } | null>(null);
  useEffect(() => {
    if (device === null) return;
    let alive = true;
    const done = (opened: Opened | null) => {
      if (alive) setRead({ device, opened });
    };
    void device.readSnapshot("last-conversation", STATE_TARGET).then(
      (found) => done(found.kind === "value" ? openedOf(found.value) : null),
      () => done(null),
    );
    return () => {
      alive = false;
    };
  }, [device]);
  if (device === null) return opening ? undefined : null;
  return read?.device === device ? read.opened : undefined;
}

// チームの作成（teams.create）は R2 の操作の表に無いので、R9 のクライアントで送る
export type HomeProps = { teamClient: RouteClient<"R9">; io: ScreenIo; frame: FrameState; online: boolean };

export function HomeScreen({ teamClient, io, frame, online }: HomeProps) {
  const { t } = useI18n();
  const { state, search } = useLocation();
  const feed = useContext(SessionFeedContext);
  const setup = useContext(SetupContext);
  const last = useLastOpened(io.device, frame.deviceOpening === true);
  const action = useSettingsAction(teamClient, io, { returnTo: "/", failed: "screens.team.states.failed", reload: () => {} });
  // 「一覧」から来たときは、会話へ移さない
  const asked = (state as { showList?: unknown } | null)?.showList === true;

  if (setup.active && !asked) return <Navigate to={`${routePath("R18")}${search}`} replace />;
  let body;
  if (feed.kind === "error") body = <ErrorNotice code="unavailable" onRetry={feed.reload} />;
  else if (feed.kind === "uncached") body = <EmptyState kind="offlineNotCached" nextTo={routePath("R14")} />;
  else if (feed.kind === "loading" || last === undefined) body = <Loading />;
  else {
    const opened = last === null ? undefined : feed.rows.find((row) => row.key === sessionKey(last));
    if (opened !== undefined && !asked) return <Navigate to={`${sessionPath(opened.row)}${search}`} replace />;
    body = <Guide sessions={feed.rows.length} machines={feed.machines.length} />;
  }
  return (
    <>
      <TopBar title={t("routes.home.title")} />
      <ActionNotes action={action} online={online} />
      {body}
      {/* 席のあるチームが 1 つも無いと分かったら、先にチームを作る */}
      {frame.teams?.length === 0 ? <CreateTeam frame={frame} action={action} online={online} defaultName={t("screens.team.defaults.name")} openAtFirst /> : null}
      <BlindDialog action={action} />
    </>
  );
}

function Guide({ sessions, machines }: { sessions: number; machines: number }) {
  const { t } = useI18n();
  const next = machines === 0 ? "register" : sessions === 0 ? "start" : "choose";
  return (
    <section className="nd-empty" data-state={sessions === 0 ? "empty" : "rows"} data-guide={next}>
      <p>{t(`screens.home.${next}`)}</p>
      {machines === 0 ? (
        <Link className="nd-link-block" to={routePath("R19")}>
          {t("screens.home.openMachines")}
        </Link>
      ) : (
        <>
          <p className="nd-note">{t("local.machines.hiddenNote")}</p>
          <p className="nd-note">{t("local.machines.containerNote")}</p>
        </>
      )}
    </section>
  );
}

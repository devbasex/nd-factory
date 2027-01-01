import { useContext } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { EmptyState } from "../../ui/empty-state.tsx";
import { ErrorNotice } from "../../ui/error-notice.tsx";
import { Loading } from "../../ui/loading.tsx";
import { TopBar } from "../../ui/top-bar.tsx";
import { conversationWith } from "../local/session-chain.ts";
import { currentPlaceIn } from "../local/session-move-chain.ts";
import { SessionFeedContext } from "../local/session-feed.ts";
import { SetupContext } from "../setup/setup-feed.ts";
import { readyMachines } from "../setup/setup-steps.ts";
import { HomeStarts } from "../setup/start-choice.tsx";
import { sessionPath } from "../local/session-nav.tsx";
import { useLastOpened } from "../shared/last-opened.ts";
import { useSettingsAction } from "../shared/settings-action.ts";
import { ActionNotes, AskDialog } from "../shared/settings-parts.tsx";
import { CreateTeam } from "../team-create.tsx";

// R2 最初のページ。セットアップの途中ならセットアップ（R18）へ、そうでなければ最後に開いたセッションの会話（R17）へ移し、
// 無ければ次にすることを案内する（web-routes.md の「ルートマップ」）

// チームの作成（teams.create）は R2 の操作の表に無いので、R9 のクライアントで送る
export type HomeProps = { teamClient: RouteClient<"R9">; io: ScreenIo; frame: FrameState; online: boolean };

export function HomeScreen({ teamClient, io, frame, online }: HomeProps) {
  const { t } = useI18n();
  const { state, search } = useLocation();
  const feed = useContext(SessionFeedContext);
  const setup = useContext(SetupContext);
  const startOn = useContext(FeatureFlagsContext).get("first_guide") === true;
  const last = useLastOpened(io.device, frame.deviceOpening === true);
  const action = useSettingsAction(teamClient, io, { returnTo: "/", failed: "screens.team.states.failed" });
  // 下端の帯の「セッション」などから来たときは、会話へ移さない
  const asked = (state as { showList?: unknown } | null)?.showList === true;

  if (setup.active && !asked) return <Navigate to={`${routePath("R18")}${search}`} replace />;
  let body;
  if (feed.kind === "error") body = <ErrorNotice code="unavailable" onRetry={feed.reload} />;
  else if (feed.kind === "uncached") body = <EmptyState kind="offlineNotCached" nextTo={routePath("R14")} />;
  else if (feed.kind === "loading" || last === undefined) body = <Loading />;
  else {
    const opened = last === null ? undefined : conversationWith(feed.rows, currentPlaceIn(feed, last));
    if (opened !== undefined && !asked) return <Navigate to={`${sessionPath(opened.row)}${search}`} replace />;
    // 準備中のセッションがある人にも、始まりは聞かない
    const isStarting = startOn && feed.rows.length === 0 && feed.containers.length === 0 && readyMachines(feed.machines).length > 0;
    body = isStarting ? <HomeStarts feed={feed} teams={frame.teams} online={online} chooseStart={setup.chooseStart} /> : <Guide sessions={feed.rows.length} machines={feed.machines.length} />;
  }
  return (
    <>
      <TopBar title={t("routes.home.title")} />
      <ActionNotes action={action} online={online} />
      {body}
      {/* 席のあるチームが 1 つも無いと分かったら、先にチームを作る */}
      {frame.teams?.length === 0 ? <CreateTeam action={action} online={online} defaultName={t("screens.team.defaults.name")} openAtFirst /> : null}
      <AskDialog action={action} />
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

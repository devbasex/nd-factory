import { lazy, Suspense, useContext, useMemo, useState } from "react";
import { Navigate, useLocation, useParams } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { attentionOf, type HeaderTeam, SettingsPlaceContext } from "../screens/settings/attention.ts";
import { movedProjectsPath, type RouteDef, type RouteId } from "../routes/route-table.ts";
import { AnsweredContext } from "../screens/waiting-list.tsx";
import { NewSessionWriterContext } from "../screens/local/new-session-dialog.tsx";
import { BandNewSession } from "../screens/frame/band-new-session.tsx";
import { OpenFilesKeeper } from "../screens/local/editor-files.tsx";
import { hasScenarioPanel } from "../screens/mission/mission-scenarios.tsx";
import { SessionFeedContext } from "../screens/local/session-feed.ts";
import { conversationKey, hasKeptDraft } from "../screens/local/kept-draft.ts";
import { currentPlaceIn } from "../screens/local/session-move-chain.ts";
import { openNdfVersion, teamChoices } from "../screens/local/session-list.ts";
import { isSameTalk } from "../screens/frame/session-tabs.ts";
import { type TalkRequest, TalkRequestContext } from "../screens/frame/talk-request.ts";
import { sessionNameOf, SessionNav, sessionPath } from "../screens/local/session-nav.tsx";
import { AccountMenu } from "../screens/frame/account-menu.tsx";
import { useMedia } from "../screens/documents/media.ts";
import { urlTextOf } from "../screens/documents/document-url.ts";
import { useDocumentChoice } from "../screens/frame/document-choice.ts";
import { ActivityBar, type BarStop } from "../screens/frame/activity-bar.tsx";
import { HelpLink } from "../screens/frame/help-link.tsx";
import { WaitingLink } from "../screens/frame/waiting-link.tsx";
import { waitingPath } from "../screens/frame/bell-items.ts";
import { SearchCommand } from "../screens/frame/search-command.tsx";
import { MessagesButton } from "../screens/frame/messages-button.tsx";
import { StatusLine } from "../screens/frame/status-line.tsx";
import { TeamSwitch } from "../screens/frame/team-switch.tsx";
import { MachineMessages } from "../screens/shared/machine-messages.tsx";
import { SigninScreen } from "../screens/signin.tsx";
import { CreateTeamEntry } from "../screens/team-create.tsx";
import { SetupEntry } from "../screens/setup/setup.tsx";
import { AppFrame } from "../ui/app-frame.tsx";
import { itemOfDetail, PANED_MEDIA, PANELS_MEDIA, type SessionIds, TAB_ROUTES } from "../ui/panels.ts";
import { drawsInTab, type Shown, usePanelRoutes } from "../screens/frame/panel-routes.ts";
import { PanelLocation } from "../screens/shared/location-at.tsx";
import { ToastStack } from "../ui/toast-stack.tsx";
import { Loading } from "../ui/loading.tsx";
import { FeatureFlagsContext } from "./feature-flags.ts";
import { type FrameState, routeClientOf, type RouteParams } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import { DeviceOpeningContext } from "./device-context.ts";
import { DocumentTabScreen, SideDocumentsScreen } from "./document-screens.tsx";
import { FrameBanners } from "./frame-banner.tsx";
import { FrameChoiceContext, ProjectsEntryContext, seatedTeam } from "./frame-choice.ts";
import { FrameSourceContext, frameStateOf } from "./frame-data.ts";
import { NoConversation, SettingsOffline } from "./frame-notes.tsx";
import { GuardedScreen } from "./guarded-screen.tsx";
import { HelpCloseContext } from "./help-screen.ts";
import { PhonePage, phonePageOf } from "./phone-pages.tsx";
import { type ScreenProps, selfIdOf } from "./route-screen.tsx";
import { useScreenIo } from "./screen-io.ts";
import { SCREENS } from "./screens.ts";
import { sessionPanels } from "./session-panels.ts";
import { SignoutAction, SignoutContext } from "./signout-screens.tsx";
import { useOnline } from "./use-online.ts";
import { WatchedContext } from "./watched-machines.ts";

// ルートのページと枠を組み立てる。枠の外の URL と前の URL を先に分け、残りを枠の中に描く

const SideDocuments = lazy(async () => ({ default: (await import("../screens/documents/side-documents.tsx")).SideDocuments }));

// 開いている会話の場所。会話のルート（R17）のほかでは null
function openConversationOf(route: RouteId, params: RouteParams): { machine_id: string; container_id: string; session_id: string } | null {
  const { machineId, containerId, sessionId } = params;
  return route === "R17" && machineId !== undefined && containerId !== undefined && sessionId !== undefined ? { machine_id: machineId, container_id: containerId, session_id: sessionId } : null;
}

/** 枠の外に 1 枚で描くルート。枠の一覧・許可されたドメイン・フィーチャートグルを読まない。サインインのページと、接続専用のページ（機能が使えるかは、そのページの API の答えで決まる） */
export const FRAMELESS: ReadonlySet<string | undefined> = new Set<RouteId>(["R1", "R29"]);

// チームの切り替えの「チームを作る」。teams.create は枠の操作の表に無いので、R9 のクライアントで送る（R2 と同じ）
function FrameCreateTeam({ deps, state, online, io }: Pick<ScreenProps, "deps" | "state" | "online" | "io">) {
  const [client] = useState(() => routeClientOf("R9", deps.sender(state.api)));
  return <CreateTeamEntry client={client} io={io} online={online} />;
}

export function Screen({ route, deps, state }: { route: RouteDef; deps: AppDeps; state: ReadyState }) {
  const i18n = useI18n();
  const online = useOnline(deps.connectivity);
  const params = useParams();
  const here = useLocation();
  const { pathname, search, hash, state: visit } = here;
  const source = useContext(FrameSourceContext);
  const projectsEntry = useContext(ProjectsEntryContext);
  const feed = useContext(SessionFeedContext);
  const choice = useContext(FrameChoiceContext);
  const paned = useMedia(PANED_MEDIA);
  const flags = useContext(FeatureFlagsContext);
  const signout = useContext(SignoutContext);
  const watched = useContext(WatchedContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const io = useScreenIo(deps, state);
  // 「新しいセッション」の書き込みは、枠の一覧と同じ R2 の操作で送る
  const [frameWriterClient] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const writer = useMemo(() => ({ client: frameWriterClient, io }), [frameWriterClient, io]);
  // 保留の件の確かめ直しが、記録の操作のルートのクライアントを作る送信の口
  const [bannerSend] = useState(() => deps.sender(state.api));
  // ストレージの通知の帯と PC のシステムメッセージは、所有PC と同じ操作を送り、通知先の有無をアカウントの設定と同じ操作で読む
  const [storageClient] = useState(() => routeClientOf("R19", deps.sender(state.api)));
  const [targetsClient] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  // 開いているファイルの接続は、どのページにいても保つ
  const [filesClient] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const { projectNames, projectTeams } = frameStateOf(source, route.id, params);
  const heldPlaces = { projectNames, projectTeams };
  const answered = useState<ReadonlyMap<string, string>>(new Map());
  const talkRequest = useState<TalkRequest | null>(null);
  const [picked, setPicked] = useState<HeaderTeam["picked"]>(null);
  const documentChoice = useDocumentChoice();
  // パネルの配置で描く幅では、設定を設定のパネルに開き、会話を描き続ける（docs/nd-factory/panel-layout.md の「設定のパネル」）
  const paneled = useMedia(PANELS_MEDIA);
  const panels = usePanelRoutes(route, params, paneled);
  if (route.id === "R1") return <SigninScreen idps={state.idps} offline={!online} onSignin={(idp) => void state.relogin(idp)} />;
  // ?open=notices は、前にヘッダーのベルの短い一覧を開いていた URL。今は「承認待ち・問い合わせ」を開く（web-navigation.md の「承認待ち・問い合わせ」）
  if (new URLSearchParams(search).get("open") === "notices") return <Navigate to={waitingPath()} replace />;
  // 「チーム」の中にあったプロジェクトの前の URL。R9 と同じ path なので、ルートを開いた後に移す
  const moved = movedProjectsPath(pathname, search);
  if (moved !== null) return <Navigate to={`${moved}${hash}`} replace state={visit} />;
  // パネルに描く中身。kept なら、今の URL でなく、そのパネルで開いた URL のまま描く
  const screenOf = (shown: Shown, kept: boolean) => {
    const Body = SCREENS[shown.route.id as Exclude<RouteId, "R1">];
    const shownFrame: FrameState = { ...frameStateOf(source, shown.route.id, shown.params), deviceOpening };
    return (
      <PanelLocation location={kept ? shown.location : null}>
        <GuardedScreen key={shown.route.id} route={shown.route} io={io} reload={deps.reload}>
          {(used) => (
            <Suspense fallback={<Loading />}>
              <Body route={shown.route} deps={deps} state={state} frame={shownFrame} online={online} io={used} params={shown.params} />
            </Suspense>
          )}
        </GuardedScreen>
      </PanelLocation>
    );
  };
  if (FRAMELESS.has(route.id)) return screenOf({ route, params, location: here }, false);
  // 会話のペインで見ている会話。設定のパネルにフォーカスがある間は、前に見ていた会話のまま
  const talk = panels.chat === null ? null : openConversationOf(panels.chat.route.id, panels.chat.params);
  const currentOf = (ids: SessionIds) => currentPlaceIn(feed, ids);
  // 元の PC の会話の URL は、別の PC で再開した先の会話へ移す
  const given = openConversationOf(route.id, params);
  const current = given === null ? null : currentOf(given);
  // 会話のペインで見ている文書のルートの URL。会話と同じく、設定のパネルにフォーカスがある間は、前に見ていた文書のまま
  const documentTo = panels.chat?.route.id === "R22" ? urlTextOf(panels.chat.location) : null;
  // ページのタブに描く中身。パネルの配置では会話をチャットのタブが、文書を文書のパネルが、承認待ち・問い合わせを承認待ちの詳細のパネルが描くので、ページには描かない。
  // 承認待ちと文書の一覧の URL では、サイドバーの一覧から選ぶ案内を描く
  const pageShown = paneled && panels.chat !== null && drawsInTab(panels.chat) ? null : panels.chat;
  // つながっていないと開けない設定（チーム）は、設定のパネルの中だけに開けないことを出し、会話はそのまま使える（panel-layout.md の「権限とオフライン」）
  const { settings, help } = panels.routed;
  const settingsBody = settings === null ? null : !online && !settings.route.offline ? <SettingsOffline /> : screenOf(settings, panels.focus !== "settings");
  const helpBody = help === null ? null : <HelpCloseContext value={paneled ? null : panels.leaveHelp}>{screenOf(help, panels.focus !== "help")}</HelpCloseContext>;
  // システムメッセージの履歴は、狭い幅ではアカウントのメニューから 1 つのページで開く。横に並べる幅ではパネルに開く
  const hasMessages = !paned && flags.get("message_history") === true;
  const phonePage = phonePageOf({ paned, hasMessages, route: route.id, here });
  const teamId = seatedTeam(feed, choice.teamId);
  const owned = (source.teams ?? []).filter((team) => team.my_role === "owner");
  // 設定の要対応は、枠が読んだチームとマシンから数える。チームの区分は、ヘッダーで選んだチームか席のある最初のチームを開く
  const attention = attentionOf({ teams: source.teams, machines: feed.kind === "ready" ? feed.machines : null });
  const settingsTeam = teamId ?? source.teams?.[0]?.team_id ?? null;
  // ヘッダーで人が選んだときだけ、設定の「チーム」をそのチームへ移す（選びの値の変化は、読み込みでも起きる）
  const pickTeam = (next: string | null) => {
    choice.setTeam(next);
    setPicked((before) => ({ teamId: next, count: (before?.count ?? 0) + 1 }));
  };
  const header: HeaderTeam = { selected: teamId, picked, select: choice.setTeam };
  const account = (stop?: BarStop) => (
    <AccountMenu
      name={(state.self.kind === "ok" && state.self.user.display_name) || null}
      teams={feed.teams}
      team={settingsTeam}
      projects={projectsEntry}
      attention={attention}
      signout={signout === null ? null : <SignoutAction entry={signout} online={online} />}
      focusSettings={paneled && settings !== null ? () => panels.onFocus("settings") : null}
      hasMessages={hasMessages}
      stop={stop}
    />
  );
  return (
    <SettingsPlaceContext value={{ attention, teamId: settingsTeam, projects: projectsEntry, header }}>
    <NewSessionWriterContext value={writer}>
    <AnsweredContext value={answered}>
    <TalkRequestContext value={paneled ? talkRequest : null}>
    <AppFrame
      view={route.id === "R2" && phonePage === null ? "list" : "main"}
      sidePane={choice.side}
      activity={paned ? <ActivityBar side={choice.side} account={account} feed={feed} teamId={teamId} owned={owned} /> : null}
      teams={
        <TeamSwitch
          teams={feed.teams === null ? null : teamChoices(feed.teams, feed.rows)}
          selected={teamId}
          onSelect={pickTeam}
          owned={owned}
          createTeam={<FrameCreateTeam deps={deps} state={state} online={online} io={io} />}
        />
      }
      search={
        <SearchCommand
          feed={feed}
          teamId={teamId}
          owned={owned}
          onTeamList={choice.setTeam}
          side={paned ? choice.side : null}
        />
      }
      help={<HelpLink focusHelp={help !== null && (paneled || panels.focus === "help") ? () => panels.onFocus("help") : null} />}
      waiting={<WaitingLink items={feed.bell} side={paned ? choice.side : null} />}
      // 同じメニューの入口は 1 か所だけに出す。アクティビティバーを出さない幅では、ヘッダーに置く
      account={paned ? null : account()}
      side={
        <SessionNav
          feed={feed}
          teamId={teamId}
          onAllTeams={() => choice.setTeam(null)}
          mode={choice.mode}
          onMode={choice.setMode}
          owned={owned}
          setup={<SetupEntry />}
        />
      }
      bar={
        <>
          <StatusLine online={online} facts={online ? feed.facts : null} ndf={openNdfVersion(feed.rows, talk)} />
          <MessagesButton />
        </>
      }
      toasts={<ToastStack />}
      newSession={<BandNewSession feed={feed} teamId={teamId} owned={owned} />}
      sessions={{
        ...sessionPanels({ deps, state, io, online, side: choice.side, visitOf: (ids) => (panels.chatKept && talk !== null && isSameTalk(talk, ids, currentOf) ? panels.chat!.location : null) }),
        // ページのタブに描くルートか。会話・文書・承認待ち・問い合わせは自分のパネルに描く。設定のパネルにフォーカスがある間は、前に見ていた中身で決める
        page: panels.chat !== null && !TAB_ROUTES.has(panels.chat.route.id),
        detailTitleOf: (id) => feed.bell?.find(({ key }) => key === itemOfDetail(id))?.title ?? null,
        nameOf: (ids) => sessionNameOf([...feed.rows, ...feed.movedAway], currentOf(ids), i18n),
        currentOf,
        // 一覧とトグルを読み終えるまでは分からない
        hasScenarios: (ids) => (feed.kind === "loading" || flags.size === 0 ? null : hasScenarioPanel(feed.containers.find((c) => c.machine_id === ids.machine_id && c.session_id === ids.container_id), flags)),
        linksKnown: feed.kind !== "loading",
        hasDraft: (ids) => hasKeptDraft(window.sessionStorage, selfIdOf(state), conversationKey(ids)),
        pageTitle: i18n.t(pageShown?.route.titleKey ?? "routes.home.title"),
      }}
      documents={{
        current: documentTo,
        render: (projectId) => <DocumentTabScreen deps={deps} state={state} io={io} projectId={projectId} />,
        choice: documentChoice,
        list: ({ talk: seen, ...list }) => (
          <SideDocumentsScreen deps={deps} state={state} io={io} talk={seen}>
            {(read) => <SideDocuments {...read} {...list} choice={documentChoice} />}
          </SideDocumentsScreen>
        ),
      }}
      banner={<FrameBanners online={online} io={io} send={bannerSend} places={heldPlaces} feed={feed} storage={storageClient} targets={targetsClient} />}
      routed={{ bodies: { settings: settingsBody, help: helpBody }, focus: panels.focus, onFocus: panels.onFocus, onClose: panels.onClose }}
    >
      {phonePage !== null ? <PhonePage at={phonePage} deps={deps} state={state} io={io} choice={documentChoice} /> : pageShown === null ? <NoConversation /> : screenOf(pageShown, panels.chatKept)}
    </AppFrame>
    <OpenFilesKeeper client={filesClient} />
    <MachineMessages machines={feed.machines} current={feed.facts !== null} watched={watched} client={storageClient} io={io} reload={feed.reload} />
    {current === null || current.machine_id === given?.machine_id ? null : <Navigate to={`${sessionPath(current)}${search}`} replace state={visit} />}
    </TalkRequestContext>
    </AnsweredContext>
    </NewSessionWriterContext>
    </SettingsPlaceContext>
  );
}

import { lazy, type ReactElement, Suspense, useContext, useMemo, useState } from "react";
import { type Location, Navigate, useLocation, useParams } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { attentionOf, type HeaderTeam, SettingsPlaceContext } from "../screens/settings/attention.ts";
import { movedProjectsPath, type RouteDef, type RouteId } from "../routes/route-table.ts";
import { createDetailMarks, DetailMarksContext } from "../screens/shared/detail-marks.ts";
import { AnsweredContext } from "../screens/waiting-list.tsx";
import { NewSessionWriterContext } from "../screens/local/new-session-dialog.tsx";
import { BandNewSession } from "../screens/frame/band-new-session.tsx";
import { OpenFilesKeeper } from "../screens/local/editor-files.tsx";
import { hasScenarioPanel } from "../screens/mission/mission-scenarios.tsx";
import { SessionFeedContext } from "../screens/local/session-feed.ts";
import { conversationKey, hasKeptDraft } from "../screens/local/kept-draft.ts";
import { currentPlaceIn } from "../screens/local/session-move-chain.ts";
import { teamChoices } from "../screens/local/session-list.ts";
import { isSameTalk } from "../screens/frame/session-tabs.ts";
import { type TalkRequest, TalkRequestContext } from "../screens/frame/talk-request.ts";
import { sessionNameOf, SessionNav, sessionPath } from "../screens/local/session-nav.tsx";
import { AccountMenu } from "../screens/frame/account-menu.tsx";
import { useMedia } from "../screens/documents/media.ts";
import { urlTextOf } from "../screens/documents/document-url.ts";
import { type DocumentChoice, useDocumentChoice } from "../screens/frame/document-choice.ts";
import { ActivityBar, type BarStop } from "../screens/frame/activity-bar.tsx";
import { HelpLink } from "../screens/frame/help-link.tsx";
import { WaitingLink } from "../screens/frame/waiting-link.tsx";
import { waitingPath } from "../screens/frame/bell-items.ts";
import { SearchCommand } from "../screens/frame/search-command.tsx";
import { MessagesButton } from "../screens/frame/messages-button.tsx";
import { SettledDetails } from "../screens/frame/settled-details.tsx";
import { StatusLine } from "../screens/frame/status-line.tsx";
import { TeamSwitch } from "../screens/frame/team-switch.tsx";
import { MachineMessages } from "../screens/shared/machine-messages.tsx";
import { SigninScreen } from "../screens/signin.tsx";
import { CreateTeamEntry } from "../screens/team-create.tsx";
import { SetupEntry } from "../screens/setup/setup.tsx";
import { AppFrame } from "../ui/app-frame.tsx";
import type { FrameSessions } from "../ui/frame/frame-chat.tsx";
import type { FrameDocuments } from "../ui/frame/frame-documents.tsx";
import type { RoutedPanels } from "../ui/frame/frame-routed.tsx";
import { entryKindsOn, type EntryKind, itemOfDetail, PANED_MEDIA, PANELS_MEDIA, type SessionIds, TAB_ROUTES } from "../ui/panels.ts";
import { drawsInTab, type PanelRoutes, type Shown, usePanelRoutes } from "../screens/frame/panel-routes.ts";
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

/** 枠の外に 1 枚で描くルート。枠の一覧・許可されたドメイン・フィーチャートグルを読まない。サインインのページ・接続専用のページ（機能が使えるかは、そのページの API の答えで決まる）・Google につなぐページ（すぐに Google へ移るので、要る値だけを自分で読む） */
export const FRAMELESS: ReadonlySet<string | undefined> = new Set<RouteId>(["R1", "R29", "R31"]);

// チームの切り替えの「チームを作る」。teams.create は枠の操作の表に無いので、R9 のクライアントで送る（R2 と同じ）
function FrameCreateTeam({ deps, state, online, io }: Pick<ScreenProps, "deps" | "state" | "online" | "io">) {
  const [client] = useState(() => routeClientOf("R9", deps.sender(state.api)));
  return <CreateTeamEntry client={client} io={io} online={online} />;
}

// ページと枠の組み立てが、描く部品へ渡し続ける値
type PageProps = Pick<ScreenProps, "deps" | "state" | "online" | "io">;

/** パネルに描く中身。kept なら、今の URL でなく、そのパネルで開いた URL のまま描く */
function ShownScreen({ shown, kept, deps, state, online, io }: PageProps & { shown: Shown; kept: boolean }) {
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const { route, params, location } = shown;
  const Body = SCREENS[route.id as Exclude<RouteId, "R1">];
  const frame: FrameState = { ...frameStateOf(source, route.id, params), deviceOpening };
  return (
    <PanelLocation location={kept ? location : null}>
      <GuardedScreen key={route.id} route={route} io={io} reload={deps.reload}>
        {(used) => (
          <Suspense fallback={<Loading />}>
            <Body route={route} deps={deps} state={state} frame={frame} online={online} io={used} params={params} />
          </Suspense>
        )}
      </GuardedScreen>
    </PanelLocation>
  );
}

/** 今は別の URL で開くページなら、そこへ移る部品。移らなければ null */
function leavingOf({ pathname, search, hash, state: visit }: Location): ReactElement | null {
  // ?open=notices は、前にヘッダーのベルの短い一覧を開いていた URL。今は「承認待ち・問い合わせ」を開く（web-navigation.md の「承認待ち・問い合わせ」）
  if (new URLSearchParams(search).get("open") === "notices") return <Navigate to={waitingPath()} replace />;
  // 「チーム」の中にあったプロジェクトの前の URL。R9 と同じ path なので、ルートを開いた後に移す
  const moved = movedProjectsPath(pathname, search);
  return moved === null ? null : <Navigate to={`${moved}${hash}`} replace state={visit} />;
}

/** ページのタブ。描く中身が無ければ、会話を選んでいない案内を出す */
const PageTab = ({ page, shown, kept }: { page: PageProps; shown: Shown | null; kept: boolean }) => (shown === null ? <NoConversation /> : <ShownScreen {...page} shown={shown} kept={kept} />);

/** 元の PC の会話の URL は、別の PC で再開した先の会話へ移す */
function MovedTalk({ route, params, here }: { route: RouteId; params: RouteParams; here: Location }) {
  const feed = useContext(SessionFeedContext);
  const given = openConversationOf(route, params);
  if (given === null) return null;
  const current = currentPlaceIn(feed, given);
  return current.machine_id === given.machine_id ? null : <Navigate to={`${sessionPath(current)}${here.search}`} replace state={here.state} />;
}

// 枠の部品が送るクライアント。ページを移っても作り直さない
function useFrameClients({ deps, state, io }: Pick<PageProps, "deps" | "state" | "io">) {
  // 「新しいセッション」の書き込みは、枠の一覧と同じ R2 の操作で送る
  const [frameWriterClient] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const writer = useMemo(() => ({ client: frameWriterClient, io }), [frameWriterClient, io]);
  // 保留の件の確かめ直しが、記録の操作のルートのクライアントを作る送信の口
  const [bannerSend] = useState(() => deps.sender(state.api));
  // ストレージの通知の帯と PC のシステムメッセージは、所有PC と同じ操作を送り、通知先の有無をアカウントの設定と同じ操作で読む
  const [storage] = useState(() => routeClientOf("R19", deps.sender(state.api)));
  const [targets] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  // 開いているファイルの接続は、どのページにいても保つ
  const [files] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  return { writer, bannerSend, storage, targets, files };
}

// 枠を描かない URL を通っても失わない、枠の選び
function useFrameMemory() {
  const answered = useState<ReadonlyMap<string, string>>(new Map());
  const [detailMarks] = useState(createDetailMarks);
  const talkRequest = useState<TalkRequest | null>(null);
  const picked = useState<HeaderTeam["picked"]>(null);
  const documentChoice = useDocumentChoice();
  return { answered, detailMarks, talkRequest, picked, documentChoice };
}

export function Screen({ route, deps, state }: { route: RouteDef; deps: AppDeps; state: ReadyState }) {
  const online = useOnline(deps.connectivity);
  const params = useParams();
  const here = useLocation();
  const io = useScreenIo(deps, state);
  const page: PageProps = { deps, state, online, io };
  const clients = useFrameClients(page);
  const memory = useFrameMemory();
  // パネルの配置で描く幅では、設定を設定のパネルに開き、会話を描き続ける（docs/nd-factory/panel-layout.md の「設定のパネル」）
  const paneled = useMedia(PANELS_MEDIA);
  const panels = usePanelRoutes(route, params, paneled);
  if (route.id === "R1") return <SigninScreen idps={state.idps} offline={!online} onSignin={(idp) => void state.relogin(idp)} />;
  const leaving = leavingOf(here);
  if (leaving !== null) return leaving;
  const shown: Shown = { route, params, location: here };
  if (FRAMELESS.has(route.id)) return <ShownScreen {...page} shown={shown} kept={false} />;
  return <FramedScreen page={page} shown={shown} clients={clients} memory={memory} paneled={paneled} panels={panels} />;
}

/** 設定とヘルプのパネルに描く中身。閉じていれば null */
function routedBodiesOf(page: PageProps, { routed: { settings, help }, focus, leaveHelp }: PanelRoutes, paneled: boolean): RoutedPanels["bodies"] {
  // つながっていないと開けない設定（チーム）は、設定のパネルの中だけに開けないことを出し、会話はそのまま使える（panel-layout.md の「権限とオフライン」）
  const settingsBody = (shown: Shown) => (!page.online && !shown.route.offline ? <SettingsOffline /> : <ShownScreen {...page} shown={shown} kept={focus !== "settings"} />);
  return {
    settings: settings === null ? null : settingsBody(settings),
    help: help === null ? null : (
      <HelpCloseContext value={paneled ? null : leaveHelp}>
        <ShownScreen {...page} shown={help} kept={focus !== "help"} />
      </HelpCloseContext>
    ),
  };
}

/** ヘッダーで選んだチームと、設定の区分のページへ渡す値。pickTeam は、ヘッダーで人が選んだとき */
function useFrameTeam([picked, setPicked]: ReturnType<typeof useFrameMemory>["picked"]) {
  const { teams } = useContext(FrameSourceContext);
  const projects = useContext(ProjectsEntryContext);
  const feed = useContext(SessionFeedContext);
  const choice = useContext(FrameChoiceContext);
  const teamId = seatedTeam(feed, choice.teamId);
  const place = {
    // 設定の要対応は、枠が読んだチームとマシンから数える。チームの区分は、ヘッダーで選んだチームか席のある最初のチームを開く
    attention: attentionOf({ teams, machines: feed.kind === "ready" ? feed.machines : null }),
    teamId: teamId ?? teams?.[0]?.team_id ?? null,
    projects,
    machines: feed.machines,
    header: { selected: teamId, picked, select: choice.setTeam },
  };
  // ヘッダーで人が選んだときだけ、設定の「チーム」をそのチームへ移す（選びの値の変化は、読み込みでも起きる）
  const pickTeam = (next: string | null) => {
    choice.setTeam(next);
    setPicked((before) => ({ teamId: next, count: (before?.count ?? 0) + 1 }));
  };
  return { teamId, owned: (teams ?? []).filter((team) => team.my_role === "owner"), place, pickTeam };
}

type FrameAccountProps = Pick<PageProps, "state" | "online"> & { place: ReturnType<typeof useFrameTeam>["place"]; focusSettings: (() => void) | null; entries: readonly EntryKind[]; stop?: BarStop | undefined };

/** 枠のアカウントのメニュー。place は、設定の要対応と、開くチームとプロジェクト */
function FrameAccount({ state, online, place, ...menu }: FrameAccountProps) {
  const feed = useContext(SessionFeedContext);
  const signout = useContext(SignoutContext);
  return (
    <AccountMenu
      name={(state.self.kind === "ok" && state.self.user.display_name) || null}
      teams={feed.teams}
      team={place.teamId}
      projects={place.projects}
      attention={place.attention}
      signout={signout === null ? null : <SignoutAction entry={signout} online={online} />}
      {...menu}
    />
  );
}

/** 会話のペインで見ている会話。設定のパネルにフォーカスがある間は、前に見ていた会話のまま */
const talkOf = ({ chat }: PanelRoutes) => (chat === null ? null : openConversationOf(chat.route.id, chat.params));

/**
 * ページのタブに描く中身。パネルの配置では会話をチャットのタブが、文書を文書のパネルが、承認待ち・問い合わせを承認待ちの詳細のパネルが描くので、ページには描かない。
 * 承認待ちと文書の一覧の URL では、サイドバーの一覧から選ぶ案内を描く
 */
const pageShownOf = ({ chat }: PanelRoutes, paneled: boolean): Shown | null => (paneled && chat !== null && drawsInTab(chat) ? null : chat);

/** 会話のタブと横のパネルの中身。pageShown は、ページのタブに描く中身 */
function useSessionBodies(page: PageProps, panels: PanelRoutes, pageShown: Shown | null): FrameSessions {
  const i18n = useI18n();
  const feed = useContext(SessionFeedContext);
  const flags = useContext(FeatureFlagsContext);
  const { side } = useContext(FrameChoiceContext);
  const { chat, chatKept } = panels;
  const talk = talkOf(panels);
  const currentOf = (ids: SessionIds) => currentPlaceIn(feed, ids);
  return {
    ...sessionPanels({ ...page, side, visitOf: (ids) => (chatKept && chat !== null && talk !== null && isSameTalk(talk, ids, currentOf) ? chat.location : null) }),
    // ページのタブに描くルートか。会話・文書・承認待ち・問い合わせは自分のパネルに描く。設定のパネルにフォーカスがある間は、前に見ていた中身で決める
    page: chat !== null && !TAB_ROUTES.has(chat.route.id),
    detailTitleOf: (id) => feed.bell?.find(({ key }) => key === itemOfDetail(id))?.title ?? null,
    nameOf: (ids) => sessionNameOf([...feed.rows, ...feed.movedAway], currentOf(ids), i18n),
    currentOf,
    // 一覧とトグルを読み終えるまでは分からない
    hasScenarios: (ids) => (feed.kind === "loading" || flags.size === 0 ? null : hasScenarioPanel(feed.containers.find((c) => c.machine_id === ids.machine_id && c.session_id === ids.container_id), flags)),
    linksKnown: feed.kind !== "loading",
    hasDraft: (ids) => hasKeptDraft(window.sessionStorage, selfIdOf(page.state), conversationKey(ids)),
    pageTitle: i18n.t(pageShown?.route.titleKey ?? "routes.home.title"),
  };
}

/** 文書のパネルとサイドバーの文書の一覧の中身 */
function documentBodiesOf({ deps, state, io }: PageProps, { chat }: PanelRoutes, choice: DocumentChoice): FrameDocuments {
  return {
    // 会話のペインで見ている文書のルートの URL。会話と同じく、設定のパネルにフォーカスがある間は、前に見ていた文書のまま
    current: chat?.route.id === "R22" ? urlTextOf(chat.location) : null,
    render: (projectId) => <DocumentTabScreen deps={deps} state={state} io={io} projectId={projectId} />,
    choice,
    list: ({ talk: seen, ...list }) => (
      <SideDocumentsScreen deps={deps} state={state} io={io} talk={seen}>
        {(read) => <SideDocuments {...read} {...list} choice={choice} />}
      </SideDocumentsScreen>
    ),
  };
}

type FramedProps = {
  page: PageProps;
  shown: Shown;
  clients: ReturnType<typeof useFrameClients>;
  memory: ReturnType<typeof useFrameMemory>;
  paneled: boolean;
  panels: PanelRoutes;
};

/** 枠の中に描くルート。shown は、今の URL が指す中身 */
function FramedScreen({ page, shown, clients, memory, paneled, panels }: FramedProps) {
  const { deps, state, online, io } = page;
  const { route, params, location: here } = shown;
  const { answered, detailMarks, talkRequest, documentChoice } = memory;
  const source = useContext(FrameSourceContext);
  const feed = useContext(SessionFeedContext);
  const choice = useContext(FrameChoiceContext);
  const flags = useContext(FeatureFlagsContext);
  const watched = useContext(WatchedContext);
  const paned = useMedia(PANED_MEDIA);
  const pageShown = pageShownOf(panels, paneled);
  const sessions = useSessionBodies(page, panels, pageShown);
  // システムメッセージの履歴とステータスは、狭い幅ではアカウントのメニューから 1 つのページで開く。横に並べる幅ではパネルに開く
  const entries = paned ? [] : entryKindsOn(flags);
  const phonePage = phonePageOf({ paned, entries, route: route.id, here });
  const { teamId, owned, place, pickTeam } = useFrameTeam(memory.picked);
  const side = paned ? choice.side : null;
  const { settings, help } = panels.routed;
  const account = (stop?: BarStop) => (
    <FrameAccount state={state} online={online} place={place} focusSettings={paneled && settings !== null ? () => panels.onFocus("settings") : null} entries={entries} stop={stop} />
  );
  return (
    <SettingsPlaceContext value={place}>
    <NewSessionWriterContext value={clients.writer}>
    <AnsweredContext value={answered}>
    <DetailMarksContext value={detailMarks}>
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
      search={<SearchCommand feed={feed} teamId={teamId} owned={owned} onTeamList={choice.setTeam} side={side} />}
      help={<HelpLink focusHelp={help !== null && (paneled || panels.focus === "help") ? () => panels.onFocus("help") : null} />}
      waiting={<WaitingLink items={feed.bell} side={side} />}
      // 同じメニューの入口は 1 か所だけに出す。アクティビティバーを出さない幅では、ヘッダーに置く
      account={paned ? null : account()}
      side={<SessionNav feed={feed} teamId={teamId} onAllTeams={() => choice.setTeam(null)} mode={choice.mode} onMode={choice.setMode} owned={owned} setup={<SetupEntry />} />}
      bar={
        <>
          <StatusLine online={online} facts={online ? feed.facts : null} />
          <MessagesButton />
        </>
      }
      toasts={
        <>
          <ToastStack />
          <SettledDetails client={clients.files} io={io} />
        </>
      }
      newSession={<BandNewSession feed={feed} teamId={teamId} owned={owned} />}
      sessions={sessions}
      documents={documentBodiesOf(page, panels, documentChoice)}
      banner={<FrameBanners online={online} io={io} send={clients.bannerSend} places={frameStateOf(source, route.id, params)} feed={feed} storage={clients.storage} targets={clients.targets} />}
      routed={{ bodies: routedBodiesOf(page, panels, paneled), focus: panels.focus, onFocus: panels.onFocus, onClose: panels.onClose }}
    >
      {phonePage === null ? <PageTab page={page} shown={pageShown} kept={panels.chatKept} /> : <PhonePage at={phonePage} deps={deps} state={state} io={io} choice={documentChoice} />}
    </AppFrame>
    <OpenFilesKeeper client={clients.files} />
    <MachineMessages machines={feed.machines} current={feed.facts !== null} watched={watched} client={clients.storage} io={io} reload={feed.reload} />
    <MovedTalk route={route.id} params={params} here={here} />
    </TalkRequestContext>
    </DetailMarksContext>
    </AnsweredContext>
    </NewSessionWriterContext>
    </SettingsPlaceContext>
  );
}

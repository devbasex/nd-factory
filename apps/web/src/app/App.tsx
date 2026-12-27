import { createContext, type FunctionComponent, lazy, type ReactNode, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createBrowserRouter, Link, matchPath, Navigate, RouterProvider, useLocation, useNavigate, useParams } from "react-router";
import { createI18n, type I18n, I18nContext, useI18n } from "../i18n/context.ts";
import { ConversationLanguageContext } from "../i18n/conversation-language.ts";
import { type MessageKey, operationKey, reasonKey } from "../i18n/translate.ts";
import { MachineRegisterScreen } from "../screens/me-machine-setup.tsx";
import { MachinesScreen } from "../screens/me-machines.tsx";
import { NdfSettingsScreen } from "../screens/ndf-settings.tsx";
import { type SaasAdmin, SaasAdminContext } from "../screens/admin/saas-admin.ts";
import { attentionOf, type HeaderTeam, SettingsPlaceContext } from "../screens/settings/attention.ts";
import { createClock, type Clock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { type ApiSender, sameSession } from "../offline/api-transport.ts";
import { WITHDRAW } from "../offline/conversation.ts";
import type { Connectivity } from "../offline/connectivity.ts";
import { movedPath, movedProjectsPath, type RouteDef, type RouteId, ROUTES, routePath } from "../routes/route-table.ts";
import { createAppRouter } from "../routes/router.tsx";
import { ApprovalDetailScreen } from "../screens/approval-detail.tsx";
import { ApprovalsScreen } from "../screens/approvals.tsx";
import { AnsweredContext, WaitingSide } from "../screens/waiting-list.tsx";
import type { Locale } from "../i18n/locales.ts";
import { type DisplaySettings, type LinkLogin, MeScreen, type SelfSource, type UnlinkCurrent } from "../screens/me.tsx";
import { LocalSessionScreen } from "../screens/local/local-session.tsx";
import { AcceptanceDetailScreen } from "../screens/local/acceptance-detail.tsx";
import { RunDetailScreen } from "../screens/local/run-detail.tsx";
import { type NewSessionDraft, NewSessionDraftContext, NewSessionWriterContext } from "../screens/local/new-session-dialog.tsx";
import { BandNewSession } from "../screens/frame/band-new-session.tsx";
import { idsOfPath } from "../screens/frame/dock-places.ts";
import { OpenFilesKeeper } from "../screens/local/editor-files.tsx";
import { withPanel } from "../screens/local/side-panel.tsx";
import { useLastOpened } from "../screens/shared/last-opened.ts";
import type { SideFilesProps } from "../screens/local/side-files.tsx";
import { ContextExtensionMessages } from "../screens/local/context-extension.tsx";
import { hasScenarioPanel } from "../screens/mission/mission-scenarios.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext, useSessionFeed } from "../screens/local/session-feed.ts";
import { conversationKey, hasKeptDraft } from "../screens/local/kept-draft.ts";
import { currentPlaceIn } from "../screens/local/session-move-chain.ts";
import { openNdfVersion, teamChoices } from "../screens/local/session-list.ts";
import { isSameTalk } from "../screens/frame/session-tabs.ts";
import { type TalkRequest, TalkRequestContext } from "../screens/frame/talk-request.ts";
import { PastSessionsScreen } from "../screens/local/past-sessions.tsx";
import { SessionMarksContext, useSessionMarks } from "../screens/local/session-marks.ts";
import { SessionCleanupContext, SessionKeptNotice, useSessionCleanup } from "../screens/local/session-cleanup.tsx";
import { type ListMode, SessionNav, sessionNameOf, sessionPath } from "../screens/local/session-nav.tsx";
import { AccountMenu } from "../screens/frame/account-menu.tsx";
import { ThemeProvider } from "../screens/frame/theme-choice.tsx";
import { useMedia } from "../screens/documents/media.ts";
import { showTheme } from "../ui/color-theme.ts";
import { documentUrlOf, urlTextOf } from "../screens/documents/document-url.ts";
import type { ListPageProps, SideDocumentsProps } from "../screens/documents/side-documents.tsx";
import { useDocumentChoice } from "../screens/frame/document-choice.ts";
import { byNameOrder } from "../screens/local/group-sessions.ts";
import { HomeScreen } from "../screens/frame/home.tsx";
import { ActivityBar, type BarStop } from "../screens/frame/activity-bar.tsx";
import { HelpLink } from "../screens/frame/help-link.tsx";
import { WaitingLink } from "../screens/frame/waiting-link.tsx";
import { approvalIdOf, waitingPath } from "../screens/frame/bell-items.ts";
import { type SidePane, useSidePane } from "../screens/frame/side-pane.ts";
import { useProjectsEntry } from "../screens/frame/projects-entry.ts";
import { useSelectedTeam } from "../screens/frame/selected-team.ts";
import { SearchCommand } from "../screens/frame/search-command.tsx";
import { MessagesButton } from "../screens/frame/messages-button.tsx";
import { StatusLine } from "../screens/frame/status-line.tsx";
import { TeamSwitch } from "../screens/frame/team-switch.tsx";
import { MachineMessages, type WatchedMachines, WatchMachineContext, withWatched } from "../screens/shared/machine-messages.tsx";
import { ErrorBoundary } from "../screens/shared/error-boundary.tsx";
import { usePlace } from "../screens/shared/place.tsx";
import { classifyRead } from "../screens/shared/read.ts";
import { onStaleReads } from "../screens/shared/stale-reads.ts";
import { type HeldPlaces, HeldListDialog } from "../screens/held-list.tsx";
import { recheckHeld } from "../screens/shared/held-recheck.ts";
import { FirstSigninScreen, SigninScreen } from "../screens/signin.tsx";
import { CreateTeamEntry } from "../screens/team-create.tsx";
import { SetupEntry, SetupScreen } from "../screens/setup/setup.tsx";
import { SetupContext, useSetupState } from "../screens/setup/setup-feed.ts";
import { AllowedDomainsContext } from "../ui/external-link.ts";
import type { CATALOG } from "../ui/catalog.ts";
import { AppFrame } from "../ui/app-frame.tsx";
import { EmptyState } from "../ui/empty-state.tsx";
import { bandKindOf, type EditorPanelId, DOCUMENTS_PAGE_STATE, isBandDocuments, isBandSearch, isMessagesPage, PANED_MEDIA, PANEL_KINDS, PANELS_MEDIA, itemOfDetail, routedKindOf, type SessionIds, TAB_ROUTES } from "../ui/panels.ts";
import { drawsInTab, type Shown, usePanelRoutes } from "../screens/frame/panel-routes.ts";
import { PanelLocation } from "../screens/shared/location-at.tsx";
import { Button } from "../ui/button.tsx";
import { ConfirmDialog } from "../ui/confirm-dialog.tsx";
import { writingHere } from "../ui/draft.ts";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { SIDE_WIDTH } from "../ui/side-width.ts";
import { createSystemMessageHistory, SystemMessageHistoryContext } from "../ui/system-message-history.ts";
import { createSystemMessages, type SystemMessages, SystemMessagesContext } from "../ui/system-messages.ts";
import { ToastStack } from "../ui/toast-stack.tsx";
import { TopBar } from "../ui/top-bar.tsx";
import { Loading } from "../ui/loading.tsx";
import { OfflineBanner } from "../ui/offline-banner.tsx";
import { StorageBanner } from "../screens/local/storage-banner.tsx";
import { UpdateNotice } from "../ui/update-notice.tsx";
import { useKeptScroll } from "../sw/kept-scroll.ts";
import { useKeptState } from "../sw/kept-state.ts";
import { useNoticeRequests } from "../sw/notice-requests.ts";
import type { AppUpdate } from "../sw/update.ts";
import { type AllowedDomainsState, useAllowedDomains } from "./allowed-domains.ts";
import { FeatureFlagsContext, useFeatureFlags } from "./feature-flags.ts";
import { type ApiSource, type BootState, type IdpError, SELF_OFFLINE } from "./boot.ts";
import type { DEVICE_PARTS } from "./device.ts";
import { type DeviceProblem, DeviceProblemBanner, keepOpening } from "./device-problem.tsx";
import { type DeviceView, EMPTY_DEVICE, withoutStored } from "./device-view.ts";
import { runSignout, runUnlinkCurrent, type SignoutNotice, type SignoutPort, type SignoutUi } from "./signout.ts";
import {
  createScreenIo,
  type FrameState,
  frameClientOf,
  type ListRow,
  readAllPages,
  roleFor,
  type RouteClient,
  routeClientOf,
  type RouteParams,
  type RouteScreenProps,
  type ScreenAuth,
  type ScreenIo,
} from "./operations.ts";

// 設定の「チーム」（R9）は、オフラインで読めず開く回数も少ないので、分けて読み込む。中の項目のページもさらに分ける。
// 分けたチャンクも Service Worker が事前に保存する
const TeamScreen = lazy(async () => ({ default: (await import("../screens/team.tsx")).TeamScreen }));

// 設定の「プロジェクト」（R27・R28）も同じ
const ProjectsScreen = lazy(async () => ({ default: (await import("../screens/projects.tsx")).ProjectsScreen }));
const ProjectScreen = lazy(async () => ({ default: (await import("../screens/projects.tsx")).ProjectScreen }));

// 文書ビューア（R22）は、Markdown と色分けの部品が大きいので分けて読み込む
const DocumentsPage = lazy(async () => ({ default: (await import("../screens/documents/documents.tsx")).DocumentsPage }));
const DocumentsScreen = lazy(async () => ({ default: (await import("../screens/documents/documents.tsx")).DocumentsScreen }));
const SideDocuments = lazy(async () => ({ default: (await import("../screens/documents/side-documents.tsx")).SideDocuments }));
const DocumentListPage = lazy(async () => ({ default: (await import("../screens/documents/side-documents.tsx")).DocumentListPage }));

// ndf-home のリポジトリのテーマ（R24）も、同じ Markdown の部品を使う
const MessageHistoryPage = lazy(async () => ({ default: (await import("../screens/frame/message-history.tsx")).MessageHistoryPage }));
const EditorFileView = lazy(async () => ({ default: (await import("../screens/local/editor-file-view.tsx")).EditorFileView }));
const SideFiles = lazy(async () => ({ default: (await import("../screens/local/side-files.tsx")).SideFiles }));
// 接続専用のページ（R29）は、フィーチャートグルが On の人が、アプリの窓から開くときにだけ使う
const BrowserPageScreen = lazy(async () => ({ default: (await import("../screens/local/browser-page.tsx")).BrowserPageScreen }));
// 別の端末から選べるように、この Chrome でフロントを開いていることを知らせる。フィーチャートグル local_browser が On の人だけが読み込む
const BrowserPresence = lazy(async () => ({ default: (await import("../screens/local/browser-presence.tsx")).BrowserPresence }));
const AdminScreen = lazy(async () => ({ default: (await import("../screens/admin/admin.tsx")).AdminScreen }));
// ヘルプの文書の本文は 1 つの塊で、ヘルプを開いたときだけ読む
const HelpScreen = lazy(async () => ({ default: (await import("../screens/help/help.tsx")).HelpScreen }));
const ThemeScreen = lazy(async () => ({ default: (await import("../screens/work/theme.tsx")).ThemeScreen }));

export type AppDeps = {
  i18n: I18n;
  connectivity: Connectivity;
  // 起動が返した API の出所から、フロントを開いたセッションで照合する送信の口を作る。枠のバッジの数もこの口で読む
  sender: (api: ApiSource) => ApiSender;
  reload: () => void;
  // 共通の部品の一覧。機能のページ（#28）がまだ使わない部品も、起動の組み立てから届くようにする
  components: typeof CATALOG;
  // 端末のデータの部品
  device: typeof DEVICE_PARTS;
  // 起動が返した API の出所のセッションの、端末のデータを開く入口。開けなければ投げる
  offlineData?: { open: (api: ApiSource) => Promise<DeviceView> };
  // フロントの読み書きが使う認証の扱い。無ければ起動が返した API の出所のセッションで照合する
  screenAuth?: (state: ReadyState) => ScreenAuth;
  // フロントの時計。無ければ端末の時計
  clock?: Clock;
  // R14 の利用者の表示の出所。read はルートごとのクライアントで users.get を読む（ダミー）。無ければ起動が読んだ users.get の結果（本番）
  selfFrom?: "read";
  // R14 のサインインの手段をつなぐ流れと、今のログインの連携の解除の入口（ダミー）。無ければページは出さない
  linkLogin?: LinkLogin;
  unlinkCurrent?: UnlinkCurrent;
  // 本番のつなぐ入口を、起動が返した API の出所から作る。returned は起動が受けた連携の戻りの検索の値
  linkLoginOf?: (api: ApiSource, returned?: string) => LinkLogin;
  // ほかのタブがサインアウトを始めたら呼ぶ。返す関数で止める。無ければ（ダミー）見ない
  signedOut?: { watch: (onSignedOut: () => void) => () => void };
  // アカウントの設定の言語を端末に残す口（条件 81）。無ければ（ダミー）残さない
  saveLocale?: (locale: Locale) => void;
  // API が出した期限付きの送り先へ、ファイルを直に送る。無ければ（ダミー）送れない
  postForm?: ScreenIo["postForm"];
  download?: ScreenIo["download"];
  // 新しい版への切り替え。本番の配信でだけ渡す
  appUpdate?: AppUpdate;
};

type ReadyState = Extract<BootState, { kind: "ready" }>;

// IdP か Cognito が断って戻したときに、サインインのページに出す理由（#1157）
const IDP_ERROR_KEYS: Record<IdpError, MessageKey> = { denied: "signin.idpError.denied", other: "signin.idpError.other" };

function useOnline(connectivity: Connectivity): boolean {
  return useSyncExternalStore(
    (listener) => connectivity.subscribe(listener),
    () => connectivity.online(),
  );
}

// ルーターは 1 度だけ作るので、後から開く端末のデータは文脈で渡す
const DeviceContext = createContext<DeviceView | undefined>(undefined);
// 端末のデータを開いている途中か。開けなかった後は false
const DeviceOpeningContext = createContext(false);
// 帯で示す、端末のデータを使えない理由
const DeviceProblemContext = createContext<DeviceProblem | null>(null);
// R14 が保存した言語と時刻帯を、フロント全体へ反映する口
const SettingsContext = createContext<((settings: DisplaySettings) => void) | undefined>(undefined);
// R14 のつなぐ入口。起動が受けた連携の戻りは 1 度だけ使うので、ログインの間に 1 つだけ作る
const LinkContext = createContext<LinkLogin | undefined>(undefined);

// 確認のダイアログからの、許可されたドメインの登録の失敗。リンクは開いた後なので、帯で知らせる
const AllowFailedContext = createContext<Pick<AllowedDomainsState, "failed" | "dismiss">>({ failed: null, dismiss: () => {} });

function AllowFailedBanner() {
  const { t } = useI18n();
  const { failed, dismiss } = useContext(AllowFailedContext);
  if (failed === null) return null;
  return (
    <div className="nd-banner" role="status" data-part="allow-failed">
      <span>{t("externalLink.notAllowed", { domain: failed.domain, reason: t(failed.reason) })}</span>
      <Button onClick={dismiss}>{t("common.close")}</Button>
    </div>
  );
}

const noSubscribe = () => () => {};
const noSnapshot = () => EMPTY_DEVICE;

// 帯の件数と保留の一覧。端末のデータを開いていなければ、確定待ちと保留の件は無い。
// 結果の分からない直の送信の記録は、ページを開いたとき・つながったとき・一覧を開いたときに確かめ直す（held-recheck.ts）
function Banner({ online, io, send, places }: { online: boolean; io: ScreenIo; send: ApiSender; places: HeldPlaces }) {
  const view = useContext(DeviceContext);
  const problem = useContext(DeviceProblemContext);
  const signout = useContext(SignoutContext);
  const state = useSyncExternalStore(view?.subscribe ?? noSubscribe, view?.snapshot ?? noSnapshot);
  const [open, setOpen] = useState(false);
  const changed = useCallback(() => void view?.refresh(), [view]);
  const { t } = useI18n();
  const { pathname, search } = useLocation();
  // このタブで確かめ直している間は、重ねて始めない
  const checking = useRef<Promise<void> | null>(null);
  const recheck = useCallback((): Promise<void> => {
    if (view === undefined || io.device === null) return Promise.resolve();
    checking.current ??= recheckHeld({ io, send, list: view.heldItems, locks: navigator.locks, blind: window.localStorage, returnTo: `${pathname}${search}` })
      .catch(() => {})
      .finally(() => {
        checking.current = null;
      });
    return checking.current;
  }, [view, io, send, pathname, search]);
  useEffect(() => {
    if (online) void recheck();
  }, [online, recheck]);
  // 取り下げは拒まれると送る列から消え、保留の件にも残らないので、ページを離れていても分かるように帯に理由を出す
  const notices = (view === undefined ? [] : state.results)
    .filter((r) => r.kind === "rejected" && r.operation === WITHDRAW)
    .map((r) => ({
      key: r.key,
      text: t("offline.rejected", { operation: t(operationKey(r.operation)), reason: t(reasonKey(r.reason ?? "")) }),
    }));
  return (
    <>
      <OfflineBanner
        online={online}
        pending={view === undefined ? 0 : state.pending.length}
        held={view === undefined ? 0 : state.held}
        onShowHeld={view === undefined ? undefined : () => setOpen(true)}
        notices={notices}
        onDismiss={view?.dismiss}
      />
      <DeviceProblemBanner problem={problem} resignIn={signout} />
      <AllowFailedBanner />
      {view === undefined ? null : (
        <HeldListDialog
          store={view.heldStore}
          quarantined={state.quarantined}
          open={open}
          read={view.readHeld}
          recheck={recheck}
          places={places}
          authzMark={state.authzMark}
          onClose={() => setOpen(false)}
          onChanged={changed}
          onStale={view.stale}
        />
      )}
    </>
  );
}

// この版では API が動かないときの、新しい版への切り替え。知らせを出さない間は null
const StaleContext = createContext<AppUpdate | null>(null);

type TeamRows = ListRow<"teams.list">[];
const FRAME_READS = ["teams.list", "projects.list"] as const;
type ProjectRows = ListRow<"projects.list">[];

// 場所の一覧の元になる teams.list と projects.list の全ページ。読み終わるまでと読めないときは null。
// 読む契機は枠の件数と同じ（サインインのページの外を初めて表示したときと、つながりが戻ったとき）と、フロントが読み直しを求めたとき（reload）。
// 読み直しに失敗したら前に読めた行を残す
function useFrameLists(client: RouteClient<"frame">, skip: boolean, online: boolean): Required<FrameSource> {
  const [teams, setTeams] = useState<TeamRows | null>(null);
  const [projects, setProjects] = useState<ProjectRows | null>(null);
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  const reload = useCallback(() => {
    setFailed(false);
    setAsked((n) => n + 1);
  }, []);
  // 書く操作が済み、書いた後の読み直しの表（stale-reads.ts）で枠の一覧が当たったら読み直す
  useEffect(() => onStaleReads(FRAME_READS, reload), [reload]);
  useEffect(() => {
    if (skip || !online) return;
    let live = true;
    const unread = () => {
      if (live) setFailed(true);
    };
    // 読めなければ場所の一覧と役割を出さない
    void readAllPages(client, "teams.list").then((read) => {
      if (!live) return;
      if (read.kind === "ok") setTeams(read.items);
      else setFailed(true);
    }, unread);
    void readAllPages(client, "projects.list").then((read) => {
      if (!live) return;
      if (read.kind === "ok") setProjects(read.items);
      else setFailed(true);
    }, unread);
    return () => {
      live = false;
    };
  }, [client, skip, online, asked]);
  return { teams, projects, failed, reload };
}

/** @internal */
export type FrameSource = { teams: TeamRows | null; projects: ProjectRows | null; failed?: boolean; reload?: () => void };

const NO_FRAME_SOURCE: FrameSource = { teams: null, projects: null };

// 枠の操作の読み出し（場所の一覧の元）。ルートごとのページは移るたびに作り直されるので、ログインの間に 1 度だけ置く Ready が呼ぶ。
// skip はサインインのページを開いているあいだ真にする
/** @internal */
export function useFrameData(client: RouteClient<"frame">, skip: boolean, online: boolean): FrameSource {
  const { teams, projects, failed, reload } = useFrameLists(client, skip, online);
  return useMemo(() => ({ teams, projects, failed, reload }), [teams, projects, failed, reload]);
}

// 枠の操作の読み出しと今のルートから、プロジェクトとチームの対応と、対象のチームの役割を作る
/** @internal */
export function frameStateOf(source: FrameSource, route: RouteId, params: RouteParams): FrameState {
  const { teams, projects, failed = false, reload = () => {} } = source;
  return {
    failed,
    reload,
    projectNames: new Map((projects ?? []).map((p) => [p.project_id, p.name])),
    projectTeams: projects === null ? null : new Map(projects.map((p) => [p.project_id, p.team_id])),
    teams: teams === null ? null : teams.map((t) => ({ team_id: t.team_id, name: t.name, my_role: t.my_role, ...(t.solo === true ? { solo: t.solo } : {}) })),
    role: (project) => roleFor(route, params, teams, project),
  };
}

// 開いている会話の場所。会話のルート（R17）のほかでは null
function openConversationOf(route: RouteId, params: RouteParams): { machine_id: string; container_id: string; session_id: string } | null {
  const { machineId, containerId, sessionId } = params;
  return route === "R17" && machineId !== undefined && containerId !== undefined && sessionId !== undefined ? { machine_id: machineId, container_id: containerId, session_id: sessionId } : null;
}

// Ready が読んだ枠の操作の結果を、ルートごとのページへ渡す
const FrameSourceContext = createContext<FrameSource>(NO_FRAME_SOURCE);

// 設定の「プロジェクト」で開く path。Ready が決め、区分のタブとアカウントのメニューが同じ値を使う
const ProjectsEntryContext = createContext(routePath("R27"));

type ScreenProps = { route: RouteDef; deps: AppDeps; state: ReadyState; frame: FrameState; online: boolean; io: ScreenIo; params: RouteParams };

// 起動が返した API の出所のセッションで照合する、フロントの認証の扱い。token を取り直せなければサインインをやり直す
function readyAuth(state: ReadyState): ScreenAuth {
  const { opened } = state.api;
  return {
    current: () => (opened.userId === "" ? null : opened),
    isCurrent: async (owner) => {
      const now = await state.api.session().catch(() => null);
      return now !== null && sameSession(now, owner) && sameSession(owner, opened);
    },
    refresh: () => state.api.refresh(),
    signin: () => state.relogin(),
    sessionEnded: () => state.relogin(),
  };
}

// 自分の利用者の ID。起動が読めなければ、フロントを開いたセッションの持ち主で決める
const selfIdOf = (state: ReadyState): string | null =>
  state.self.kind === "ok" ? state.self.user.id : state.api.opened.userId || null;

// ルートごとのクライアントと役割を組み、機能のページへ渡す
function routed<R extends RouteId>(id: R, Body: (p: RouteScreenProps<R>) => ReactNode) {
  return function Routed({ deps, state, frame, io, params }: ScreenProps) {
    const [client] = useState(() => routeClientOf(id, deps.sender(state.api)));
    const self = selfIdOf(state);
    return <Body client={client} io={io} role={frame.role(null)} frame={frame} self={self} params={params} />;
  };
}

// 承認待ちの一覧を読む口。プロジェクトごとに読むので、見られるプロジェクトを枠の操作（projects.list）で読む口も持つ
function useApprovalsSource({ deps, state }: Pick<ScreenProps, "deps" | "state">) {
  const [client] = useState(() => routeClientOf("R16", deps.sender(state.api)));
  const [projects] = useState(() => {
    const frameClient = frameClientOf(deps.sender(state.api));
    return () => readAllPages(frameClient, "projects.list");
  });
  return { client, projects };
}

function ApprovalsRoute({ deps, state, frame, io, params }: ScreenProps) {
  const { client, projects } = useApprovalsSource({ deps, state });
  const self = selfIdOf(state);
  return <ApprovalsScreen client={client} io={io} role={frame.role(null)} frame={frame} self={self} params={params} projects={projects} />;
}

// 最初のページ（R2）。一覧は枠が読む。席を持つチームが 0 件のときに開くチームの作成（teams.create）は、R9 のクライアントで送る
function HomeRoute({ deps, state, frame, io, online }: ScreenProps) {
  const [teamClient] = useState(() => routeClientOf("R9", deps.sender(state.api)));
  return <HomeScreen teamClient={teamClient} io={io} frame={frame} online={online} />;
}

// 過去のセッション（R25）。一覧は枠が読み、左の列と同じチームで絞る
function PastSessionsRoute({ deps, state, io }: ScreenProps) {
  const [client] = useState(() => routeClientOf("R25", deps.sender(state.api)));
  const feed = useContext(SessionFeedContext);
  const { teamId } = useContext(FrameChoiceContext);
  return <PastSessionsScreen client={client} io={io} teamId={seatedTeam(feed, teamId)} />;
}

// サインイン直後のセットアップ（R18）。ステップの状態は Ready が読み、文脈で受ける。
// 各ステップを R18 の中で済ませるので、GitHub App の導入とプロジェクトの作成（R9）・PC の登録（R20）・セッションの開始（R2）の口も渡す
function SetupRoute({ deps, state, frame, io, online }: ScreenProps) {
  const [client] = useState(() => routeClientOf("R18", deps.sender(state.api)));
  const [clients] = useState(() => ({ team: routeClientOf("R9", deps.sender(state.api)), machine: routeClientOf("R20", deps.sender(state.api)), session: routeClientOf("R2", deps.sender(state.api)) }));
  return <SetupScreen client={client} clients={clients} io={io} frame={frame} online={online} />;
}

// チーム。招待の受け入れの確定を、本人の所属だけを返す枠の操作（teams.list）で確かめる口も渡す
function TeamRoute({ deps, state, frame, io, params }: ScreenProps) {
  const [client] = useState(() => routeClientOf("R9", deps.sender(state.api)));
  const [frameClient] = useState(() => frameClientOf(deps.sender(state.api)));
  const self = selfIdOf(state);
  return <TeamScreen client={client} io={io} role={frame.role(null)} frame={frame} self={self} params={params} frameClient={frameClient} />;
}

/** 退会した後の手順。サインアウトの手順で端末のデータを消してサインインのページへ移る。送っていない操作は消えた利用者のものなので捨てる */
function useLeave(): (() => void) | undefined {
  const entry = useContext(SignoutContext);
  return entry === null ? undefined : () => entry.begin([]);
}

// 手元の会話。設定の案で退会を確定したら、サインアウトの手順へ進む
function SessionBody(props: RouteScreenProps<"R17">) {
  return <LocalSessionScreen {...props} onDeleted={useLeave()} />;
}

// アカウントの設定。利用者の表示の出所と、つなぐ流れ・今のログインの連携の解除の入口を起動の組み立てから渡す。
// 本番は、今のログインの連携の解除とサインアウトを、起動が渡したサインアウトの部品で行う
function MeRoute({ deps, state, frame, io, params, online }: ScreenProps) {
  const [client] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  const entry = useContext(SignoutContext);
  const onDeleted = useLeave();
  const linkLogin = useContext(LinkContext);
  const onSettings = useContext(SettingsContext);
  // つながらないまま始めたときは、起動が利用者を読めていないので、端末の写しから出す
  const unread = state.self.kind === "error" && state.self.reason === SELF_OFFLINE;
  const self: SelfSource = deps.selfFrom === "read" || unread ? { kind: "read" } : { kind: "boot", self: state.self };
  return (
    <>
      <MeScreen
        client={client}
        io={io}
        role={frame.role(null)}
        frame={frame}
        self={self}
        params={params}
        idps={state.idps}
        webPushPublicKey={state.webPushPublicKey}
        linkLogin={linkLogin}
        unlinkCurrent={entry?.unlinkCurrent ?? deps.unlinkCurrent}
        onSettings={onSettings}
        {...(onDeleted === undefined ? {} : { onDeleted })}
        // 本番の 2 つの入口は、途中の状態の保存先を自分で持つ
        ownStorage={entry !== null}
      />
      {entry === null ? null : <SignoutAction entry={entry} online={online} />}
    </>
  );
}

/** 枠の外に 1 枚で描くルート。枠の一覧・許可されたドメイン・フィーチャートグルを読まない。サインインのページと、接続専用のページ（機能が使えるかは、そのページの API の答えで決まる） */
const FRAMELESS: ReadonlySet<string | undefined> = new Set<RouteId>(["R1", "R29"]);

/** ルートごとの機能のページ。R1 のほかのルートをすべて持つ（R1 は枠の外のサインインのページ） @internal */
export const SCREENS: Readonly<Record<Exclude<RouteId, "R1">, (p: ScreenProps) => ReactNode>> = {
  R2: (p) => <HomeRoute {...p} />,
  R6: routed("R6", ApprovalDetailScreen),
  R9: (p) => <TeamRoute {...p} />,
  R14: (p) => <MeRoute {...p} />,
  R16: (p) => <ApprovalsRoute {...p} />,
  R17: routed("R17", SessionBody),
  R18: (p) => <SetupRoute {...p} />,
  R19: routed("R19", MachinesScreen),
  R20: routed("R20", MachineRegisterScreen),
  R22: routed("R22", DocumentsPage),
  R23: routed("R23", NdfSettingsScreen),
  R24: routed("R24", ThemeScreen),
  R25: (p) => <PastSessionsRoute {...p} />,
  R26: (p) => <AdminRoute {...p} />,
  R27: routed("R27", ProjectsScreen),
  R28: routed("R28", ProjectScreen),
  R29: routed("R29", BrowserPageScreen),
  R30: (p) => <HelpRoute {...p} />,
};

// 1 つずつ出す幅で、ヘルプを閉じて開く前のページへ戻る口。パネルの配置で描く幅では、タブの「×」で閉じるので null
const HelpCloseContext = createContext<(() => void) | null>(null);

function HelpRoute({ params }: ScreenProps) {
  const { t } = useI18n();
  const close = useContext(HelpCloseContext);
  return <HelpScreen documentId={params["documentId"]} exit={close === null ? null : <Button onClick={close}>{t("help.close")}</Button>} />;
}

// 設定の「SaaS 管理」。SaaS オーナーでなければ、知らない URL と同じく R2 へ移す。自分を外した後は設定の「アカウント」へ移す
function AdminRoute(p: ScreenProps) {
  const admin = useContext(SaasAdminContext);
  const { left } = useContext(SaasLeftContext);
  if (admin === null) return <Navigate to={left ? routePath("R14") : routePath("R2")} replace />;
  return <AdminRouted {...p} />;
}
const AdminRouted = routed("R26", AdminScreen);

// 会話を開いた PC。ページを移っても、その PC のシステムメッセージを出したままにする
const WatchedContext = createContext<WatchedMachines>(new Map());

// SaaS オーナーから自分を外したか。外した直後の移り先を決める
const SaasLeftContext = createContext<{ left: boolean }>({ left: false });

// 表に無い path。やめたルートの古い URL は、履歴を置き換えて新しい場所へ移す（web-routes.md の「やめるルート」）。
// プロジェクトの古い URL は、枠の projects.list か端末の写しでチームを引くので、読めるまで待つ。ほかは / へ移す
function MovedRoute() {
  const { pathname, search } = useLocation();
  const { projects } = useContext(FrameSourceContext);
  const stored = useContext(SessionFeedContext).projects;
  const { setTeam } = useContext(FrameChoiceContext);
  const projectTeams = useMemo(() => {
    const listed = projects ?? (stored.length === 0 ? null : stored);
    return listed === null ? null : new Map(listed.map((p) => [p.project_id, p.team_id]));
  }, [projects, stored]);
  const moved = movedPath(pathname, search, projectTeams);
  const teamId = moved === null || moved === "waiting" ? undefined : moved.teamId;
  useEffect(() => {
    if (teamId !== undefined) setTeam(teamId);
  }, [teamId, setTeam]);
  if (moved === "waiting") return <Loading />;
  // チームを選び直したときは、最後に開いた会話でなく、そのチームのセッションの一覧を見せる
  return <Navigate to={moved?.to ?? "/"} replace state={teamId === undefined ? undefined : { showList: true }} />;
}

// チームの切り替えの「チームを作る」。teams.create は枠の操作の表に無いので、R9 のクライアントで送る（R2 と同じ）
function FrameCreateTeam({ deps, state, online, io }: Pick<ScreenProps, "deps" | "state" | "online" | "io">) {
  const [client] = useState(() => routeClientOf("R9", deps.sender(state.api)));
  return <CreateTeamEntry client={client} io={io} online={online} />;
}

// フロントの読み書きが使う口。端末のデータを開いたら作り直す
function useScreenIo(deps: AppDeps, state: ReadyState): ScreenIo {
  const device = useContext(DeviceContext)?.screen ?? null;
  const opening = useContext(DeviceOpeningContext);
  const [send] = useState(() => deps.sender(state.api));
  const [auth] = useState(() => (deps.screenAuth ?? readyAuth)(state));
  return useMemo(
    () =>
      createScreenIo({
        send,
        online: () => deps.connectivity.online(),
        device,
        deviceWaiting: () => opening,
        postForm: deps.postForm,
        download: deps.download,
        auth,
        clock: deps.clock ?? createClock(),
        perfNow: () => performance.now(),
        // 承認の依頼の答えに出る名前は、表示名、無ければ利用者の ID（API の answered_by_name と同じ決め方）
        selfName: () => (state.self.kind === "ok" ? state.self.user.display_name || state.self.user.id : null),
      }),
    [send, auth, device, opening, deps.connectivity, deps.clock, deps.postForm, deps.download, state.self],
  );
}

// ページを描けなかったら、枠を残して読み直しの操作を出す。1 回目は端末の写しを使わずに描き直し、それでも描けなければ
// ページを読み込み直す
function GuardedScreen({ route, io, reload, children }: { route: RouteDef; io: ScreenIo; reload: () => void; children: (io: ScreenIo) => ReactNode }) {
  const { t } = useI18n();
  const { pathname } = usePlace();
  const [retried, setRetried] = useState<string | null>(null);
  const again = retried === pathname;
  const used = useMemo(() => (again && io.device !== null ? { ...io, device: withoutStored(io.device) } : io), [again, io]);
  return (
    <ErrorBoundary
      resetKeys={[pathname]}
      fallback={(reset) => (
        <>
          <TopBar title={t(route.titleKey)} />
          <ErrorNotice
            code="unavailable"
            onRetry={() => {
              if (again) return reload();
              setRetried(pathname);
              reset();
            }}
          />
        </>
      )}
    >
      {children(used)}
    </ErrorBoundary>
  );
}

// 会話のルート（R17）。パネルの配置のチャットのタブは、URL の外でこのルートの部品を描く
const SESSION_ROUTE = ROUTES.find((route) => route.id === "R17")!;

/**
 * チャットのタブ（パネルの配置で描く幅。docs/nd-factory/panel-layout.md の「セッションのタブ」）の 1 つの会話。
 * URL の会話を描く R17 の部品と同じクライアント・枠の値・読み直しの境目で、タブの会話を描く
 */
function SessionTabScreen({ deps, state, io, ids }: { deps: AppDeps; state: ReadyState; io: ScreenIo; ids: SessionIds }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const onDeleted = useLeave();
  const params = { machineId: ids.machine_id, containerId: ids.container_id, sessionId: ids.session_id };
  const frame: FrameState = { ...frameStateOf(source, "R17", params), deviceOpening };
  return (
    <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
      {(used) => <LocalSessionScreen client={client} io={used} role={frame.role(null)} frame={frame} self={selfIdOf(state)} params={params} onDeleted={onDeleted} />}
    </GuardedScreen>
  );
}

/** 実行の詳細か受け入れテストの詳細のタブ（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」）1 つの中身。screen は中身の部品。会話のルート（R17）の操作で、会話のタブから離して描く */
function RunPanelScreen({ deps, state, io, path, screen: Screen }: Pick<ScreenProps, "deps" | "state" | "io"> & { path: string; screen: FunctionComponent<RouteScreenProps<"R17">> }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const ids = idsOfPath(path);
  if (ids === null) return null;
  const params = { machineId: ids.machine_id, containerId: ids.container_id, sessionId: ids.session_id };
  const frame: FrameState = { ...frameStateOf(source, "R17", params), deviceOpening };
  return (
    <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
      {(used) => <Screen client={client} io={used} role={frame.role(null)} frame={frame} self={selfIdOf(state)} params={params} />}
    </GuardedScreen>
  );
}

/** ファイルのタブ（docs/nd-factory/editor-tabs.md）1 つの中身。会話のルート（R17）の操作で、会話のタブから離して描く */
function FileTabScreen({ deps, state, io, id, name }: Pick<ScreenProps, "deps" | "state" | "io"> & { id: EditorPanelId; name: string | null }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  return (
    <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
      {(used) => (
        <Suspense fallback={<Loading />}>
          <EditorFileView client={client} io={used} id={id} name={name} />
        </Suspense>
      )}
    </GuardedScreen>
  );
}

const APPROVALS_ROUTE = ROUTES.find((route) => route.id === "R16")!;

/** 承認待ちの詳細のタブ（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」）1 つの中身。R16 のページと同じ部品で描き、出す行は中身が読む場所（PlaceContext）で決まる */
function WaitingPanelScreen({ io, ...props }: Pick<ScreenProps, "deps" | "state" | "io" | "online">) {
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const frame: FrameState = { ...frameStateOf(source, "R16", {}), deviceOpening };
  return (
    <GuardedScreen route={APPROVALS_ROUTE} io={io} reload={props.deps.reload}>
      {(used) => <ApprovalsRoute {...props} route={APPROVALS_ROUTE} frame={frame} io={used} params={{}} />}
    </GuardedScreen>
  );
}

/** サイドバー（docs/nd-factory/panel-layout.md の「アクティビティバーとサイドバー」）に出す承認待ちの一覧 */
function WaitingSideScreen({ deps, state, io }: Pick<ScreenProps, "deps" | "state" | "io">) {
  const source = useApprovalsSource({ deps, state });
  return (
    <GuardedScreen route={APPROVALS_ROUTE} io={io} reload={deps.reload}>
      {(used) => <WaitingSide {...source} io={used} />}
    </GuardedScreen>
  );
}

/** リポジトリのツリーと検索（docs/nd-factory/panel-layout.md の「リポジトリと検索」）。会話のルート（R17）の操作で読む。named なら、どのセッションのリポジトリかをツリーの上に出す */
function SideFilesScreen({ deps, state, io, named = false, ...props }: Pick<ScreenProps, "deps" | "state" | "io"> & Omit<SideFilesProps, "client" | "io" | "name"> & { named?: boolean }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const i18n = useI18n();
  const feed = useContext(SessionFeedContext);
  // 別の PC で再開したセッションは、再開した先のリポジトリを出す
  const talk = props.talk === null ? null : currentPlaceIn(feed, props.talk);
  const name = talk === null ? null : sessionNameOf([...feed.rows, ...feed.movedAway], talk, i18n);
  const place = named && props.kind === "workspace" && name !== null ? i18n.t("frame.panels.workspaceOf", { name }) : null;
  return (
    <>
      {place === null ? null : (
        <p className="nd-files-place" title={place}>
          {place}
        </p>
      )}
      <GuardedScreen route={SESSION_ROUTE} io={io} reload={deps.reload}>
        {(used) => (
          <Suspense fallback={<Loading />}>
            <SideFiles {...props} client={client} io={used} talk={talk} name={name} />
          </Suspense>
        )}
      </GuardedScreen>
    </>
  );
}

// 文書のルート（R22）。文書のパネルのタブは、URL の外でこのルートの部品を描く
const DOCUMENTS_ROUTE = ROUTES.find((route) => route.id === "R22")!;

/** 文書のパネル（docs/nd-factory/panel-layout.md の「文書のパネル」）の 1 つのタブ */
function DocumentTabScreen({ deps, state, io, projectId }: { deps: AppDeps; state: ReadyState; io: ScreenIo; projectId: string }) {
  const [client] = useState(() => routeClientOf("R22", deps.sender(state.api)));
  const source = useContext(FrameSourceContext);
  const deviceOpening = useContext(DeviceOpeningContext);
  const params = { projectId };
  const frame: FrameState = { ...frameStateOf(source, "R22", params), deviceOpening };
  return (
    <GuardedScreen route={DOCUMENTS_ROUTE} io={io} reload={deps.reload}>
      {(used) => {
        const props = { client, io: used, role: frame.role(null), frame, self: selfIdOf(state), params };
        return <Suspense fallback={<Loading />}><DocumentsScreen {...props} /></Suspense>;
      }}
    </GuardedScreen>
  );
}

type DocumentListRead = Pick<SideDocumentsProps, "client" | "io" | "projects" | "retry" | "followed">;

/** 文書の一覧（docs/nd-factory/panel-layout-documents.md の「一覧の中身」）が読む値を用意し、children に渡す。サイドバーと、スマートフォンの幅のページが使う */
function SideDocumentsScreen({ deps, state, io, talk, children }: Pick<ScreenProps, "deps" | "state" | "io"> & { talk: SessionIds | null; children: (read: DocumentListRead) => ReactNode }) {
  const [client] = useState(() => routeClientOf("R22", deps.sender(state.api)));
  const source = useContext(FrameSourceContext);
  const feed = useContext(SessionFeedContext);
  // 別の PC で再開したセッションは、再開した先のコンテナで引く
  const place = talk === null ? null : currentPlaceIn(feed, talk);
  const container = place === null ? undefined : feed.containers.find((c) => c.session_id === place.container_id && c.machine_id === place.machine_id);
  // 一覧を読み直せない間は、同じセッションで前に分かったプロジェクトのままにする。会話に合わせた一覧を閉じて読み直さないため
  const session = place?.container_id ?? null;
  const [known, setKnown] = useState<{ session: string | null; projectId: string | null }>({ session: null, projectId: null });
  if (container !== undefined && (known.session !== session || known.projectId !== container.project_id)) setKnown({ session, projectId: container.project_id });
  const held = known.session === session ? known.projectId : null;
  const followed = container?.project_id ?? (feed.kind === "ready" ? null : (held ?? (session !== null && feed.kind === "loading" ? undefined : null)));
  const projects = useMemo(() => (source.projects === null ? null : [...source.projects].sort(byNameOrder)), [source.projects]);
  return (
    <GuardedScreen route={DOCUMENTS_ROUTE} io={io} reload={deps.reload}>
      {(used) => (
        <Suspense fallback={<Loading />}>
          {children({ client, io: used, projects, retry: source.failed === true ? (source.reload ?? null) : null, followed })}
        </Suspense>
      )}
    </GuardedScreen>
  );
}

// 移っても残す、枠の選び方（一覧の並べ方・選んだチーム・サイドバーの開閉・幅・選んだ中身）
type FrameChoice = { mode: ListMode; setMode: (mode: ListMode) => void; teamId: string | null; setTeam: (teamId: string | null) => void; side: SidePane };
const FrameChoiceContext = createContext<FrameChoice>({ mode: "state", setMode: () => {}, teamId: null, setTeam: () => {}, side: { open: true, width: SIDE_WIDTH.default, kind: "session", toggle: () => {}, setWidth: () => {}, show: () => {} } });

// 席を失ったチームを選んだままなら「すべてのチーム」にする
const seatedTeam = (feed: SessionFeed, teamId: string | null): string | null => (feed.teams?.some((team) => team.team_id === teamId) === true ? teamId : null);

// 枠の一覧と帯の読み出し。サインインのページを開いている間は置かず、読まない
function SessionFeedReader({ deps, state, source, online, followsMoves, onFeed }: { deps: AppDeps; state: ReadyState; source: FrameSource; online: boolean; followsMoves: boolean; onFeed: (feed: SessionFeed) => void }) {
  const [client] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  const feed = useSessionFeed({ client, io, online, teams: source.teams, projects: source.projects, failed: source.failed === true, followsMoves });
  useEffect(() => onFeed(feed), [feed, onFeed]);
  return null;
}

// 会話の量の上限の延長の問いと結果。ページを移っても押した答えの結果を出すよう、ログインの間に 1 つだけ置く
function ContextExtension({ deps, state }: { deps: AppDeps; state: ReadyState }) {
  const [client] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  return <ContextExtensionMessages feed={useContext(SessionFeedContext)} client={client} io={io} />;
}

// 接続専用のページ（R29）と同じ操作を使うので、R29 のクライアントで送る。つないだ接続は、ページを移っても続く
function ChromePresence({ deps, state }: { deps: AppDeps; state: ReadyState }) {
  const [client] = useState(() => routeClientOf("R29", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  return (
    <Suspense fallback={null}>
      <BrowserPresence client={client} io={io} />
    </Suspense>
  );
}

// 配色テーマの保存の口。ページを移っても保存が続くよう、ログインの間に 1 つだけ置く。users.update は設定（R14）の操作なので、R14 のクライアントで送る
function ThemeSaver({ deps, state, children }: { deps: AppDeps; state: ReadyState; children: ReactNode }) {
  const [client] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  return <ThemeProvider client={client} io={io}>{children}</ThemeProvider>;
}

// 空のセッションの片付け。ページを移っても続くよう、ログインの間に 1 つだけ置く
function SessionCleanupProvider({ deps, state, children }: { deps: AppDeps; state: ReadyState; children: ReactNode }) {
  const [client] = useState(() => routeClientOf("R17", deps.sender(state.api)));
  const io = useScreenIo(deps, state);
  const cleanup = useSessionCleanup(client, io, useContext(SessionFeedContext));
  return <SessionCleanupContext value={cleanup}>{children}</SessionCleanupContext>;
}

function Screen({ route, deps, state }: { route: RouteDef; deps: AppDeps; state: ReadyState }) {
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
  const stale = useContext(StaleContext);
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
  // スマートフォンの幅では、下端の帯の「リポジトリ」を、一覧の代わりに 1 つで開く
  const workspace = !paned && route.id === "R2" && bandKindOf(visit) === "workspace";
  // 同じく、文書の一覧も 1 つのページで開く。リポジトリの上の「文書」から来て、まだプロジェクトの決まっていない間は、url が null
  const hereDocuments = paned ? null : documentUrlOf(urlTextOf(here));
  const documentsPage = (workspace && isBandDocuments(visit)) || hereDocuments?.names === false ? { url: hereDocuments } : null;
  // システムメッセージの履歴も 1 つのページで開く。横に並べる幅ではパネルに開く
  const hasMessages = !paned && flags.get("message_history") === true;
  const messagesPage = hasMessages && route.id === "R2" && isMessagesPage(visit);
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
      view={route.id === "R2" && !workspace && !messagesPage ? "list" : "main"}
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
        // ページのタブに描くルートか。会話・文書・承認待ち・問い合わせは自分のパネルに描く。設定のパネルにフォーカスがある間は、前に見ていた中身で決める
        page: panels.chat !== null && !TAB_ROUTES.has(panels.chat.route.id),
        // 設定のパネルにフォーカスがある間も、前に見ていた会話は開いたときの URL の値のまま描く
        render: (ids) => (
          <PanelLocation location={panels.chatKept && talk !== null && isSameTalk(talk, ids, currentOf) ? panels.chat!.location : null}>
            <SessionTabScreen deps={deps} state={state} io={io} ids={ids} />
          </PanelLocation>
        ),
        waiting: () => <WaitingPanelScreen deps={deps} state={state} io={io} online={online} />,
        run: (path) => <RunPanelScreen deps={deps} state={state} io={io} path={path} screen={RunDetailScreen} />,
        test: (path) => <RunPanelScreen deps={deps} state={state} io={io} path={path} screen={AcceptanceDetailScreen} />,
        detailTitleOf: (id) => feed.bell?.find(({ key }) => key === itemOfDetail(id))?.title ?? null,
        waitingList: () => <WaitingSideScreen deps={deps} state={state} io={io} />,
        files: ({ kind, talk: seen, openEditor }) => <SideFilesScreen named deps={deps} state={state} io={io} kind={kind} talk={seen} onChoose={() => choice.side.show("session")} onOpenEditor={openEditor} />,
        file: (id, name) => <FileTabScreen deps={deps} state={state} io={io} id={id} name={name} />,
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
      banner={
        <>
          {/* どちらも本文の列の上に留まるので、1 つずつ出す */}
          {stale === null ? <SessionKeptNotice /> : <UpdateNotice update={stale} />}
          <Banner online={online} io={io} send={bannerSend} places={heldPlaces} />
          <StorageBanner machines={feed.kind === "ready" ? feed.machines : []} client={storageClient} targets={targetsClient} io={io} reload={feed.reload} />
        </>
      }
      routed={{ bodies: { settings: settingsBody, help: helpBody }, focus: panels.focus, onFocus: panels.onFocus, onClose: panels.onClose }}
    >
      {messagesPage ? (
        <Suspense fallback={<Loading />}>
          <MessageHistoryPage />
        </Suspense>
      ) : documentsPage !== null ? (
        <PhoneDocuments deps={deps} state={state} io={io} url={documentsPage.url} choice={documentChoice} />
      ) : workspace ? <PhoneWorkspace deps={deps} state={state} io={io} searching={isBandSearch(visit)} /> : pageShown === null ? <NoConversation /> : screenOf(pageShown, panels.chatKept)}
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

// つながっていないと開けない設定の、設定のパネルの中身。ほかの設定と同じ見出しを置き、何のページかを読み上げでも分かるようにする
function SettingsOffline() {
  const { t } = useI18n();
  return (
    <>
      <TopBar title={t("settings.title")} />
      <EmptyState kind="offlineNotCached" nextTo={routePath("R2")} />
    </>
  );
}

/**
 * スマートフォンの幅で、下端の帯から 1 つで開くリポジトリ。検索は、この上から開く。会話のページの外なので、最後に開いた会話のセッションに合わせる。
 * ファイルを押すと、会話のページのエディターを 1 つで出し、その「戻る」でここへ戻る
 */
function PhoneWorkspace({ deps, state, io, searching }: Pick<ScreenProps, "deps" | "state" | "io"> & { searching: boolean }) {
  const i18n = useI18n();
  const { t } = i18n;
  const navigate = useNavigate();
  const feed = useContext(SessionFeedContext);
  const last = useLastOpened(io.device, useContext(DeviceOpeningContext));
  const talk = last === null || last === undefined ? null : currentPlaceIn(feed, last);
  const name = talk === null ? null : sessionNameOf([...feed.rows, ...feed.movedAway], talk, i18n);
  const kind = searching ? "search" : "workspace";
  // 続けて 2 回押す（ダブルクリックで固定する）と、替わり終える前に 2 回呼ばれる。「戻る」1 回でリポジトリへ戻れるよう、履歴に積むのは 1 回だけにする
  const isLeaving = useRef(false);
  const openEditor = () => {
    if (talk === null) return;
    void navigate({ pathname: sessionPath(talk), search: withPanel("", { panel: "editor" }) }, { replace: isLeaving.current, state: { stay: true, fromFiles: true } });
    isLeaving.current = true;
  };
  return (
    <>
      <TopBar title={name === null || searching ? t(PANEL_KINDS[kind].title) : t("frame.panels.workspaceOf", { name })} />
      {searching ? null : (
        // URL は同じままなので、「戻る」でリポジトリへ戻れるよう、履歴に積む
        <div className="nd-files-links">
          {talk === null ? null : (
            <Link className="nd-link-block" to={routePath("R2")} replace={false} state={{ showList: true, side: "workspace", search: true }}>
              {t(PANEL_KINDS.search.title)}
            </Link>
          )}
          <Link className="nd-link-block" to={routePath("R2")} replace={false} state={DOCUMENTS_PAGE_STATE}>
            {t(PANEL_KINDS.documents.title)}
          </Link>
        </div>
      )}
      {last === undefined ? (
        <Loading />
      ) : (
        <SideFilesScreen
          deps={deps}
          state={state}
          io={io}
          kind={kind}
          talk={talk}
          onChoose={() => void navigate(routePath("R2"), { state: { showList: true } })}
          onOpenEditor={openEditor}
        />
      )}
    </>
  );
}

/** スマートフォンの幅の文書の一覧。会話のページの外なので、リポジトリと同じく、最後に開いた会話のプロジェクトに合わせる */
function PhoneDocuments({ url, choice, ...screen }: Pick<ScreenProps, "deps" | "state" | "io"> & Pick<ListPageProps, "url" | "choice">) {
  const { t } = useI18n();
  const last = useLastOpened(screen.io.device, useContext(DeviceOpeningContext));
  return (
    <>
      <TopBar title={t("routes.documents.title")} />
      {last === undefined ? (
        <Loading />
      ) : (
        <SideDocumentsScreen {...screen} talk={last}>
          {(read) => <DocumentListPage {...read} url={url} choice={choice} />}
        </SideDocumentsScreen>
      )}
    </>
  );
}

// 設定のパネルを URL から直に開き、会話のペインに開いているチャットのタブも前に開いた中身も無いときのページのタブ。そのタブを選ぶと、最初のページ（最後に開いた会話）へ移る
function NoConversation() {
  const { t } = useI18n();
  return (
    <>
      <TopBar title={t("routes.home.title")} />
      <p className="nd-note" data-guide="choose">
        {t("screens.home.choose")}
      </p>
    </>
  );
}

// 今のページの書きかけの入力が、ほかのページへ移ると消えるか。会話と答えの欄の書きかけはタブに残り、
// パネルの配置では設定・ヘルプ・文書のパネルも描き続けるので、消えない
const KEPT_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>(["R6", "R16", "R17"]);
const losesDraft = (route: RouteId): boolean => writingHere() && !KEPT_ROUTES.has(route) && !(window.matchMedia(PANELS_MEDIA).matches && (routedKindOf(route) !== null || TAB_ROUTES.has(route)));

const NOTICE_SCOPE = "notice-open";

type NoticePageInput = { deps: AppDeps; state: ReadyState; feed: SessionFeed; route: RouteId | undefined; go: (to: string) => void; messages: SystemMessages };

// 届いた通知の依頼を一覧に出し、押した通知の依頼を開く（web-data.md の「通知と一覧」）
function useNoticePage({ deps, state, feed, route, go, messages }: NoticePageInput): void {
  const { t } = useI18n();
  const [client] = useState(() => routeClientOf("R16", deps.sender(state.api)));
  const { bell } = feed;
  const listed = useMemo(() => new Set((bell ?? []).flatMap(({ about }) => (about.type === "approval" ? [about.approvalId] : []))), [bell]);
  useNoticeRequests({
    listed,
    reload: feed.reloadApprovals,
    async isClosed(approvalId) {
      const read = classifyRead(await client.call("approvals.get", [{ approval_id: approvalId as never }]), "get");
      const [first] = read.kind === "rows" ? (read.results as readonly { item?: { state?: string } }[]) : [];
      return first?.item?.state === "answered" || first?.item?.state === "canceled";
    },
    open(to) {
      if (route === undefined || !losesDraft(route)) return go(to);
      const leave = () => {
        messages.sync([NOTICE_SCOPE], []);
        go(to);
      };
      // 印を毎回変え、閉じた後に同じ通知を押しても、また出す
      const mark = `${to} ${(deps.clock ?? createClock()).epochMs()}`;
      const approvalId = approvalIdOf(new URLSearchParams(to.split("?")[1]).get("item") ?? "");
      const record = { title: { key: "systemMessages.noticeKept.title" }, lines: [{ key: "systemMessages.noticeKept.text" }], targets: approvalId === null ? [] : [{ approval_id: approvalId }] } as const;
      messages.sync([NOTICE_SCOPE], [{ scope: NOTICE_SCOPE, kind: "kept", mark, style: "action", title: t(record.title.key), text: t("systemMessages.noticeKept.text"), record, detail: <Button onClick={leave}>{t("systemMessages.noticeKept.go")}</Button> }]);
    },
  });
}

function Ready({ deps, state }: { deps: AppDeps; state: ReadyState }) {
  const [router] = useState(() =>
    createAppRouter((route) => <Screen route={route} deps={deps} state={state} />, <ErrorNotice code="unavailable" onRetry={deps.reload} />, undefined, <MovedRoute />),
  );
  const [frameClient] = useState(() => frameClientOf(deps.sender(state.api)));
  const online = useOnline(deps.connectivity);
  const routeId = useSyncExternalStore(
    (listener) => router.subscribe(listener),
    () => router.state.matches.at(-1)?.route.id,
  );
  const frameless = FRAMELESS.has(routeId);
  const location = useSyncExternalStore(
    (listener) => router.subscribe(listener),
    () => router.state.location.key,
  );
  const frameSource = useFrameData(frameClient, frameless, online);
  const [projectsClient] = useState(() => routeClientOf("R27", deps.sender(state.api)));
  const projectsEntry = useProjectsEntry(projectsClient, frameSource.teams, frameSource.projects, online);
  const [clock] = useState(() => deps.clock ?? createClock());
  const [linkClient] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const allowed = useAllowedDomains(linkClient, frameless, online, clock);
  const [device, setDevice] = useState<DeviceView>();
  const [feed, setFeed] = useState(NO_FEED);
  const [mode, setMode] = useKeptState<ListMode>("list-mode", "state");
  const [teamId, setTeam] = useSelectedTeam(device?.screen ?? null);
  const marks = useSessionMarks(device?.screen ?? null);
  const flags = useFeatureFlags(linkClient, device?.screen ?? null, frameless, online);
  // SaaS オーナーかは、起動が読んだ users.get で決める。自分を外したら区分を消す
  const [saas, setSaas] = useState(() => ({ environment: state.self.kind === "ok" ? (state.self.user.saas_admin ?? null) : null, left: false }));
  const saasAdmin = useMemo((): SaasAdmin | null => (saas.environment === null ? null : { environmentKind: saas.environment.environment_kind, leave: () => setSaas({ environment: null, left: true }) }), [saas.environment]);
  const saasLeft = useMemo(() => ({ left: saas.left }), [saas.left]);
  const [history] = useState(() => createSystemMessageHistory(clock));
  const [systemMessages] = useState(() => createSystemMessages(undefined, history.record));
  const [watched, setWatched] = useState<WatchedMachines>(new Map());
  const watch = useCallback((machineId: string, saysOffline: boolean) => setWatched((before) => withWatched(before, machineId, saysOffline)), []);
  useNoticePage({ deps, state, feed, route: routeId as RouteId | undefined, go: (to) => void router.navigate(to), messages: systemMessages });
  const side = useSidePane();
  const newSessionDraft = useState<NewSessionDraft | null>(null);
  const choice = useMemo(() => ({ mode, setMode, teamId, setTeam, side }), [mode, teamId, setTeam, side]);
  const [linkLogin] = useState(() => deps.linkLogin ?? deps.linkLoginOf?.(state.api, state.linkReturn));
  // 接続専用のページ（R29）は端末のデータを使わない。開くと、見られる範囲をそろえるために枠の一覧を読む
  const offlineData = routeId === "R29" ? undefined : deps.offlineData;
  const [deviceOpening, setDeviceOpening] = useState(offlineData !== undefined);
  const [deviceProblem, setDeviceProblem] = useState<DeviceProblem | null>(null);
  useEffect(() => history.attach(device?.screen ?? null, deviceOpening), [history, device, deviceOpening]);
  useEffect(() => {
    if (offlineData === undefined) return;
    let stop: (() => void) | undefined;
    // 開けない間は端末のデータを使わずに続け、間を空けて開き直す。直らなければ帯で理由を示す
    const stopOpening = keepOpening({
      open: () => offlineData.open(state.api),
      opened(view) {
        stop = view.start();
        setDevice(view);
        setDeviceOpening(false);
        setDeviceProblem(null);
      },
      failed(shown) {
        setDeviceOpening(false);
        setDeviceProblem(shown);
      },
      timers: window,
    });
    return () => {
      stopOpening();
      stop?.();
    };
  }, [offlineData, state.api]);
  const [setupClient] = useState(() => routeClientOf("R18", deps.sender(state.api)));
  const setup = useSetupState({
    client: setupClient,
    device: device?.screen ?? null,
    deviceOpening,
    online,
    feed,
    teams: frameSource.teams,
    onSetup: routeId === "R18",
    location,
  });
  return (
    <DeviceContext value={device}>
      <DeviceOpeningContext value={deviceOpening}>
        <DeviceProblemContext value={deviceProblem}>
        <FrameSourceContext value={frameSource}>
        <ProjectsEntryContext value={projectsEntry}>
          <LinkContext value={linkLogin}>
            {frameless ? null : <SessionFeedReader deps={deps} state={state} source={frameSource} online={online} followsMoves={flags.get("session_move") === true} onFeed={setFeed} />}
            <SessionFeedContext value={feed}>
              <SetupContext value={setup}>
                <FrameChoiceContext value={choice}>
                  <AllowedDomainsContext value={allowed.value}>
                    <AllowFailedContext value={allowed}>
                      <SessionCleanupProvider deps={deps} state={state}>
                        <ThemeSaver deps={deps} state={state}>
                          <SessionMarksContext value={marks}>
                            <FeatureFlagsContext value={flags}>
                              <SaasAdminContext value={saasAdmin}>
                                <SaasLeftContext value={saasLeft}>
                                  <SystemMessagesContext value={systemMessages}>
                                  <SystemMessageHistoryContext value={history}>
                                    <ContextExtension deps={deps} state={state} />
                                    {frameless || flags.get("local_browser") !== true ? null : <ChromePresence deps={deps} state={state} />}
                                    <WatchMachineContext value={watch}>
                                      <WatchedContext value={watched}>
                                        <NewSessionDraftContext value={newSessionDraft}>
                                          <RouterProvider router={router} />
                                        </NewSessionDraftContext>
                                      </WatchedContext>
                                    </WatchMachineContext>
                                  </SystemMessageHistoryContext>
                                  </SystemMessagesContext>
                                </SaasLeftContext>
                              </SaasAdminContext>
                            </FeatureFlagsContext>
                          </SessionMarksContext>
                        </ThemeSaver>
                      </SessionCleanupProvider>
                    </AllowFailedContext>
                  </AllowedDomainsContext>
                </FrameChoiceContext>
              </SetupContext>
            </SessionFeedContext>
          </LinkContext>
        </ProjectsEntryContext>
        </FrameSourceContext>
        </DeviceProblemContext>
      </DeviceOpeningContext>
    </DeviceContext>
  );
}

// ---- サインアウトと、今のログインの連携の解除 ----

// 手順の進みの表示。leaving はサインアウトの段を打ち始めた（利用者のデータをフロントから外す）
type SignoutView = {
  message: MessageKey | null;
  retry: (() => Promise<void>) | null;
  leaving: boolean;
  notices: readonly SignoutNotice[] | null;
  kept: readonly MessageKey[] | null;
};

const IDLE: SignoutView = { message: null, retry: null, leaving: false, notices: null, kept: null };

// 手順の進みと完了を、フロントの表示へつなぐ
function signoutUiOf(set: (update: (view: SignoutView) => SignoutView) => void, reload: () => void): SignoutUi {
  return {
    show: (message) => set((v) => ({ ...v, message, retry: null, leaving: v.leaving || message === "signout.running" })),
    stuck: (retry) => set((v) => ({ ...v, retry })),
    completed: (notices) => set(() => ({ ...IDLE, notices })),
    // ほかのタブが先に進めた。読み直して端末の今の状態（フラグ・キャッシュ）に従う
    superseded: reload,
  };
}

/** R14 の今のログインの連携の解除の入口。サインインのまま止まったら、手順の途中に出した文を消す @internal */
export function unlinkCurrentOf(port: SignoutPort, ui: SignoutUi, clear: () => void, clock: Clock): UnlinkCurrent {
  return async (login) => {
    const item = { idp: login.idp, subject: login.subject, bound_auth_time: login.bound_auth_time, idempotency_key: newIdempotencyKey(clock) };
    const result = await runUnlinkCurrent({ ...port, confirmedDiscards: [], ...ui }, item);
    if (result.kind === "kept" || result.kind === "unavailable") clear();
    return result;
  };
}

type SignoutEntry = { begin: (discards: string[]) => void; discardable: () => Promise<string[]>; unlinkCurrent: UnlinkCurrent };

const SignoutContext = createContext<SignoutEntry | null>(null);

// R14 のサインアウト。送っていない操作が無ければすぐサインアウトする。あれば、サインアウトで破棄され戻せないので、
// 確認のダイアログにその数を出す（fewer-actions.md の「確認の一覧」31）
function SignoutAction({ entry, online }: { entry: SignoutEntry; online: boolean }) {
  const { t } = useI18n();
  const [discards, setDiscards] = useState<string[] | null>(null);
  const open = () => void entry.discardable().then((found) => (found.length === 0 ? entry.begin([]) : setDiscards(found)), () => entry.begin([]));
  return (
    <section data-part="signout">
      <Button needsConnection={!online} onClick={open}>
        {t("signout.action")}
      </Button>
      <ConfirmDialog
        reason="lost"
        open={discards !== null}
        title={t("signout.confirmTitle")}
        body={t("signout.confirmBody", { count: discards?.length ?? 0 })}
        confirmLabel={t("signout.action")}
        onConfirm={() => {
          if (discards !== null) entry.begin(discards);
          setDiscards(null);
        }}
        onClose={() => setDiscards(null)}
      />
    </section>
  );
}

function SignoutStatus({ view, reload }: { view: SignoutView; reload: () => void }) {
  const { t } = useI18n();
  const { retry } = view;
  return (
    <section data-state="signing_out" role="status">
      <p>{t(view.message ?? "signout.running")}</p>
      {retry !== null ? <Button onClick={() => void retry()}>{t("common.retry")}</Button> : null}
      {retry === null && view.message === "signout.failed" ? <Button onClick={reload}>{t("common.retry")}</Button> : null}
    </section>
  );
}

// サインアウトを終えた後のサインインのページ。完了の告知と、IdP の側のサインアウトの案内を出す
function SignedOut({ notices, idps, onSignin, online }: { notices: readonly SignoutNotice[]; idps: ReadyState["idps"]; onSignin: (idp: ReadyState["idps"][number]) => void; online: boolean }) {
  const { t } = useI18n();
  return (
    <SigninScreen idps={idps} offline={!online} onSignin={onSignin}>
      {notices.map((n) => (
        <p key={n.key} role="alert" data-part="signout-notice">
          {t(n.key, n.reason === undefined ? {} : { reason: t(n.reason) })}
        </p>
      ))}
      <p className="nd-note">{t("signout.idpHint")}</p>
    </SigninScreen>
  );
}

// 初めて見るログインの案内（#720）。選んだ後に起動が返した次の状態へ移る
function FirstSignin({ deps, state, online }: { deps: AppDeps; state: Extract<BootState, { kind: "first_signin" }>; online: boolean }) {
  const [next, setNext] = useState<BootState | null>(null);
  const [busy, setBusy] = useState(false);
  if (next !== null) return <Content deps={deps} state={next} />;
  const choose = (pick: () => Promise<BootState>) => {
    setBusy(true);
    void pick().then(setNext, deps.reload);
  };
  return <FirstSigninScreen offline={!online} busy={busy} onStart={() => choose(state.start)} onBack={() => choose(state.back)} />;
}

// サインインのページ。起動の状態にある告知（確定できなかった・IdP の側の誤り・移ってきた）とやり直しだけを出す
function Signin({ state, online }: { state: Extract<BootState, { kind: "signin" }>; online: boolean }) {
  const { t } = useI18n();
  return (
    <SigninScreen
      idps={state.idps}
      offline={!online}
      moved={state.moved === true}
      onSignin={(idp) => void state.signin(idp)}
      {...(state.restart === undefined ? {} : { onRestart: () => void state.restart?.() })}
    >
      {state.failed ? <p role="alert">{t("signin.failed")}</p> : null}
      {state.idpError === undefined ? null : (
        <p role="alert" data-part="idp-error">
          {t(IDP_ERROR_KEYS[state.idpError])}
        </p>
      )}
    </SigninScreen>
  );
}

// ルートマップのほかのページは、読み込み直して起動からやり直す
function Reloaded() {
  useEffect(() => window.location.reload(), []);
  return <Loading />;
}

function SignedOutHelpPage() {
  const { t } = useI18n();
  const { documentId } = useParams();
  return (
    <main id="main" className="nd-help-page" tabIndex={-1}>
      <ErrorBoundary resetKeys={[documentId]} fallback={() => <ErrorNotice code="unavailable" onRetry={() => window.location.reload()} />}>
        <Suspense fallback={<Loading />}>
          <HelpScreen
            documentId={documentId}
            exit={
              <a className="nd-button" href={routePath("R2")}>
                {t("help.backToSignin")}
              </a>
            }
          />
        </Suspense>
      </ErrorBoundary>
    </main>
  );
}

// サインインしていない人のヘルプ（docs/nd-factory/help.md の「URL」）。枠の無い 1 枚のページで、API を呼ばない
function SignedOutHelp() {
  const [router] = useState(() =>
    createBrowserRouter([
      { path: routePath("R30"), element: <SignedOutHelpPage /> },
      { path: "*", element: <Reloaded /> },
    ]),
  );
  return <RouterProvider router={router} />;
}

/** 使える状態にならず、ヘルプだけを読める起動の状態 */
const HELP_ONLY: ReadonlySet<BootState["kind"]> = new Set<BootState["kind"]>(["config_unavailable", "login_waiting", "signin", "restore_unavailable"]);

// サインアウトを進める部品。サインアウトの途中か、使える状態のときだけある
function signoutPortOf(state: BootState) {
  return state.kind === "signing_out" ? state.port : state.kind === "ready" ? state.signout : undefined;
}

function Content({ deps, state }: { deps: AppDeps; state: BootState }) {
  const online = useOnline(deps.connectivity);
  const { t } = useI18n();
  const [view, setView] = useState<SignoutView>(IDLE);
  const [ended, setEnded] = useState(false);
  const started = useRef(false);
  const ui = useMemo(() => signoutUiOf(setView, deps.reload), [deps.reload]);
  const port = signoutPortOf(state);
  const begin = useCallback(
    (discards: string[]) => {
      if (port === undefined || started.current) return;
      started.current = true;
      void runSignout({ ...port, confirmedDiscards: discards, ...ui }).then((result) => {
        if (result?.kind === "kept") setView({ ...IDLE, kept: result.messages });
      });
    },
    [port, ui],
  );
  // 起動のときの再開と、専用の戻り先（/signed-out）
  useEffect(() => {
    if (state.kind === "signing_out") begin([]);
  }, [state.kind, begin]);
  useEffect(() => deps.signedOut?.watch(() => setEnded(true)), [deps.signedOut]);
  const entry = useMemo(
    (): SignoutEntry | null =>
      port === undefined
        ? null
        : { begin, discardable: port.discardable, unlinkCurrent: unlinkCurrentOf(port, ui, () => setView((v) => (v.leaving ? v : IDLE)), deps.clock ?? createClock()) },
    [port, begin, ui, deps.clock],
  );

  if (view.notices !== null && (state.kind === "signing_out" || state.kind === "ready")) {
    const onSignin = state.kind === "signing_out" ? state.signin : state.relogin;
    return <SignedOut notices={view.notices} idps={state.idps} onSignin={(idp) => void onSignin(idp)} online={online} />;
  }
  if (view.kept !== null) {
    return (
      <section data-state="unlink_kept">
        {view.kept.map((key) => (
          <p key={key} role="status">
            {t(key)}
          </p>
        ))}
        <Button onClick={deps.reload}>{t("signout.continue")}</Button>
      </section>
    );
  }
  if (view.leaving || state.kind === "signing_out") return <SignoutStatus view={view} reload={deps.reload} />;
  // ほかのタブがサインアウトを始めた。利用者のデータをフロントから外す
  if (ended && state.kind === "ready") return <p data-state="signed_out_elsewhere">{t("signout.ended")}</p>;
  return <BootScreen deps={deps} state={state} online={online} entry={entry} message={view.message} />;
}

// 起動の状態ごとのページ。サインアウトの途中と後のページは、呼ぶ側（Content）が先に出す
function BootScreen({ deps, state, online, entry, message }: { deps: AppDeps; state: Exclude<BootState, { kind: "signing_out" }>; online: boolean; entry: SignoutEntry | null; message: SignoutView["message"] }) {
  const { t } = useI18n();
  if (HELP_ONLY.has(state.kind) && matchPath(routePath("R30"), window.location.pathname) !== null) return <SignedOutHelp />;
  switch (state.kind) {
    case "config_unavailable":
      return <ErrorNotice code="config_unavailable" onRetry={deps.reload} />;
    case "login_waiting":
      return <p data-state="login_waiting">{t("boot.loginWaiting")}</p>;
    case "signin":
      return <Signin state={state} online={online} />;
    case "first_signin":
      return <FirstSignin deps={deps} state={state} online={online} />;
    case "restore_unavailable":
      return <ErrorNotice code="unavailable" onRetry={deps.reload} />;
    case "returning": {
      const { retry } = state;
      if (state.error === undefined) return <p data-state="returning">{t("boot.returning")}</p>;
      return <ErrorNotice code={state.error} onRetry={retry && (() => void retry())} />;
    }
    case "ready":
      return (
        <SignoutContext value={entry}>
          {message === null ? null : (
            <p className="nd-note" role="status">
              {t(message)}
            </p>
          )}
          <Ready deps={deps} state={state} />
        </SignoutContext>
      );
  }
}

// フロントの言語と時刻帯は、アカウントの設定を先にし、無ければブラウザーの値にする（web-foundation.md の「国際化」）。
// ブラウザーが知らない時刻帯の名前は使わない
function withSettings(base: I18n, locale: DisplaySettings["locale"] | undefined, timeZone: string | undefined): I18n {
  const known = (zone: string) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  };
  return createI18n(locale ?? base.locale, timeZone !== undefined && known(timeZone) ? timeZone : base.timeZone, base.now);
}

export function App({ deps, state }: { deps: AppDeps; state: BootState }) {
  const [i18n, setI18n] = useState(() => {
    // ダミーの利用者は見本の値なので、起動の時点ではブラウザーの言語と時刻帯のままにする
    if (deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok") return deps.i18n;
    return withSettings(deps.i18n, state.self.user.locale, state.self.user.time_zone);
  });
  // アカウントの設定の言語が決まったら端末に残す（起動で読んだ設定と、R14 で保存した設定）。ブラウザーの言語は残さない
  const ownLocale = deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok" ? undefined : state.self.user.locale;
  const { saveLocale } = deps;
  useEffect(() => {
    if (ownLocale !== undefined) saveLocale?.(ownLocale);
  }, [ownLocale, saveLocale]);
  // 対話の言語は音声入力の認識に使う。ダミーの利用者と読めていないときは、表示の言語にする
  const [conversationLanguage, setConversationLanguage] = useState(() =>
    deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok" ? null : (state.self.user.conversation_language ?? null),
  );
  const apply = useCallback(
    ({ locale, timeZone, conversationLanguage: language }: DisplaySettings) => {
      saveLocale?.(locale);
      setI18n((now) => withSettings(now, locale, timeZone));
      if (language !== undefined) setConversationLanguage(language);
    },
    [saveLocale],
  );
  // アカウントの設定の配色テーマを、端末に控えたテーマより先にする（別の端末で選んだテーマも出す）。ダミーの利用者は見本の値なので合わせない
  const ownTheme = deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok" ? undefined : state.self.user.color_theme;
  useEffect(() => {
    if (ownTheme !== undefined) showTheme(ownTheme);
  }, [ownTheme]);
  const { appUpdate } = deps;
  const [stale, setStale] = useState(false);
  useEffect(() => appUpdate?.watch(() => setStale(true)), [appUpdate]);
  useKeptScroll();
  useEffect(() => {
    document.documentElement.lang = i18n.locale;
  }, [i18n.locale]);
  return (
    <I18nContext value={i18n}>
      <ConversationLanguageContext value={conversationLanguage}>
        <SettingsContext value={apply}>
          <StaleContext value={stale ? (appUpdate ?? null) : null}>
            <Content deps={deps} state={state} />
          </StaleContext>
        </SettingsContext>
      </ConversationLanguageContext>
    </I18nContext>
  );
}

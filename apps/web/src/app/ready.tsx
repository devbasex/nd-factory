import { type ReactNode, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { RouterProvider } from "react-router";
import { type SaasAdmin, SaasAdminContext } from "../screens/admin/saas-admin.ts";
import { connectorsOn, customConnectorsOn } from "@nd-factory/contracts/connectors";
import { MFA_REQUEST_NOTICE } from "@nd-factory/contracts/rows/notices";
import { createClock } from "@nd-factory/core/clock";
import type { RouteId } from "../routes/route-table.ts";
import { createAppRouter } from "../routes/router.tsx";
import { type NewSessionDraft, NewSessionDraftContext } from "../screens/local/new-session-dialog.tsx";
import { NO_FEED, SessionFeedContext } from "../screens/local/session-feed.ts";
import { SessionMarksContext, useSessionMarks } from "../screens/local/session-marks.ts";
import type { ListMode } from "../screens/local/session-nav.tsx";
import { useSidePane } from "../screens/frame/side-pane.ts";
import { useProjectsEntry } from "../screens/frame/projects-entry.ts";
import { useSelectedTeam } from "../screens/frame/selected-team.ts";
import { type WatchedMachines, WatchMachineContext, withWatched } from "../screens/shared/machine-messages.tsx";
import { ChangeMarksContext, ChangeMarksReader, createChangeMarks } from "../screens/shared/change-marks.ts";
import type { PhoneAsk } from "../screens/shared/phone-check-state.ts";
import { useDestinationDevice } from "../screens/shared/push-subscription.ts";
import { SetupContext, useSetupState } from "../screens/setup/setup-feed.ts";
import { AllowedDomainsContext } from "../ui/external-link.ts";
import { createSystemMessageHistory, SystemMessageHistoryContext } from "../ui/system-message-history.ts";
import { createSystemMessages, SystemMessagesContext } from "../ui/system-messages.ts";
import { useKeptState } from "../sw/kept-state.ts";
import { useAllowedDomains } from "./allowed-domains.ts";
import { FeatureFlagsContext, useFeatureFlags } from "./feature-flags.ts";
import { OpenedDeviceProvider, useOpenedDevice } from "./opened-device.tsx";
import { frameClientOf, routeClientOf } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import { AllowFailedContext } from "./frame-banner.tsx";
import { FrameChoiceContext, ProjectsEntryContext } from "./frame-choice.ts";
import { FrameSourceContext, useFrameData } from "./frame-data.ts";
import { FrameFailed } from "./guarded-screen.tsx";
import { GuideWording } from "./guide-wording.tsx";
import { MovedRoute } from "./moved-route.tsx";
import { MfaProvider } from "./mfa-provider.tsx";
import { useNoticePage } from "./notice-page.tsx";
import { ProblemReport } from "./problem-report.tsx";
import { ChromePresence, ContextExtension, PhoneCheckPage, SessionCleanupProvider, SessionFeedReader, StatusSourceProvider, TerminalKeeper, ThemeSaver } from "./resident-parts.tsx";
import { SaasLeftContext } from "./saas-left.ts";
import { FRAMELESS, Screen } from "./screen.tsx";
import { GuideModeContext, LinkContext } from "./settings-context.ts";
import { useOnline } from "./use-online.ts";
import { WatchedContext } from "./watched-machines.ts";

/** 今のページと、移るたびに変わる場所の鍵 */
function useRoutePlace(router: ReturnType<typeof createAppRouter>) {
  const routeId = useSyncExternalStore(
    (listener) => router.subscribe(listener),
    () => router.state.matches.at(-1)?.route.id,
  );
  const location = useSyncExternalStore(
    (listener) => router.subscribe(listener),
    () => router.state.location.key,
  );
  return { routeId, location };
}

const isPhoneCheckAsked = ({ state: { location } }: ReturnType<typeof createAppRouter>): boolean => `${location.pathname}${location.search}` === MFA_REQUEST_NOTICE.path;

/** 確かめのページを出すきっかけ。通知から新しく開いたときは、URL の印で知る。読み直しでまた出さないよう、印は消す */
function usePhoneAsk(router: ReturnType<typeof createAppRouter>) {
  const asks = useState<PhoneAsk | null>(() => (isPhoneCheckAsked(router) ? { by: "pressed" } : null));
  useEffect(() => {
    if (isPhoneCheckAsked(router)) void router.navigate("/", { replace: true });
  }, [router]);
  return asks;
}

/** SaaS オーナーかは、起動が読んだ users.get で決める。自分を外したら区分を消す */
function SaasOwnerProvider({ self, children }: { self: ReadyState["self"]; children: ReactNode }) {
  const [saas, setSaas] = useState(() => ({ environment: self.kind === "ok" ? (self.user.saas_admin ?? null) : null, left: false }));
  const saasAdmin = useMemo((): SaasAdmin | null => (saas.environment === null ? null : { environmentKind: saas.environment.environment_kind, leave: () => setSaas({ environment: null, left: true }) }), [saas.environment]);
  const saasLeft = useMemo(() => ({ left: saas.left }), [saas.left]);
  return (
    <SaasAdminContext value={saasAdmin}>
      <SaasLeftContext value={saasLeft}>{children}</SaasLeftContext>
    </SaasAdminContext>
  );
}

/** 会話を開いた PC を、ページを移っても覚えておく */
function WatchedMachinesProvider({ children }: { children: ReactNode }) {
  const [watched, setWatched] = useState<WatchedMachines>(new Map());
  const watch = useCallback((machineId: string, saysOffline: boolean) => setWatched((before) => withWatched(before, machineId, saysOffline)), []);
  return (
    <WatchMachineContext value={watch}>
      <WatchedContext value={watched}>{children}</WatchedContext>
    </WatchMachineContext>
  );
}

export function Ready({ deps, state }: { deps: AppDeps; state: ReadyState }) {
  const [router] = useState(() =>
    createAppRouter((route) => <Screen route={route} deps={deps} state={state} />, <FrameFailed reload={deps.reload} />, undefined, <MovedRoute />, <ProblemReport deps={deps} state={state} />),
  );
  const [frameClient] = useState(() => frameClientOf(deps.sender(state.api)));
  const online = useOnline(deps.connectivity);
  const { routeId, location } = useRoutePlace(router);
  const frameless = FRAMELESS.has(routeId);
  const frameSource = useFrameData(frameClient, frameless, online);
  const [projectsClient] = useState(() => routeClientOf("R27", deps.sender(state.api)));
  const projectsEntry = useProjectsEntry(projectsClient, frameSource.teams, frameSource.projects, online);
  const [clock] = useState(() => deps.clock ?? createClock());
  const [linkClient] = useState(() => routeClientOf("R2", deps.sender(state.api)));
  const allowed = useAllowedDomains(linkClient, frameless, online, clock);
  // 接続専用のページ（R29）と Google につなぐページ（R31）は端末のデータを使わない。開くと、見られる範囲をそろえるために枠の一覧を読む
  const opened = useOpenedDevice(routeId === "R29" || routeId === "R31" ? undefined : deps.offlineData, state.api);
  const { device, deviceOpening } = opened;
  const [feed, setFeed] = useState(NO_FEED);
  const [mode, setMode] = useKeptState<ListMode>("list-mode", "state");
  const [teamId, setTeam] = useSelectedTeam(device?.screen ?? null);
  const marks = useSessionMarks(device?.screen ?? null);
  const flags = useFeatureFlags(linkClient, device?.screen ?? null, frameless, online);
  const [changeMarks] = useState(() => createChangeMarks({ client: linkClient, clock, online: () => deps.connectivity.online() }));
  const [history] = useState(() => createSystemMessageHistory(clock));
  const [systemMessages] = useState(() => createSystemMessages(undefined, history.record));
  const [phoneAsk, askPhone] = usePhoneAsk(router);
  useNoticePage({ deps, state, feed, route: routeId as RouteId | undefined, go: (to) => void router.navigate(to), messages: systemMessages, askPhone });
  const [targetsClient] = useState(() => routeClientOf("R14", deps.sender(state.api)));
  useDestinationDevice(targetsClient, !frameless && online);
  const side = useSidePane();
  const newSessionDraft = useState<NewSessionDraft | null>(null);
  const choice = useMemo(() => ({ mode, setMode, teamId, setTeam, side }), [mode, teamId, setTeam, side]);
  const [linkLogin] = useState(() => deps.linkLogin ?? deps.linkLoginOf?.(state.api, state.linkReturn));
  useEffect(() => history.attach(device?.screen ?? null, deviceOpening), [history, device, deviceOpening]);
  const [setupClient] = useState(() => routeClientOf("R18", deps.sender(state.api)));
  const guideOn = flags.get("guide.beginner_mode") === true;
  const { mode: guideMode } = useContext(GuideModeContext);
  const setup = useSetupState({
    client: setupClient,
    device: device?.screen ?? null,
    deviceOpening,
    online,
    feed,
    teams: frameSource.teams,
    onSetup: routeId === "R18",
    location,
    beginner: guideOn && guideMode === "beginner",
    githubSignIn: state.self.kind === "ok" && state.self.user.github_signin === true,
    startOn: flags.get("first_guide") === true,
  });
  return (
    <GuideWording on={guideOn}>
      <ChangeMarksContext value={changeMarks}>
        <ChangeMarksReader isOn={!frameless && flags.get("change_marks") === true} online={online} />
        <OpenedDeviceProvider value={opened}>
          <FrameSourceContext value={frameSource}>
            <ProjectsEntryContext value={projectsEntry}>
              <LinkContext value={linkLogin}>
                {frameless ? null : <SessionFeedReader deps={deps} state={state} source={frameSource} online={online} followsMoves={flags.get("session_move") === true} hasConnectors={connectorsOn(flags).length > 0 || customConnectorsOn(flags)} onFeed={setFeed} />}
                <SessionFeedContext value={feed}>
                  <SetupContext value={setup}>
                    <FrameChoiceContext value={choice}>
                      <AllowedDomainsContext value={allowed.value}>
                        <AllowFailedContext value={allowed}>
                          <SessionCleanupProvider deps={deps} state={state}>
                            <ThemeSaver deps={deps} state={state}>
                              <SessionMarksContext value={marks}>
                                <FeatureFlagsContext value={flags}>
                                  <SaasOwnerProvider self={state.self}>
                                    <SystemMessagesContext value={systemMessages}>
                                      <SystemMessageHistoryContext value={history}>
                                        <ContextExtension deps={deps} state={state} />
                                        {frameless || flags.get("mfa") !== true || flags.get("mfa_phone") !== true ? null : <PhoneCheckPage deps={deps} state={state} online={online} ask={phoneAsk} />}
                                        {frameless ? null : <TerminalKeeper deps={deps} state={state} online={online} />}
                                        {frameless || flags.get("local_browser") !== true ? null : <ChromePresence deps={deps} state={state} />}
                                        <WatchedMachinesProvider>
                                          <NewSessionDraftContext value={newSessionDraft}>
                                            <StatusSourceProvider deps={deps} state={state} online={online}>
                                              <MfaProvider deps={deps} state={state} online={online} isOn={!frameless && flags.get("mfa") === true}>
                                                <RouterProvider router={router} />
                                              </MfaProvider>
                                            </StatusSourceProvider>
                                          </NewSessionDraftContext>
                                        </WatchedMachinesProvider>
                                      </SystemMessageHistoryContext>
                                    </SystemMessagesContext>
                                  </SaasOwnerProvider>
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
        </OpenedDeviceProvider>
      </ChangeMarksContext>
    </GuideWording>
  );
}

import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { RouterProvider } from "react-router";
import { type SaasAdmin, SaasAdminContext } from "../screens/admin/saas-admin.ts";
import { connectorsOn, customConnectorsOn } from "@nd-factory/contracts/connectors";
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
import { SetupContext, useSetupState } from "../screens/setup/setup-feed.ts";
import { AllowedDomainsContext } from "../ui/external-link.ts";
import { createSystemMessageHistory, SystemMessageHistoryContext } from "../ui/system-message-history.ts";
import { createSystemMessages, SystemMessagesContext } from "../ui/system-messages.ts";
import { useKeptState } from "../sw/kept-state.ts";
import { useAllowedDomains } from "./allowed-domains.ts";
import { FeatureFlagsContext, useFeatureFlags } from "./feature-flags.ts";
import { type DeviceProblem, keepOpening } from "./device-problem.tsx";
import type { DeviceView } from "./device-view.ts";
import { frameClientOf, routeClientOf } from "./operations.ts";
import type { AppDeps, ReadyState } from "./app-deps.ts";
import { DeviceContext, DeviceOpeningContext, DeviceProblemContext } from "./device-context.ts";
import { AllowFailedContext } from "./frame-banner.tsx";
import { FrameChoiceContext, ProjectsEntryContext } from "./frame-choice.ts";
import { FrameSourceContext, useFrameData } from "./frame-data.ts";
import { FrameFailed } from "./guarded-screen.tsx";
import { GuideWording } from "./guide-wording.tsx";
import { MovedRoute } from "./moved-route.tsx";
import { useNoticePage } from "./notice-page.tsx";
import { ProblemReport } from "./problem-report.tsx";
import { ChromePresence, ContextExtension, SessionCleanupProvider, SessionFeedReader, StatusSourceProvider, TerminalKeeper, ThemeSaver } from "./resident-parts.tsx";
import { SaasLeftContext } from "./saas-left.ts";
import { FRAMELESS, Screen } from "./screen.tsx";
import { GuideModeContext, LinkContext } from "./settings-context.ts";
import { useOnline } from "./use-online.ts";
import { WatchedContext } from "./watched-machines.ts";

export function Ready({ deps, state }: { deps: AppDeps; state: ReadyState }) {
  const [router] = useState(() =>
    createAppRouter((route) => <Screen route={route} deps={deps} state={state} />, <FrameFailed reload={deps.reload} />, undefined, <MovedRoute />, <ProblemReport deps={deps} state={state} />),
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
  const [changeMarks] = useState(() => createChangeMarks({ client: linkClient, clock, online: () => deps.connectivity.online() }));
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
  });
  return (
    <GuideWording on={guideOn}>
    <ChangeMarksContext value={changeMarks}>
    <ChangeMarksReader isOn={!frameless && flags.get("change_marks") === true} online={online} />
    <DeviceContext value={device}>
      <DeviceOpeningContext value={deviceOpening}>
        <DeviceProblemContext value={deviceProblem}>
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
                              <SaasAdminContext value={saasAdmin}>
                                <SaasLeftContext value={saasLeft}>
                                  <SystemMessagesContext value={systemMessages}>
                                  <SystemMessageHistoryContext value={history}>
                                    <ContextExtension deps={deps} state={state} />
                                    {frameless ? null : <TerminalKeeper deps={deps} state={state} online={online} />}
                                    {frameless || flags.get("local_browser") !== true ? null : <ChromePresence deps={deps} state={state} />}
                                    <WatchMachineContext value={watch}>
                                      <WatchedContext value={watched}>
                                        <NewSessionDraftContext value={newSessionDraft}>
                                          <StatusSourceProvider deps={deps} state={state} online={online}>
                                            <RouterProvider router={router} />
                                          </StatusSourceProvider>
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
    </ChangeMarksContext>
    </GuideWording>
  );
}

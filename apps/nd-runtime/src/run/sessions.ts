import { isFeatureFlagName } from "@nd-factory/contracts/feature-flags";
import type { StartLimit, StartLimitCode } from "@nd-factory/contracts/rows/local";
import type { CommandRunner } from "../command.ts";
import type { CollectorContext } from "../collect.ts";
import { createDockerEngine } from "../docker-engine.ts";
import type { FeatureFlagHolder } from "../feature-flags.ts";
import { createGuideModeHolder } from "../guide-mode.ts";
import { RUNTIME_CONTAINER, type RuntimeContainer } from "../runtime-container.ts";
import { DEVICE_JOBS, type DeviceJobs } from "../ndf-auths.ts";
import { createNdfSettingsDelivery } from "../ndf-setting-changes.ts";
import { readPcSettings, sessionSettingsReceiver } from "../ndf-settings.ts";
import { isMachineStopped } from "../pc-stops.ts";
import type { SessionPlace } from "../session-approvals.ts";
import { createSessionJobs, delegateJobs, partJobs } from "../session-jobs.ts";
import { createSessionLinks } from "../session-links.ts";
import { createCarryAsks } from "../session-carry-asks.ts";
import { createCarryOmittedStore } from "../session-carry-omitted.ts";
import { createCarryReceiver } from "../session-carry-receiver.ts";
import { createCarryMaker } from "../session-carry-sender.ts";
import { type CarryWork, createCarryWork } from "../session-carry-work.ts";
import { createCloudTokenKeeper } from "../session-cloud-tokens.ts";
import { createConnectorProofKeeper } from "../session-connector-proofs.ts";
import { createMissionTokenKeeper } from "../session-mission-tokens.ts";
import { type SessionManager, sessionNames } from "../session-containers.ts";
import { createSessionManager } from "../session-manager.ts";
import { createSessionGenerations } from "../session-generations.ts";
import { createHandoffReceiver, createRelayFileReader } from "../session-handoffs.ts";
import { createSecretReceiver } from "../session-secrets.ts";
import { maskedRunner } from "../session-shell.ts";
import { createStatusReads, type SharedRead } from "../session-status.ts";
import { createWorkspaceSizes } from "../workspace-sizes.ts";
import type { RunBase } from "./base.ts";

// セッションのコンテナと、始める途中のセッションへ渡すもの（シークレット・クラウドの証明・ミッションの証明・引継ぎ文書・PC の設定）の受け取り手

export type Sessions = ReturnType<typeof createSessions>;

export type SessionsDeps = {
  readonly docker: CommandRunner;
  readonly collector: CollectorContext;
  readonly runtimeContainer: RuntimeContainer;
  readonly containersAllowed: () => boolean;
  readonly featureFlags: FeatureFlagHolder;
  /** ストレージが停止の段階にあり、新しいセッションと再開を断るか */
  readonly startsStopped: () => boolean;
  /** ストレージの上限で始められなかったときの、待てば空くか、待っても通らないか */
  readonly startLimit: (code: StartLimitCode) => Promise<StartLimit | null>;
  readonly beforeSidecar: (sessionId: string) => Promise<void>;
  readonly onSecretsPlaced: (sessionId: string) => void;
  /** 指示でセッションを止めたか消した。連れて止めた検証環境の名前を返す */
  readonly onSessionStopped: (sessionId: string, isRestarting: boolean) => Promise<string | null>;
};

type SessionGenerations = ReturnType<typeof createSessionGenerations>;
/** セッションのコンテナの操作は、係を作った後に作るので、使うときに引く */
type Manager = () => SessionManager;

/** セッションへ渡す証明（クラウド・ミッション・コネクタ）を入れ替える係 */
function createProofKeepers({ initial, keep, now, waker }: RunBase, generations: SessionGenerations, manager: Manager) {
  /** 入れ替えるクラウドの証明の相手か期限が変わり、まだ状態ディレクトリへ書いていない */
  let cloudTokensChanged = false;
  // 入れ替える相手だけを状態ディレクトリへ残し、起こし直しても入れ替えを続ける。証明は残さない
  const cloudTokenKeeper = createCloudTokenKeeper(
    {
      now,
      onDue: () => waker.wake(),
      generationOf: generations.of,
      isStopped: async (sessionId) => {
        const { sessions } = await manager().state();
        return sessions !== undefined && !sessions.some((s) => s.session_id === sessionId && s.state !== "stopped");
      },
      place: async (sessionId, tokens) => await manager().placeCloudTokens(sessionId, tokens),
      onChange: () => {
        cloudTokensChanged = true;
      },
    },
    initial.cloud_tokens ?? [],
  );
  const missionTokenKeeper = createMissionTokenKeeper(
    {
      now,
      onDue: () => waker.wake(),
      generationOf: generations.of,
      place: async (sessionId, token) => await manager().placeMissionToken(sessionId, token),
    },
    initial.mission_token_sessions ?? [],
  );
  const connectorProofKeeper = createConnectorProofKeeper(
    {
      now,
      onDue: () => waker.wake(),
      generationOf: generations.of,
      place: async (sessionId, issued) => await manager().placeConnectorProof(sessionId, issued),
    },
    initial.connector_proof_sessions ?? [],
  );
  keep(() => {
    cloudTokensChanged = false;
    return { cloud_tokens: cloudTokenKeeper.records(), mission_token_sessions: missionTokenKeeper.sessions(), connector_proof_sessions: connectorProofKeeper.sessions(), session_generations: generations.records() };
  });
  return { cloudTokenKeeper, missionTokenKeeper, connectorProofKeeper, cloudTokensChanged: (): boolean => cloudTokensChanged };
}
type ProofKeepers = ReturnType<typeof createProofKeepers>;

/** 別の PC で再開するためのコピーを、作って送る側と受け取る側 */
function createCarryEnds({ deps, dir, log, logger, machineId, now, signal, sleep, status, waker }: RunBase, { docker, featureFlags, startsStopped }: Pick<SessionsDeps, "docker" | "featureFlags" | "startsStopped">, own: { readonly containerOf: (sessionId: string) => string; readonly generationOf: SessionGenerations["of"]; readonly work: () => CarryWork }) {
  // 再開用のコピーを、作って送る側と受け取る側が同じものを使う
  const carryAsks = createCarryAsks(() => waker.wake());
  // eslint-disable-next-line no-restricted-globals -- 期限付きの URL へ暗号文を送り、受け取る。再送の方針は自分で持つ（やり直しは、新しい URL を受け取ってから）
  const carryFetch = deps.fetch ?? fetch;
  /** 引き継がなかったものの一覧（session-carry-omitted.ts） */
  const carryOmitted = { received: createCarryOmittedStore(dir, "received"), left: createCarryOmittedStore(dir, "left") };
  /** 停止の後に、別の PC で再開するためのコピーを作って送る（session-carry-sender.ts） */
  const carries = createCarryMaker({
    dir,
    machineId,
    work: { seal: async (request) => await own.work().seal(request), sweep: async (sessionId) => await own.work().sweep(sessionId) },
    enabled: () => featureFlags.isOn("session_move") && !status.paused && !startsStopped(),
    now,
    sleep: async (ms) => await sleep(ms),
    fetch: carryFetch,
    left: carryOmitted.left,
    asks: carryAsks,
    onSent: (facts) => logger.info("session_carry_sent", facts),
    onProblem: log,
    signal,
  });
  /** 別の PC から移ってきたセッションの、再開用のコピーを受け取る（session-carry-receiver.ts） */
  const arrivals = createCarryReceiver({
    dir,
    docker,
    work: { open: async (request) => await own.work().open(request) },
    containerOf: own.containerOf,
    asks: carryAsks,
    generationOf: own.generationOf,
    omitted: carryOmitted.received,
    enabled: () => featureFlags.isOn("session_move"),
    now,
    sleep: async (ms) => await sleep(ms),
    fetch: carryFetch,
    onReceived: (facts) => logger.info("session_carry_received", facts),
    onProblem: log,
    signal,
  });
  return { carryAsks, carryOmitted, carries, arrivals };
}

/** 証明を頼む相手を、今動いているセッションにそろえる */
function createFollowers(log: RunBase["log"], featureFlags: FeatureFlagHolder, { missionTokenKeeper, connectorProofKeeper }: ProofKeepers, sessionContainers: SessionManager) {
  /** ミッションの証明を頼む相手を、今動いているセッションにそろえる。フィーチャートグルが Off なら、頼むのをやめて消す */
  const followMissions = async (): Promise<void> => {
    if (!featureFlags.isOn("mission_token")) {
      for (const session_id of await missionTokenKeeper.clear()) log("mission_token_not_removed", { session_id });
      return;
    }
    const missions = await sessionContainers.missions();
    // 読んでいる間に切られたら、頼まない
    if (featureFlags.isOn("mission_token")) missionTokenKeeper.follow(missions);
  };
  /** コネクタの証明を頼む相手を、今動いているセッションにそろえる。フィーチャートグルが Off なら、頼むのをやめて消す */
  const followConnectors = async (): Promise<void> => {
    if (!featureFlags.isOn("connectors")) {
      for (const session_id of await connectorProofKeeper.clear()) log("connector_proof_not_removed", { session_id });
      return;
    }
    const { sessions } = await sessionContainers.state();
    // Docker を読めなければ、今の相手のまま続ける。読んでいる間に切られたら、頼まない
    if (sessions !== undefined && featureFlags.isOn("connectors")) connectorProofKeeper.follow(sessions.flatMap((s) => (s.state === "running" ? [s.session_id] : [])));
  };
  return { followMissions, followConnectors };
}

/** セッションの中身を読む仕事と、答えを渡す仕事の口 */
function createSessionWork(signal: RunBase["signal"], { collector, runtimeContainer }: Pick<SessionsDeps, "collector" | "runtimeContainer">, sessionContainers: SessionManager) {
  const maskedRunnerOf = (sessionId: string, command: string): CommandRunner => maskedRunner(sessionContainers.runnerOf(sessionId, command), async () => await sessionContainers.maskOf(sessionId));
  const statuses = createStatusReads();
  const sharedRunnerOf = (sessionId: string, command: string, shared: SharedRead): CommandRunner => statuses.share(sessionId, shared, sessionContainers.runnerOf(sessionId, command), async () => await sessionContainers.maskOf(sessionId));
  // ボリュームは、通り道の開いている間は nd ランタイムのコンテナに、ほかは収集コンテナにある
  const readRelayFile = createRelayFileReader(collector.docker, () => (runtimeContainer.open() ? RUNTIME_CONTAINER : collector.name), signal);
  const localJobs = createSessionJobs({ runnerOf: sessionContainers.runnerOf, maskedRunnerOf, sharedRunnerOf, operate: async (operation) => await runtimeContainer.operate(operation), readRelayFile, signal });
  /** セッションの中身を読む仕事と、答えを渡す仕事。nd ランタイムのコンテナに任せ、動かない間は本体で行う */
  const jobs = delegateJobs(runtimeContainer, localJobs);
  /** デバイスの形のログインを頼む側。コンテナの部分が動いていれば先に試し、最後は本体で行う */
  const loginSides = (): readonly DeviceJobs[] => {
    const part = partJobs(runtimeContainer, DEVICE_JOBS);
    return part === null ? [localJobs] : [part, localJobs];
  };
  /** 再開用のコピーの中身の扱い。同じくコンテナの部分に任せ、動かない間は本体で行う */
  const carryWork: CarryWork = createCarryWork({ part: runtimeContainer, local: localJobs, operate: async (operation) => await runtimeContainer.operate(operation) });
  /** セッションのコンテナの中のプログラムとシェルへのつなぎ。同じくコンテナの部分に任せ、動かない間は本体で行う */
  const links = createSessionLinks(runtimeContainer, localJobs);
  return { jobs, loginSides, carryWork, links };
}

export function createSessions(base: RunBase, deps: SessionsDeps) {
  const { dir, io, initial, log, logger, machineId, now, signal, waker } = base;
  const { docker, collector, runtimeContainer, containersAllowed, featureFlags, startsStopped, startLimit, beforeSidecar, onSecretsPlaced, onSessionStopped } = deps;
  const secretReceiver = createSecretReceiver(() => waker.wake());
  /** 「前のセッションから続ける」で始めるセッションの引継ぎ文書の受け取り（session-handoffs.ts） */
  const handoffReceiver = createHandoffReceiver(() => waker.wake());
  const generations = createSessionGenerations(initial.session_generations ?? []);
  const keepers = createProofKeepers(base, generations, () => sessionContainers);
  const { cloudTokenKeeper, missionTokenKeeper, connectorProofKeeper } = keepers;
  /** PC の設定を、コンテナの NDF へ渡す（ndf-setting-changes.ts） */
  const settingsDelivery = createNdfSettingsDelivery();
  /** 持ち主の進め方。セッションのコンテナへ渡す設定に重ねる（guide-mode.ts） */
  const guideMode = createGuideModeHolder();
  const containerOf = (sessionId: string): string => sessionNames(sessionId, machineId).container;
  const { carryAsks, carryOmitted, carries, arrivals } = createCarryEnds(base, deps, { containerOf, generationOf: generations.of, work: () => carryWork });
  const engine = createDockerEngine(docker);
  const workspaceSizes = createWorkspaceSizes({ dir, engine, now, log, signal });
  const sessionContainers = createSessionManager({
    dir,
    machineId,
    docker,
    operate: runtimeContainer.operate,
    instructionPart: runtimeContainer.instructions,
    jobs: { place_documents: async (params) => await jobs.place_documents(params), renew_cloud_tokens: async (params) => await jobs.renew_cloud_tokens(params) },
    collectorName: collector.name,
    collectorReplaced: runtimeContainer.open,
    bundlePath: collector.bundlePath,
    signal,
    now,
    containersAllowed,
    usesMissionScenarios: () => featureFlags.isOn("mission_scenarios"),
    isScenarioFeatureOn: (name) => isFeatureFlagName(name) && featureFlags.isOn(name),
    usesSettingsSkill: () => featureFlags.isOn("session_settings"),
    usesPlugins: () => featureFlags.isOn("plugins"),
    missionApi: () => (featureFlags.isOn("mission_token") ? initial.api : null),
    holdMissionToken: missionTokenKeeper.hold,
    usesConnectors: () => featureFlags.isOn("connectors"),
    holdConnectorProof: connectorProofKeeper.hold,
    takeConnectorProof: connectorProofKeeper.take,
    receiveSecrets: async (session) => (await secretReceiver.receive(session)).secrets,
    receiveGivenSecrets: secretReceiver.receive,
    onSecretsPlaced,
    receiveCloudTokens: cloudTokenKeeper.receive,
    receiveHandoff: handoffReceiver.receive,
    forgetCloudTokens: cloudTokenKeeper.forget,
    deliverSettings: async (sessionId) => await settingsDelivery.sync(sessionId, sessionSettingsReceiver(collector.docker, containerOf(sessionId), signal), guideMode.settingsFor(await readPcSettings(io.env, io.home))),
    machineStopped: async () => await isMachineStopped(dir),
    onReport: () => waker.wake(),
    onProblem: (reason, facts) => log("session_container_problem", { reason, ...facts }),
    // プロジェクトのイメージに、どのコミットの Dockerfile を使うか（project-images.md の「守り」）
    onProjectDockerfile: (facts) => logger.info("session_project_dockerfile", facts),
    // 増えたときだけ呼ばれるので、間引かずに残す
    onOutOfMemory: (session_id, killed, total) => logger.warn("session_out_of_memory", { session_id, killed, total }),
    onTmpNotCleared: (session_id, left, kilobytes) => logger.warn("session_tmp_not_cleared", { session_id, left, kilobytes }),
    // text は、フロントの準備のページに出すものと同じ。Claude Code の端末の表示の中身は入らない（session.sh の `unstarted`）
    onStartTrouble: (session_id, trouble) => logger.warn("session_start_trouble", { session_id, ...trouble }),
    onInstructionFailed: (session_id, trouble) => logger.warn("session_instruction_failed", { session_id, ...trouble }),
    onStopProgress: (session_id, phase) => logger.info("session_stop_progress", { session_id, phase }),
    startsStopped,
    startLimit,
    beforeSidecar,
    onSessionStopped,
    releaseCarry: carries.release,
    forgetLeft: async (sessionId) => void (await Promise.all([carryOmitted.left.remove(sessionId), workspaceSizes.forget(sessionId)])),
    carryIn: arrivals,
  });
  const { followMissions, followConnectors } = createFollowers(log, featureFlags, keepers, sessionContainers);
  /** 動いているセッションのコンテナ。会話のコンテナの ID は、セッションの ID と同じ */
  const sessionPlaces = async (): Promise<SessionPlace[]> =>
    ((await sessionContainers.state()).sessions ?? []).flatMap((s) => (s.state === "running" ? [{ container_id: s.session_id, run: (command: string) => sessionContainers.runnerOf(s.session_id, command) }] : []));
  /** 一時停止で凍っているセッションの ID。見回りは打たず、最後に読めた値を残す */
  const pausedIds = async (): Promise<ReadonlySet<string>> => new Set(((await sessionContainers.state()).sessions ?? []).flatMap((s) => (s.state === "paused" ? [s.session_id] : [])));
  const { jobs, loginSides, carryWork, links } = createSessionWork(signal, deps, sessionContainers);
  return {
    /** セッションのコンテナを扱う `docker` */
    docker: deps.docker,
    engine,
    workspaceSizes,
    manager: sessionContainers,
    places: sessionPlaces,
    pausedIds,
    isRunning: async (sessionId: string): Promise<boolean> => (await sessionPlaces()).some((place) => place.container_id === sessionId),
    jobs,
    loginSides,
    links,
    /** セッションのコンテナの名前 */
    containerOf,
    generations,
    carries,
    carryAsks,
    carryOmitted,
    arrivals,
    secretReceiver,
    handoffReceiver,
    cloudTokenKeeper,
    missionTokenKeeper,
    followMissions,
    connectorProofKeeper,
    followConnectors,
    cloudTokensChanged: keepers.cloudTokensChanged,
    settingsDelivery,
    guideMode,
  };
}

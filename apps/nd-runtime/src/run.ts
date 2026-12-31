import { join } from "node:path";
import { rm } from "node:fs/promises";
import { newId } from "@nd-factory/core/ids";
import { createClock } from "@nd-factory/core/clock";
import { INTAKE_REASONS } from "./approvals-status.ts";
import { OUTDATED_FILE, readOutdated, readSendTimes, REREGISTER_FLAG_FILE, SEND_WINDOW_MS } from "./client.ts";
import { type CollectorContext, createCollectorContext, createDockerRunner, messageOnce } from "./collect.ts";
import { type CommandRunner, createStreamRunner } from "./command.ts";
import { createIsolatedDockerExec, createIsolatedDockerRunner } from "./docker-config.ts";
import { createFeatureFlagHolder } from "./feature-flags.ts";
import type { Io } from "./io.ts";
import { stopDeletedMachine } from "./deleted-machine.ts";
import { spawnRemoval } from "./detach.ts";
import { readDetachRecord } from "./detach-record.ts";
import { failureNameOf, openLog } from "./logs.ts";
import { SigningError } from "./keystore.ts";
import { RUNNING_NODE } from "./node-switch.ts";
import { isMachineStopped, spawnQuit } from "./pc-stops.ts";
import { createRefusalNotices } from "./refusal-notices.ts";
import { SUB_PROBLEM_REASONS } from "./sub-problems.ts";
import { type RunArea, stepsOf } from "./run/area.ts";
import { createAreas } from "./run/area-files.ts";
import { createApprovals } from "./run/approvals.ts";
import { createBase, exists, isRegistered, type RunBase } from "./run/base.ts";
import { holdReason } from "./run/chunk-holds.ts";
import { createChunks } from "./run/chunks.ts";
import type { RunDeps } from "./run/deps.ts";
import { createDevWatch } from "./run/dev-watch.ts";
import { createHeartbeat } from "./run/heartbeat.ts";
import { createInputs } from "./run/inputs.ts";
import { createLink, EXIT_OUTDATED } from "./run/link.ts";
import { createRefusedRequests } from "./run/refused-requests.ts";
import { createLocalEnvKeeper } from "./run/local-envs.ts";
import { createNotices } from "./run/notices.ts";
import { createPauses } from "./run/pauses.ts";
import { createPolls } from "./run/polls.ts";
import { createQueues } from "./run/queues.ts";
import { createReadings } from "./run/readings.ts";
import { createSessions } from "./run/sessions.ts";
import { PUBLISHED_SESSION_IMAGE, readSessionFiles } from "./session-image.ts";
import { createSnapshot, takePreviousRun } from "./run/snapshot.ts";
import { createStops } from "./run/stops.ts";
import { createStorage } from "./run/storage.ts";
import { createUpdates } from "./run/updates.ts";
import { createWakeSocket } from "./run/wake-socket.ts";
import { createWaker } from "./run/waker.ts";
import { createRuntimeContainer } from "./runtime-container.ts";
import { compareVersions, createRuntimeUpdater, isStartingAfterUpdate } from "./runtime-update.ts";
import { DISCONNECTED_INTERVAL_MS, type DueFlags, nextSend, REQUEST_SPACING_MS, type SendView } from "./schedule.ts";
import { acquireLock, readState, sleep as sleepReal, updateState, withoutHostRecords } from "./state.ts";
import { PAUSE_LOG_FILE, PAUSED_FILE } from "./status.ts";
import { type ReserveKeeper, guardDocker, guardStream } from "./storage-recovery.ts";
import { startsStopped } from "./storage-cleanup.ts";
import { watchFiles } from "./tail.ts";
import { openTerminalShell } from "./terminal-shell.ts";

// `run`: 常駐して、コンテナの中の会話ログを読み、変化があったときだけ、複数の会話のチャンクを 1 本の要求にまとめて送る。
// 何を送るかの選び方は schedule.ts、会話ごとの送信の記録は conversations.ts にある。
// 中身は run/ の下に領域ごとに置き、ここでは組み立てと繰り返しだけを持つ。送るものを足すときは run/areas/ にファイルを置く（run/area.ts）。
// 会話ログは、チャンクの回の頭に収集コンテナへの docker exec を 1 回打って読む（collect.ts）。フロントで選んだ開発コンテナへは、それぞれに 1 回ずつ並べて打つ（dev-container-relay.ts）。PC のシェルで始めた会話は読まない。
// Claude Code の問いが開いていることをハートビートで知らせ、フロントの答えを受け取って hook へ渡し、通ったかを返す（questions.ts）。
// フロントからの文は、作業中ならツールの実行の切れ目で、止まっていればすぐに、hook が会話へ渡す（messages.ts）。
// 会話ログには書かない。共有ディレクトリに書くのは、その答えと文と、収集コンテナの後片付け（消したコンテナのディレクトリだけを消す）だけ

export { nextSend, pickBatch } from "./schedule.ts";
export type { SendView } from "./schedule.ts";
export type { RunDeps } from "./run/deps.ts";

/** 1 回の待ちの上限（ミリ秒。通知を取りこぼしても、これだけたてば状態を見直す） */
const WAIT_CAP_MS = 60_000;
const SEND_WINDOW_MAX = 301;
/** 登録し直しが要る */
const EXIT_REREGISTER = 3;
/** 1 周の間に壁時計がこれより動いたら、PC がスリープしていたか、時計が直されたとみる（ハートビートの間隔の 3 倍） */
const CLOCK_JUMP_MS = 180_000;

/**
 * 起動の段階。lock はロックを取る、state は状態を読む、version は版の不足を見る、base は端末キーの読み手とログを用意する、
 * container は nd ランタイムのコンテナを用意する、update は更新の印を読む、areas は残りの領域を作る
 */
type StartStep = "lock" | "state" | "version" | "base" | "container" | "update" | "areas";
type EnterStep = (step: StartStep) => void;

/** 更新で入れ替えた版が起動の途中で落ちたことを残す。それ以外の起動の失敗は書かない（常駐サービスが起こし直すたびに増え、ほかの行を押し出す） */
async function noteStartFailure(dir: string, deps: RunDeps, step: StartStep, error: string): Promise<void> {
  if (!(await isStartingAfterUpdate(dir, deps.version))) return;
  (deps.logger ?? openLog(dir, deps.nowMs ?? createClock().epochMs)).error("run_start_failed", { version: deps.version, step, error });
}

/** 終了コード: 0 正常・1 手元で直せる失敗・3 登録し直しが要る・4 更新が要る・5 新しい版に入れ替えたので起こし直す */
export async function runCommand(dir: string, io: Io, deps: RunDeps): Promise<number> {
  let release: () => Promise<void>;
  try {
    release = await acquireLock(dir);
  } catch (error) {
    await noteStartFailure(dir, deps, "lock", failureNameOf(error));
    io.err("別の nd ランタイムが動いています");
    return 1;
  }
  try {
    return await runLocked(dir, io, deps);
  } finally {
    await release();
  }
}

/**
 * 起動のときの版の様子。登録し直しが要る印があれば、何も送らずに終わる（stop）。版が足りず、新しい版を確かめられない（updatable でない）ときも同じ
 * （常駐サービスに起こし直させないため）。版が足りていれば、前に受けた版の不足の印を消す
 */
async function startupOf(dir: string, version: string, updatable: boolean): Promise<"stop" | "too_old" | "current"> {
  if (await exists(join(dir, REREGISTER_FLAG_FILE))) return "stop";
  const outdated = await readOutdated(dir);
  const tooOld = outdated !== null && compareVersions(version, outdated) < 0;
  if (tooOld && !updatable) return "stop";
  if (outdated !== null && !tooOld) {
    await rm(join(dir, OUTDATED_FILE), { force: true });
  }
  return tooOld ? "too_old" : "current";
}

/** 壁時計が前の周から動いた長さが大きいときだけ、その長さを返す。スリープから戻ったか、時計が直されたとみる */
function createClockWatch(): (at: number) => number | null {
  let lastTurnAtMs: number | null = null;
  return (at) => {
    const moved = lastTurnAtMs === null ? 0 : at - lastTurnAtMs;
    lastTurnAtMs = at;
    return Math.abs(moved) <= CLOCK_JUMP_MS ? null : moved;
  };
}

/** 登録を解除された PC を止める。領域を作る前（起き直したとき）にも、終わった後にも使う */
async function stopIfDeleted(dir: string, io: Io, deps: RunDeps, isNew: boolean): Promise<void> {
  const state = await readState(dir);
  if (state?.machine_state !== "deleted" || state.machine_id === undefined) return;
  const collector = deps.collector ?? createCollectorContext(createDockerRunner(), io.env, join(dir, "nd-runtime.mjs"));
  await stopDeletedMachine(
    {
      dir,
      machineId: state.machine_id,
      collectorName: collector.name,
      docker: sessionDockerOf(dir, io, deps, collector),
      reserveReady: async () => false,
      out: () => undefined,
      now: deps.nowMs ?? createClock().epochMs,
      wait: deps.sleep ?? sleepReal,
      ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    },
    isNew ? deps.osNotice : undefined,
  );
}

const sessionDockerOf = (dir: string, io: Io, deps: RunDeps, collector: CollectorContext): CommandRunner => deps.sessionDocker ?? (deps.collector === undefined ? createIsolatedDockerRunner(dir, io.env, io.home) : collector.docker);

async function runLocked(dir: string, io: Io, deps: RunDeps): Promise<number> {
  // 切り離しの残りを消している途中で PC が落ちた。続きを起こして終わる
  if ((await readDetachRecord(dir))?.stage === "removing") {
    (deps.startRemoval ?? spawnRemoval)(io);
    return 0;
  }
  let step: StartStep = "state";
  const started = await start(dir, io, deps, (next) => {
    step = next;
  }).catch(async (error: unknown) => {
    await noteStartFailure(dir, deps, step, failureNameOf(error));
    throw error;
  });
  if (typeof started === "number") {
    await stopIfDeleted(dir, io, deps, false);
    return started;
  }
  const code = await repeat(started.run, started.startup, started.updatable);
  if (code === EXIT_REREGISTER) await stopIfDeleted(dir, io, deps, true);
  return code;
}

/** 起動する。動かさずに終わるときは終了コードを返す */
async function start(dir: string, io: Io, deps: RunDeps, enter: EnterStep) {
  // 書き換えるのは、状態を持つ `run` だけにする（`install` が書くと、差し替え中の token を古い値で戻しうる）
  const initial = await updateState(dir, withoutHostRecords);
  if (!isRegistered(initial)) {
    await noteStartFailure(dir, deps, "state", "not_registered");
    io.err("登録を終えていません。先に register を実行してください");
    return 1;
  }

  // 配布キーを固定していなければ、新しい版を確かめられない
  const updatable = initial.response_trust !== undefined;
  enter("version");
  const startup = await startupOf(dir, deps.version, updatable);
  if (startup === "stop") return 0;

  enter("base");
  const base = createBase(dir, io, deps, initial);
  return { run: await assemble(base, enter), startup, updatable };
}

type Run = Awaited<ReturnType<typeof assemble>>;

/** 領域を作り、つなぐ。前の領域は後の領域を関数で受け、呼ばれたときに引く */
async function assemble(base: RunBase, enter: EnterStep) {
  enter("container");
  const { ctx, deps, dir, io, log, logger, machineId, now, signal, sleep, waker } = base;
  /** 予備タンクを確かめるまで通常のコンテナを起こさない判定（disk-space.md の「予備タンクが無い間」）。コンテナを起こす `docker` はすべてこれを通す */
  const reserve: { keeper: ReserveKeeper | null } = { keeper: typeof deps.reserveKeeper === "object" ? deps.reserveKeeper : null };
  const containersAllowed = (): boolean => reserve.keeper?.allowed() === true;
  const baseCollector = deps.collector ?? createCollectorContext(createDockerRunner(), io.env, join(dir, "nd-runtime.mjs"));
  const rawSessionDocker = sessionDockerOf(dir, io, deps, baseCollector);
  const sessionDocker = guardDocker(rawSessionDocker, containersAllowed);
  const startedAtIso = new Date(now()).toISOString();
  logger.info("run_started", { version: deps.version, ...(await takePreviousRun(base)) });
  /** 会話の収集を受け持つ nd ランタイムのコンテナ（runtime-container.ts）。動かない間は、収集コンテナへ `docker exec` を打つ */
  const runtimeContainer = await createRuntimeContainer({
    dir,
    machineId,
    version: deps.version,
    image: (deps.node ?? RUNNING_NODE).dist?.image,
    docker: sessionDocker,
    exec: deps.editorExec ?? createIsolatedDockerExec(dir, io.env, io.home),
    maskOf: async (sessionId) => await sessions.manager.maskOf(sessionId),
    stream: guardStream(deps.dockerStream ?? createStreamRunner("docker"), containersAllowed),
    loginContainers: {
      authArgs: async (...args) => await sessions.manager.authArgs(...args),
      authHoldArgs: async (...args) => await sessions.manager.authHoldArgs(...args),
      authExecArgs: (...args) => sessions.manager.authExecArgs(...args),
      authHolds: async () => await sessions.manager.authHolds(),
    },
    devContainers: { scan: async () => await dev.scan(), run: async (id, command) => await dev.run(id, command) },
    sessionParts: { containersAllowed, dir, bundlePath: baseCollector.bundlePath, collectorName: baseCollector.name, files: readSessionFiles, published: PUBLISHED_SESSION_IMAGE, values: () => sessions.manager.values, instructionParts: () => sessions.manager.instructionParts },
    openShell: openTerminalShell,
    inUse: () => areas.some((area) => area.usesPart?.() === true),
    startable: async () => containersAllowed() && !(await isMachineStopped(dir)),
    removeCollector: async () => await sessions.manager.removeCollector(),
    restoreCollector: async () => await sessions.manager.restoreCollector(),
    now,
    log,
  });
  const collector: CollectorContext = { ...baseCollector, docker: guardDocker(baseCollector.docker, containersAllowed), part: runtimeContainer };
  // ファイルの変化では切り上げず、止める合図だけで切り上げる待ち
  const updateWaker = createWaker(sleep);
  signal?.addEventListener("abort", () => updateWaker.wake(), { once: true });
  const updater = createRuntimeUpdater({
    dir,
    io,
    ctx,
    busy: () => sessions.manager.busy() || areas.some((area) => area.busy?.() === true),
    now,
    // 版が足りず更新を待つ間は回が回らないので、待つたびに、動いている時刻を写しに残す
    sleep: async (ms) => {
      await saveSnapshot();
      await updateWaker.wait(ms);
    },
    signal,
    watch: deps.updateWatch,
    node: deps.node,
    container: runtimeContainer,
    log,
  });
  enter("update");
  const updateDue = await updater.begin();
  enter("areas");

  const link = createLink(base, await readSendTimes(dir), (state) => socket.afterOk(state), (request) => refusedRequests.refused(request));
  const updates = createUpdates(link, updater, updateDue);
  const readings = createReadings(base);
  const dev = await createDevWatch(base, collector, readings, () => sessions.jobs);
  const featureFlags = createFeatureFlagHolder();
  const sessions = createSessions(base, {
    docker: sessionDocker,
    collector,
    runtimeContainer,
    containersAllowed,
    featureFlags,
    startsStopped: () => startsStopped(storage.stage()),
    beforeSidecar: async (sessionId) => await storage.release(sessionId),
    onSecretsPlaced: (sessionId) => queues.secretsPlaced(sessionId),
    onSessionStopped: async (sessionId, isRestarting) => await localEnvs.sessionStopped(sessionId, isRestarting),
  });
  const polls = createPolls(base, { sessions, approvals: () => approvals, queues: () => queues, areas: () => areas });
  const notices = createNotices(base, { collector, readings, dev, jobs: sessions.jobs, isPaused: sessions.manager.isPaused, placeApprovals: () => approvals.waiting() });
  const ids = createClock();
  /** セッションのオーガナイザーの会話へ文を置く。置けなければ偽。置いた文の ID はサーバーの入力に無いので、フロントの文の受け渡しに混ざらない */
  const sendToOrganizer = async (sessionId: string, text: string): Promise<boolean> => {
    const organizer = notices.lastOrganizerOf(sessionId);
    if (organizer === undefined) return false;
    const inputId = newId("inp", ids);
    const state = await messageOnce(collector, { container_id: sessionId, session_id: organizer.session.session_id }, { input_id: inputId, text });
    return state !== null && (state.message === inputId || state.handed === inputId);
  };
  const refusalNotices = createRefusalNotices({ dir, reasons: [...INTAKE_REASONS, ...SUB_PROBLEM_REASONS], sendToOrganizer, now: base.now, logger: base.logger });
  await refusalNotices.load();
  const refusedRequests = createRefusedRequests(base, refusalNotices);
  const storage = createStorage(base, {
    rawDocker: rawSessionDocker,
    docker: sessionDocker,
    sessions,
    reserve,
    lastHeartbeatAtMs: () => link.lastHeartbeatAtMs,
    sendToOrganizer,
    cleanLocalEnvs: async (isTight) => await localEnvs.clean(isTight),
    onInterrupted: (sessionIds) => stops.interruptions.add(sessionIds),
  });
  const stops = createStops(base, {
    rawDocker: rawSessionDocker,
    docker: sessionDocker,
    collectorName: collector.name,
    reserveReady: () => storage.keeper.allowed(),
    onChecked: () => {
      link.wakePending = true;
      waker.wake();
    },
  });
  const localEnvs = await createLocalEnvKeeper(base, { docker: sessionDocker, containersAllowed, featureFlags, sessions, space: storage });
  const queues = createQueues(base, { docker: collector.docker, sessions, notices, storage, readSoon: polls.ndfSoon, tellRefusal: refusalNotices.tell });
  const approvals = createApprovals(base, { link, sessions, askersOf: notices.askersOf, readSoon: polls.ndfSoon, onTouched: queues.touched, tellRefusal: refusalNotices.tell });
  const inputs = createInputs(base, { link, collector, readings, dev, notices, jobs: sessions.jobs, onTouched: queues.touched });
  const pauses = createPauses(base, readings, dev);
  const chunks = createChunks(base, {
    link,
    collector,
    readings,
    dev,
    pauses,
    onScanned: () => inputs.scanned(),
    onCollected: inputs.noteHanded,
    onDockerLost: () => heartbeat.dockerLost(),
  });
  const heartbeat = createHeartbeat(base, { link, collector, runtimeContainer, updater, readings, dev, sessions, notices, approvals, queues, storage, stops, areas: () => areas });
  const socket = createWakeSocket(
    base,
    link,
    (type) => {
      if (type === "wake") link.wakePending = true;
      for (const area of areas) area.woken?.(type);
      waker.wake();
    },
    inputs.ask,
  );
  const saveSnapshot = createSnapshot(base, link, readings, startedAtIso);
  const areas: RunArea[] = [polls.area, dev.area, storage.area, stops.area, queues.area, approvals.area, refusedRequests.area, inputs.area, chunks.area, heartbeat.area, updates.area, { heard: (response) => featureFlags.accept(response.feature_flags) }, localEnvs.area];
  areas.push(...(await createAreas({ base, link, collector, runtimeContainer, containersAllowed, readings, dev, sessions, queues, stops, storage, featureFlags, tellRefusal: refusalNotices.tell })));
  return { base, link, socket, updater, updates, runtimeContainer, dev, notices, storage, stops, polls, inputs, pauses, chunks, heartbeat, areas, steps: stepsOf(areas), saveSnapshot, clockMoved: createClockWatch() };
}

/** 次に送るものを選ぶのに使う、今の様子 */
function buildView({ areas, base, chunks, heartbeat, link, notices, socket, updates }: Run): SendView {
  const { muted, status } = base;
  const quiet = muted || status.paused;
  const connected = socket.connected();
  return {
    lastRequestAtMs: link.lastRequestAtMs,
    lastRequestKind: link.lastRequestKind,
    lastHeartbeatAtMs: link.lastHeartbeatAtMs,
    blockedUntilMs: link.blockedUntilMs,
    backoffs: link.backoffs,
    chunksBlockedUntilMs: link.chunksBlockedUntilMs,
    paused: quiet,
    wsConnected: connected,
    wsRetryAtMs: quiet ? null : socket.retryAtMs(),
    hasPending: chunks.approxPending(),
    roundRemaining: chunks.roundRemaining(),
    wakePending: link.wakePending,
    unreported: notices.unreported() || areas.some((area) => area.unreported?.() === true),
    heartbeatReading: heartbeat.isReading(),
    heartbeatHurried: heartbeat.isHurried(),
    intervalMs: connected ? link.intervalMs : Math.min(link.intervalMs, DISCONNECTED_INTERVAL_MS),
    lastRoundAtMs: link.lastRoundAtMs,
    ...Object.assign({}, ...areas.map((area) => area.dueWhilePaused?.()), ...(status.paused ? [] : areas.map((area) => area.due?.()))) as DueFlags,
    runtimeUpdateDue: updates.due(),
  };
}

/** 一時停止を読み直す。止めたら WebSocket を閉じ、再開したらつなぎ直す */
async function checkPause({ areas, pauses, socket }: Run): Promise<void> {
  const changed = await pauses.check();
  if (changed === "resumed") socket.resume();
  if (changed !== "paused") return;
  socket.close();
  for (const area of areas) area.pausing?.();
}

/** 1 回分の選び方。待つなら待ち、送るなら送る。止めるときは終了コードを返す */
async function turn(run: Run): Promise<number | undefined> {
  const { areas, base, chunks, dev, inputs, link, polls, saveSnapshot, socket, steps, storage } = run;
  const { dir, now, waker } = base;
  await checkPause(run);
  const turnedAt = now();
  const moved = run.clockMoved(turnedAt);
  if (moved !== null) {
    base.logger.info("clock_jumped", { moved_ms: moved });
    // コンテナには何もしない（コンテナは OS と一緒に止まって戻る）
    socket.clockJumped(turnedAt);
    link.clockJumped(moved);
    chunks.holds.restart(turnedAt);
    if (moved < 0) for (const area of areas) area.clockBack?.();
  }
  storage.tick();
  await dev.readInput();
  for (const area of areas) area.poll?.(now());
  await saveSnapshot();
  await inputs.deliver();

  const at = now();
  const times = (await readSendTimes(dir)) ?? [];
  const recent = times.filter((time) => time > at - SEND_WINDOW_MS);
  const windowFreeAt = recent.length >= SEND_WINDOW_MAX ? (recent[recent.length - SEND_WINDOW_MAX] ?? at) + SEND_WINDOW_MS : at;
  const view = buildView(run);
  let decision = nextSend(view, at);
  const limits = { requestLimitedUntilMs: link.limited?.kind === "request_limit" ? link.limited.untilMs : 0, windowFull: windowFreeAt > at };
  chunks.holds.turned({ reason: holdReason(view, decision, limits, at), paused: view.paused, intervalMs: view.intervalMs }, at);
  if (decision.kind !== "wait" && windowFreeAt > at) decision = { kind: "wait", atMs: windowFreeAt };
  if (decision.kind === "wait") {
    // オーガナイザーの返しは、コンテナの中のコマンドが待っているので、その間隔でも起きて見に行く。起こしている会話も同じ
    await waker.wait(Math.max(Math.min(decision.atMs - at, polls.nextAtMs() - at, inputs.nextAtMs() - at, WAIT_CAP_MS), 0));
    return undefined;
  }
  if (decision.kind === "connect") {
    link.lastRequestAtMs = at;
    link.lastRequestKind = "connect";
    socket.connect();
    return undefined;
  }
  return (await steps[decision.kind]?.())?.exit;
}

/** 想定の外の失敗で止まらない。種類だけを出して、少し待つ */
async function noteError({ base: { log, now, waker }, link }: Run, error: unknown): Promise<void> {
  if (error instanceof SigningError) {
    // 端末キーで署名できない。ほかの想定外の失敗と分け、保管庫と理由（秘密を含まない標準エラーの先頭）を記録と状態の写しに残す（#1129）
    link.signingFailed = { at: new Date(now()).toISOString(), key_storage: error.keyStorage, detail: error.detail };
    log("run_error", { reason: "signing_failed", key_storage: error.keyStorage, detail: error.detail });
  } else {
    log("run_error", { reason: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error" });
  }
  await waker.wait(REQUEST_SPACING_MS);
}

/** 止める合図か、止める応答を受けるまで繰り返す。終了コードを返す */
async function repeat(run: Run, startup: "too_old" | "current", updatable: boolean): Promise<number> {
  const { areas, base, heartbeat, link, runtimeContainer, saveSnapshot, socket, stops, storage, updater } = run;
  const { dir, logger, signal, waker } = base;
  const stopWatching = watchFiles([join(dir, PAUSED_FILE), join(dir, PAUSE_LOG_FILE)], () => waker.wake());
  storage.watchPower();
  let exitCode = 0;
  try {
    if (startup === "too_old") {
      link.stopReason = "outdated";
      exitCode = await updater.awaitUpdate(0);
      return exitCode;
    }
    while (signal?.aborted !== true && !stops.hasQuit()) {
      try {
        const exit = await turn(run);
        if (exit !== undefined) {
          exitCode = exit;
          break;
        }
      } catch (error) {
        await noteError(run, error);
      }
    }
    // 繰り返しを終えてから起こす。先に起こすと、書き直した途中の印を最後のハートビートで送りうる
    if (stops.hasQuit()) (base.deps.startQuit ?? spawnQuit)(base.io);
    // 最小の版より古い。終わらずに、新しい版を入れるのを待つ
    if (exitCode === EXIT_OUTDATED && updatable) {
      socket.close();
      exitCode = await updater.awaitUpdate(EXIT_OUTDATED);
    }
  } finally {
    socket.close();
    for (const area of areas) area.close?.();
    runtimeContainer.close();
    stopWatching();
    const saysGoodbye = storage.watchesPower() && signal?.aborted === true;
    storage.close();
    // OS の終了では、セッションを止める間（始めてある）に送る。止め終えてからでは、SIGKILL に間に合わないことがある
    if (saysGoodbye) await heartbeat.sayGoodbye();
    await stops.settled();
    const reason = exitCode === 0 ? "signal" : link.stopReason;
    await saveSnapshot({ reason, exit_code: exitCode });
    logger.info("run_stopped", { reason, exit_code: exitCode });
  }
  return exitCode;
}

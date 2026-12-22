import { hostname } from "node:os";
import { access, rm } from "node:fs/promises";
import { join } from "node:path";
import { imageLineOf } from "@nd-factory/contracts/image-lines";
import {
  APPROVAL_ANSWERS_MAX,
  approvalAnswerResultsResponse,
  approvalAnswersResponse,
  approvalTriagesResponse,
  type ApprovalTriageResult,
  approvalResponse,
  chunkRequest,
  chunkResponse,
  cloudTokensResponse,
  heartbeatRequest,
  heartbeatResponse,
  INPUT_BATCH_MAX,
  inputResultsResponse,
  inputsResponse,
  ndfSettingReportResponse,
  ndfSettingResultsResponse,
  ndfSettingsResponse,
  sessionInstructionsResponse,
  authLoginsResponse,
  authReportsResponse,
  SECRET_SCAN_BATCH_MAX,
  type SecretScanResult,
  secretScanResultsResponse,
  secretScansResponse,
  githubRequestsResponse,
  secretTransferDeliverResponse,
  secretTransferPlanResponse,
  type SecretTransferOrder,
  secretTransfersResponse,
  sessionHandoffGetResponse,
  sessionHandoffsResponse,
  consultationDiffsResponse,
  runTalkChunkResponse,
  sessionReportsResponse,
  sessionSecretsResponse,
  STATUS_BATCH_MAX,
  type HeartbeatContainers,
  type HeartbeatPlace,
  type HeartbeatQueue,
  type HeartbeatRequest,
  type HeartbeatResponse,
  type QueueOrderResult,
  type HeartbeatSession,
  type InputResult,
  type NdfSettingResultsRequest,
  type MachineInput,
  type MessageState,
  type QuestionState,
  type SessionMessage,
  type SocketMessage,
  type WantedApproval,
} from "@nd-factory/contracts/machine-endpoint";
import { commandLineOf, parseBuiltinCommand, type SessionCommands, type SessionSkill } from "@nd-factory/contracts/session-commands";
import { BATCH_BODY_LIMIT, BATCH_MAX_CHUNKS, type BrowserApproval, type DevContainer, isSessionContainer, NDF_AUTHS_MAX, NDF_PC_PLACE, OPEN_QUESTIONS_MAX, PLACES_MAX, SESSION_CONTAINERS_MAX, type SessionQueue } from "@nd-factory/contracts/rows/local";
import { inputMark } from "@nd-factory/contracts/hook-notice";
import { createClock } from "@nd-factory/core/clock";
import { newId } from "@nd-factory/core/ids";
import type { DpopSigner } from "@nd-factory/core/dpop";
import type { z } from "zod";
import {
  OUTDATED_FILE,
  readOutdated,
  readSendTimes,
  REREGISTER_FLAG_FILE,
  SEND_WINDOW_MS,
  type MachineRoute,
  sendSigned,
  type ClientContext,
  type SendResult,
} from "./client.ts";
import {
  answerOnce,
  collectOnce,
  containerProcesses,
  createCollectorContext,
  createDockerRunner,
  dockerContainerStates,
  imageOnce,
  messageOnce,
  readTalkOnce,
  sizeCursor,
  splitProbes,
  sweepOnce,
  SWEEP_EVERY_MS,
  type CollectorContext,
  type CollectResult,
  type CollectorUnavailable,
  type Cursor,
} from "./collect.ts";
import { createStreamRunner, type CommandRunner, type StreamRunner } from "./command.ts";
import {
  applyOutcome,
  carryOverContainers,
  keyOf,
  readPending,
  scanContainers,
  slotOf,
  toChunkItem,
  type ChangedStatus,
  type ContainerScan,
  type Conv,
  type PendingItem,
} from "./conversations.ts";
import type { Io } from "./io.ts";
import { loadSigner, SigningError, type KeyDeps } from "./keystore.ts";
import { openLog, type RuntimeLogger } from "./logs.ts";
import {
  addRange,
  addWrittenWhilePaused,
  rangeKeyOf,
  sameLog,
  sentUpTo,
  settleRange,
  type ChangedLog,
  type LogProbe,
  type RangeKey,
} from "./pause-ranges.ts";
import { DEV_CONTAINERS_POLL_MS, type DevContainerDeps, type ProbeCache, readDevContainerChoices, scanDevContainers } from "./dev-containers.ts";
import { createDevContainerRelay, type DevRead } from "./dev-container-relay.ts";
import { createAnswerRunner } from "./approval-answers.ts";
import { createQueueOrderRunner } from "./queue-orders.ts";
import { readBrowserApproval } from "./browser-approval.ts";
import { createMessageImages } from "./message-images.ts";
import { planMessages } from "./messages.ts";
import { createRelayedSessions } from "./relay-switch.ts";
import { RUNS_POLL_MS } from "./ndf-runs.ts";
import { planAnswers, type AnswerInput, type QuestionAnswer } from "./questions.ts";
import { createStorageMonitor, deliverHostDisk } from "./storage.ts";
import { createJudgeRunner, createStorageActions, createStorageAsks, readStorageAnswers, writeStorageOutcome } from "./storage-asks.ts";
import { createStorageLogSender } from "./storage-log.ts";
import { createStorageNotifier } from "./storage-notices.ts";
import type { OsNotifier } from "./os-notice.ts";
import type { PowerEvent, PowerWatchDeps } from "./power-watch.ts";
import { createReserve } from "./storage-reserve.ts";
import { createDockerHost, createReserveKeeper, createSessionResumes, guardDocker, guardStream, type ReserveKeeper, type ReserveKeeperDeps } from "./storage-recovery.ts";
import { createStorageCleaner, startsStopped, storageCap } from "./storage-cleanup.ts";
import { DISCONNECTED_INTERVAL_MS, nextSend, pickBatch, REQUEST_SPACING_MS, type SendBackoff, type SendView } from "./schedule.ts";
import type { SessionNotice } from "./sessions.ts";
import { commandStep, commandsOf, compactedOfReads, skillsOfReads, type CommandSituation, type TypedCommand } from "./session-commands.ts";
import { approvalKey, type Askers, cloneFor, keepWaiting, type OpenIssues, type PlaceApprovals, readSessionApprovals, sessionApprovalDue, type SessionPlace, waitingPlaces } from "./session-approvals.ts";
import { createTriageQueue, outcomeOf, type PlacedTriage, readTriages, retractAsk, TRIAGE_POLL_MS, writeTriageOutcome } from "./approval-triages.ts";
import { createSessionManager, sessionNames } from "./session-containers.ts";
import { createIsolatedDockerExec, createIsolatedDockerRunner } from "./docker-config.ts";
import { createGithubGate, GITHUB_WRITES_FILE } from "./github-gate.ts";
import { createGithubLinks } from "./github-links.ts";
import { createEditorLinks, type EditorLinkDeps } from "./editor.ts";
import { allot, applyLimit, type ConcurrencySettings, limitsOf, loadOf, readDockerMemory } from "./concurrency.ts";
import { createNdfSettingPulls } from "./ndf-setting-pulls.ts";
import { createNdfSettingsDelivery, createNdfSettingsWriter } from "./ndf-setting-changes.ts";
import { createNdfSettingsReader, devSettingsReceiver, devSettingsRunner, pcSettingsPath, pcSettingsRunner, readPcSettings, sessionSettingsReceiver, sessionSettingsRunner, type SettingsPlace } from "./ndf-settings.ts";
import { type IssueFacts, newIssueFacts, readSessionQueue } from "./session-queues.ts";
import { createStandby } from "./session-standby.ts";
import { createRunTalkSender } from "./run-talks.ts";
import { createDiffSender } from "./consultation-diffs.ts";
import { createCloudTokenKeeper } from "./session-cloud-tokens.ts";
import { createHandoffReceiver, createHandoffSender, readHandoffNote } from "./session-handoffs.ts";
import { createSecretReceiver } from "./session-secrets.ts";
import { createNdfAuthManager } from "./ndf-auths.ts";
import { scanSecretCandidates } from "./secret-scan.ts";
import { createSecretPlanQueue, readSecretPlanRequests, writeSecretPlanOutcome } from "./secret-transfer-plans.ts";
import { loginShellReader, readTransferValues, type ShellReader } from "./secret-read.ts";
import { connectWake, wakeBackoffMs, type WakeHandle } from "./socket.ts";
import { acquireLock, orMissing, readState, readTextOrNull, updateState, withoutHostRecords, writeFileAtomic, type PausedRange, type RuntimeState, type ReportedSession, type StatusRecord, type TranscriptRecord } from "./state.ts";
import {
  isPaused,
  LOG_DIR,
  PAUSE_LOG_FILE,
  PAUSED_FILE,
  readPauseLog,
  updatePauseLog,
  writeRuntimeStatus,
  type PauseRecord,
  type RuntimeSnapshot,
  type SnapshotContainer,
  type SnapshotSession,
} from "./status.ts";
import { RUNNING_NODE } from "./node-switch.ts";
import { createRuntimeContainer, RUNTIME_CONTAINER } from "./runtime-container.ts";
import { createStopOrders, isMachineStopped, readStopMark, type StopMark } from "./pc-stops.ts";
import { createInterruptions } from "./interruptions.ts";
import { APPLY_PENDING_FILE } from "./install.ts";
import { watchFiles } from "./tail.ts";
import { commandTerminal, interruptResponse, settleTerminal, terminalAwaitsChoice, type TerminalRole, terminalRoleOf, typeCommand } from "./terminal.ts";
import { compareVersions, createRuntimeUpdater, EXIT_RESTART, type RuntimeUpdaterDeps, UPDATE_FILE } from "./runtime-update.ts";
import { createFeatureFlagHolder } from "./feature-flags.ts";

// `run`: 常駐して、コンテナの中の会話ログを読み、変化があったときだけ、複数の会話のチャンクを 1 本の要求にまとめて送る。
// 何を送るかの選び方は schedule.ts、会話ごとの送信の記録は conversations.ts にある。
// 会話ログは、チャンクの回の頭に収集コンテナへの docker exec を 1 回打って読む（collect.ts）。画面で選んだ開発コンテナへは、それぞれに 1 回ずつ並べて打つ（dev-container-relay.ts）。PC のシェルで始めた会話は読まない。
// Claude Code の問いが開いていることをハートビートで知らせ、画面の答えを受け取って hook へ渡し、通ったかを返す（questions.ts）。
// 画面からの文は、作業中ならツールの実行の切れ目で、止まっていればすぐに、hook が会話へ渡す（messages.ts）。
// 会話ログには書かない。共有ディレクトリに書くのは、その答えと文と、収集コンテナの後片付け（消したコンテナのディレクトリだけを消す）だけ

export { nextSend, pickBatch } from "./schedule.ts";
export type { SendView } from "./schedule.ts";

/** 429 の待ちと再試行の待ちの上限（ミリ秒） */
const RETRY_MAX_MS = 60_000;
/** 1 回の待ちの上限（ミリ秒。通知を取りこぼしても、これだけたてば状態を見直す） */
const WAIT_CAP_MS = 60_000;
/** hook が受け取った文が、会話ログに載るのを待つ長さ。載るのはふつう 1 秒のうちで、過ぎたら渡せなかったとする */
const LANDING_WAIT_MS = 60_000;
const SEND_WINDOW_MAX = 301;
const SESSIONS_MAX = 50;
/** 更新が要る（フロントからの更新を受けられないとき） */
const EXIT_OUTDATED = 4;
const LOG_REPEAT_MS = 60_000;
/** 状態の写しに載せるセッションの数の上限 */
const SNAPSHOT_SESSIONS_MAX = 200;
/** 最後に届いたハートビートからこれを過ぎたら、サーバーに届かない間とみる。その間に測った空きは、つながり直した後に送る */
const OFFLINE_AFTER_MS = 3 * 60_000;
/** 止まる理由（スリープ・シャットダウン）を送るのは、受けてからこの間だけ。送れずに過ぎたら、ふつうの途絶えとして扱う */
const OFFLINE_REASON_MS = 60_000;
/** 止める合図の後の、最後のハートビートを待つ長さ */
const GOODBYE_WAIT_MS = 5_000;
/** 登録のコマンドが送る時刻のファイルを作らなかったとき、最初の要求の前に待つ（ミリ秒） */
const STARTUP_WAIT_MS = SEND_WINDOW_MS;
/** 1 周の間に壁時計がこれより動いたら、PC がスリープしていたか、時計が直されたとみる（ハートビートの間隔の 3 倍） */
const CLOCK_JUMP_MS = 180_000;
/** 時計のずれ（clock_skew）で断られたら、OS が時計を合わせるのを、この間隔でこの回数（合わせて 60 秒）まで待って送り直す */
const CLOCK_SKEW_RETRY_MS = 10_000;
const CLOCK_SKEW_TRIES = 6;
/** OS の終了で SIGTERM を受けてから、セッションを止めるのに使う長さ。SIGKILL まで（launchd は 20 秒、systemd は 90 秒の既定）の 3 秒前 */
const osEndMs = (platform: NodeJS.Platform): number => (platform === "darwin" ? 17_000 : 87_000);

export type RunDeps = KeyDeps & {
  /** 自分の版（ヘッダ `ND-Runtime-Version` の値） */
  version: string;
  /** 止める合図（`main` が作る）。`reason` が SIGTERM なら、OS の終了とみてセッションを止める */
  signal?: AbortSignal;
  /** 署名器（既定は状態の保管庫から読む） */
  signer?: DpopSigner;
  fetch?: typeof fetch;
  nowMs?: () => number;
  /** 待ち。テストは時計を進めて即座に返す。`signal` が止まったら、もう使わない待ちなので片付ける（戻り値の Promise は解かなくてよい） */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** WebSocket の ping の間隔（テスト用） */
  pingMs?: number;
  /** WebSocket の pong を待つ時間（テスト用） */
  pongTimeoutMs?: number;
  /** 収集コンテナとのやり取り（既定は `docker` のコマンドを打つ。テストは偽の実行器で差し替える） */
  collector?: CollectorContext;
  /** ログの書き手（既定は状態ディレクトリの `logs/` へ書く `openLog`） */
  logger?: RuntimeLogger;
  /** NDF の認証のデバイスの形のログインで、出力を読みながら `docker` を打つ実行器（テストは差し替える） */
  dockerStream?: StreamRunner;
  /** セッションのコンテナとイメージを扱う `docker` の実行器（既定は、利用者の認証情報を読まない専用の設定で打つ。`collector` を差し替えたテストは、その実行器を使う） */
  sessionDocker?: CommandRunner;
  /** macOS の Docker Desktop の設定を読む `cat`（テストは差し替える） */
  settingsCat?: CommandRunner;
  /** 更新の見張りを切り離して起こす（テストは差し替える） */
  updateWatch?: RuntimeUpdaterDeps["watch"];
  /** 今動いている Node.js と束ねた同梱の版（テストが差し替える。#1718） */
  node?: RuntimeUpdaterDeps["node"];
  /** セッションのエディターと、nd ランタイムのコンテナの docker exec -i を打つ（既定は、セッションのコンテナと同じ専用の設定で打つ。テストは差し替える） */
  editorExec?: EditorLinkDeps["exec"];
  /** セッションのエディターの中継へつなぐ（テストは差し替える） */
  editorConnect?: EditorLinkDeps["connect"];
  /** GitHub の仲立ちが GitHub を呼ぶ fetch（テストは差し替える） */
  githubFetch?: typeof fetch;
  /** PC から転送で、確定した環境変数の値をログインのシェルで読む（既定は $SHELL を 1 回起こす。テストは差し替える） */
  secretShell?: ShellReader;
  /** 予備タンクの見張りと Docker の復旧（既定は PC 本体に予備タンクを置く。テストは差し替える） */
  reserveKeeper?: ReserveKeeper | ((deps: ReserveKeeperDeps) => ReserveKeeper);
  /** PC の OS の通知を出す（disk-space.md の「PC の OS の通知」。`main` が OS の標準のコマンドで出すものを渡す）。無ければ出さず、出せなかったと残す */
  osNotice?: OsNotifier;
  /**
   * スリープとシャットダウンの見張りを始め、止める関数を返す（disk-space.md の「連絡が途絶えたとき」。`main` が OS の標準の仕組みで受けるものを渡す）。
   * 渡したときは、止める合図の後にも、シャットダウンを理由にした最後のハートビートを 1 回送る
   */
  powerWatch?: (watch: Pick<PowerWatchDeps, "onEvent" | "onSlept" | "logger">) => () => void;
};

/** 終了コード: 0 正常・1 手元で直せる失敗・3 登録し直しが要る・4 更新が要る・5 新しい版に入れ替えたので起こし直す */
export async function runCommand(dir: string, io: Io, deps: RunDeps): Promise<number> {
  let release: () => Promise<void>;
  try {
    release = await acquireLock(dir);
  } catch {
    io.err("別の nd ランタイムが動いています");
    return 1;
  }
  try {
    return await runLocked(dir, io, deps);
  } finally {
    await release();
  }
}

type Waker = { wake: () => void; wait: (ms: number) => Promise<void> };

/** 待ちを、通知（ファイルの変化・`wake`・止める合図）で切り上げられるようにする */
function createWaker(sleep: (ms: number, signal?: AbortSignal) => Promise<void>): Waker {
  let pending = false;
  let resolveWait: (() => void) | null = null;
  return {
    wake: () => {
      pending = true;
      resolveWait?.();
    },
    wait: async (ms) => {
      if (pending) {
        pending = false;
        return;
      }
      const abandoned = new AbortController();
      await Promise.race([
        sleep(ms, abandoned.signal),
        new Promise<void>((resolve) => {
          // 切り上げた待ちを残さない（残すと、処理の途中でもまだ待っているように見え、タイマーも溜まる）
          resolveWait = () => {
            abandoned.abort();
            resolve();
          };
        }),
      ]);
      resolveWait = null;
      pending = false;
    },
  };
}

type SendFailure = Exclude<SendResult, { kind: "ok" }>;

/** 2xx だが、応答の形が違う */
const UNREADABLE: SendFailure = { kind: "retry", reason: "response_invalid" };
/** サーバーが受けたか拒んだので、同じものをもう送らないか */
const isSettled = (failed: SendFailure | null): boolean => failed === null || failed.kind === "rejected";
/** サーバーの返事が無かったか。返事があれば、次のハートビートの応答が知らせるまで受け取りに行かない */
const isUnanswered = (failed: SendFailure): boolean => failed !== UNREADABLE && failed.kind !== "rejected";

/** 登録を終えた状態。送るのに要る値がそろっている */
type RegisteredState = RuntimeState & Required<Pick<RuntimeState, "api" | "token" | "key_jwk" | "key_storage">>;

const isRegistered = (state: RuntimeState | null): state is RegisteredState =>
  state?.api !== undefined && state.token !== undefined && state.key_jwk !== undefined && state.key_storage !== undefined;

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

/** 既定の待ち。止める合図で、タイマーを残さずに捨てる */
function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => clearTimeout(timer), { once: true });
  });
}

/**
 * 変換した置き場を、再開の記録（targets の止めた時刻のもの）に足す。すべての置き場（allPlaces）を終えた記録は消す。
 * ロックの中で読み直した並びのうち、変換したその記録だけを変え、ほかはそのまま残す
 */
function markConverted(records: readonly PauseRecord[], targets: ReadonlySet<number>, ready: readonly string[], allPlaces: readonly string[] | null): PauseRecord[] {
  return records.flatMap((r) => {
    if (!targets.has(r.paused_at) || r.resumed_at === undefined) return [r];
    const converted = [...new Set([...r.converted, ...ready])];
    return allPlaces !== null && allPlaces.every((place) => converted.includes(place)) ? [] : [{ ...r, converted }];
  });
}

async function runLocked(dir: string, io: Io, deps: RunDeps): Promise<number> {
  // 書き換えるのは、状態を持つ `run` だけにする（`install` が書くと、差し替え中の token を古い値で戻しうる）
  const initial = await updateState(dir, withoutHostRecords);
  if (!isRegistered(initial)) {
    io.err("登録を終えていません。先に register を実行してください");
    return 1;
  }
  const clock = createClock();
  const now = deps.nowMs ?? clock.epochMs;

  // 配布キーを固定していなければ、新しい版を確かめられない
  const updatable = initial.response_trust !== undefined;
  const startup = await startupOf(dir, deps.version, updatable);
  if (startup === "stop") return 0;

  const sleep = deps.sleep ?? sleepFor;
  const signer = deps.signer ?? loadSigner(initial.key_storage, dir, deps);
  const ctx: ClientContext = {
    dir,
    version: deps.version,
    signer,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    nowMs: now,
    sleep,
  };
  /** 予備タンクを確かめるまで通常のコンテナを起こさない判定（disk-space.md の「予備タンクが無い間」）。コンテナを起こす `docker` はすべてこれを通す */
  let reserveKeeper: ReserveKeeper | null = typeof deps.reserveKeeper === "object" ? deps.reserveKeeper : null;
  const containersAllowed = (): boolean => reserveKeeper?.allowed() === true;
  const baseCollector = deps.collector ?? createCollectorContext(createDockerRunner(), io.env, join(dir, "nd-runtime.mjs"));
  const rawSessionDocker = deps.sessionDocker ?? (deps.collector === undefined ? createIsolatedDockerRunner(dir, io.env, io.home) : baseCollector.docker);
  const sessionDocker = guardDocker(rawSessionDocker, containersAllowed);
  const signal = deps.signal;
  const waker = createWaker(sleep);
  signal?.addEventListener("abort", () => waker.wake(), { once: true });

  const logger = deps.logger ?? openLog(dir, now);
  const logAt = new Map<string, number>();
  /** 同じ種類（送信の失敗は、送信の種類ごと）は 1 分に 1 回まで。理由の種類とラッパーの ID だけを `logs/` に書く（会話のパス・中身・token は書かない） */
  const log = (kind: string, fields: Record<string, unknown> = {}): void => {
    const at = now();
    const key = `${kind}:${String(fields["kind"] ?? "")}:${String(fields["session_id"] ?? "")}:${String(fields["reason"] ?? "")}`;
    if (at - (logAt.get(key) ?? Number.NEGATIVE_INFINITY) < LOG_REPEAT_MS) return;
    logAt.set(key, at);
    logger.warn(kind, fields);
  };
  const startedAtIso = new Date(now()).toISOString();
  logger.info("run_started", { version: deps.version });
  /** 会話の収集を受け持つ nd ランタイムのコンテナ（runtime-container.ts）。動かない間は、収集コンテナへ `docker exec` を打つ */
  const runtimeContainer = await createRuntimeContainer({
    dir,
    machineId: initial.machine_id ?? "",
    version: deps.version,
    image: (deps.node ?? RUNNING_NODE).dist?.image,
    docker: sessionDocker,
    exec: deps.editorExec ?? createIsolatedDockerExec(dir, io.env, io.home),
    startable: async () => containersAllowed() && !(await isMachineStopped(dir)),
    removeCollector: async () => await sessionContainers.removeCollector(),
    restoreCollector: async () => await sessionContainers.restoreCollector(),
    now,
    log: (kind, fields) => log(kind, fields),
  });
  const collector: CollectorContext = { ...baseCollector, docker: guardDocker(baseCollector.docker, containersAllowed), part: runtimeContainer };
  // ファイルの変化では切り上げず、止める合図だけで切り上げる待ち
  const updateWaker = createWaker(sleep);
  signal?.addEventListener("abort", () => updateWaker.wake(), { once: true });
  const updater = createRuntimeUpdater({
    dir,
    io,
    ctx,
    busy: () => sessionContainers.busy() || ndfAuths.busy() || stopOrders.busy(),
    now,
    sleep: updateWaker.wait,
    signal,
    watch: deps.updateWatch,
    node: deps.node,
    container: runtimeContainer,
    log,
  });
  let runtimeUpdateDue = await updater.begin();

  // ---- 送信の記録 ----
  const records: TranscriptRecord[] = [...(initial.transcripts ?? [])];
  let sentStatuses: StatusRecord[] = [...(initial.status_sent ?? [])];
  let pausedRanges: PausedRange[] = [...(initial.paused_ranges ?? [])];
  let recordsChanged = false;
  /** 入れ替えるクラウドの証明の相手か期限が変わり、まだ状態ディレクトリへ書いていない */
  let cloudTokensChanged = false;
  const persist = async (): Promise<void> => {
    recordsChanged = false;
    cloudTokensChanged = false;
    await updateState(dir, (state) => ({ ...state, cloud_tokens: cloudTokenKeeper.records(), transcripts: records, status_sent: sentStatuses, paused_ranges: pausedRanges, reported_sessions: [...reported.values()], dev_containers: seenDevContainers, dev_container_choices: [...devRelay.choices()] }));
  };

  // ---- 送る側の状態（メモリ） ----
  const muted = initial.send_declined === true;
  const sendTimes = await readSendTimes(dir);
  let lastRequestAtMs: number | null = sendTimes === null || sendTimes.length === 0 ? null : (sendTimes[sendTimes.length - 1] ?? null);
  let lastRequestKind: SendView["lastRequestKind"] = null;
  let lastHeartbeatAtMs: number | null = null;
  let lastRoundAtMs: number | null = null;
  let blockedUntilMs = sendTimes === null ? now() + STARTUP_WAIT_MS : 0;
  let chunksBlockedUntilMs = 0;
  let intervalMs = REQUEST_SPACING_MS;
  let wakePending = false;
  /** つながらないときの、すべての要求の間隔 */
  let retryDelayMs = REQUEST_SPACING_MS;
  /** 応答はあるが送れなかった種類ごとの待ち。その種類が通ったら消す */
  const backoffs = new Map<SendView["lastRequestKind"], SendBackoff>();
  /** 最後に 2xx を受けた時刻と、量の上限の待ち（状態の写しに載せる） */
  let lastOkAtMs: number | null = null;
  let limited: { kind: "request_limit" | "storage_limit"; untilMs: number } | null = null;
  /** 端末キーで署名できなかった最後の失敗（状態の写しに載せる）。要求が通ったら消す */
  let signingFailed: RuntimeSnapshot["signing_failed"] = null;
  /** 前の周の壁時計と、時計のずれで続けて断られた回数 */
  let lastTurnAtMs: number | null = null;
  let clockSkews = 0;
  let stopReason = "signal";
  /** 一時停止の間か（`paused` か、再開の時刻の無い記録）。回ごとに読み直す */
  let paused = false;
  /** 再開の時刻を持ち、まだ送らない範囲へ変換し終えていない一時停止の記録 */
  let pendingResumes: PauseRecord[] = [];
  /** 最後のハートビートに載せた置き場（状態の写しの「集めているコンテナ」） */
  let lastPlaces: HeartbeatPlace[] = [];
  /** 2xx のハートビートで最後に知らせた手元の会話。起き直した後も、止まっていた間に終わった会話を見つけるため、`state.json` に残す */
  const reported = new Map<string, ReportedSession>((initial.reported_sessions ?? []).map((r) => [keyOf(r.session.container_id, r.session.session_id), r]));
  /** 最後のハートビートの前に、プロセスがあると確かめた会話と、無いと確かめた会話（`processKeyOf`） */
  const aliveProcesses = new Set<string>();
  const goneProcesses = new Set<string>();
  /**
   * 最後のハートビートの前に、端末が選択画面の答えを待っていたセッションのコンテナと、それを初めて見つけた時刻を、端末（オーガナイザーとバトラー）ごとに持つ（#1473）。
   * 起き直した後は、最後に知らせた時刻から続ける
   */
  const lastWaiting = (terminal: TerminalRole): ReadonlyMap<string, string> =>
    new Map(
      [...reported.values()].flatMap(({ session: { container_id, role, state } }) =>
        state?.terminal_waiting_since === undefined || terminalRoleOf(role) !== terminal ? [] : [[container_id, state.terminal_waiting_since] as const],
      ),
    );
  let waitingTerminals: Readonly<Record<TerminalRole, ReadonlyMap<string, string>>> = { organizer: lastWaiting("organizer"), butler: lastWaiting("butler") };
  /** 最後のハートビートの前に、コマンドがブラウザーでの承認を待っていたセッションのコンテナと、その承認 */
  let browserApprovals: ReadonlyMap<string, BrowserApproval> = new Map();
  /** 最後に収集コンテナで読めた、問いの状態 */
  let questions: (QuestionState & { container_id: string })[] = [];
  /** 会話ごとの文の受け渡しの状態。置いたときは、置いた後の状態に替える */
  let messageStates: (MessageState & { container_id: string })[] = [];
  /** hook が受け取り、まだ会話ログに載っていない文を、初めて見た時刻と、待つ長さを過ぎたもの（入力の ID） */
  const handedSince = new Map<string, number>();
  const lostMessages = new Set<string>();
  const relayed = createRelayedSessions();
  /** 受け取った画面からの入力と、手元に答えを置いた入力の ID と、文の頭に添える持ち主の呼び名 */
  let inputs: MachineInput[] = [];
  let ownerName: string | null = null;
  const placedInputs = new Set<string>();
  /** 応答を止めた結果（入力の ID ごと。メモリ）。結果を送り直す間に、もう一度止めない */
  const interrupted = new Map<string, "delivered" | "failed">();
  /** 許す命令の入力（入力の ID ごと。メモリ）。この nd ランタイムが claimed を記したもの・打った会話と命令・まだ返していない結果 */
  const claimedCommands = new Set<string>();
  const typedCommands = new Map<string, TypedCommand & { readonly sessionId: string }>();
  const commandReports = new Map<string, InputResult>();
  /** 会話（keyOf）ごとの、会話ログに要約の区切りの行を最後に読んだ時刻（メモリ） */
  const compactedAt = new Map<string, number>();
  let inputsDue = false;
  const deferredKeys = new Set<string>();
  const stalledSize = new Map<string, number>();

  /** 最後に読めた会話（収集コンテナを使えない回は前の値のまま。増えた分は持たない） */
  let containerScan: ContainerScan | null = null;
  /** セッションファイルが消えた後も送り切るまで残す会話ログ（`carryOverContainers`） */
  let containerDraining: Conv[] = [];
  /** 収集コンテナの状態（ハートビートの `collector`）と、最後の回に読めたか（読めない回は `places` を載せない）と、最後に読めた結果 */
  let collectorState: "running" | CollectorUnavailable = "not_used";
  let collectorOk = false;
  let collectorLast: CollectResult | null = null;
  /** 画面で選んだ開発コンテナを読む。その会話は、収集コンテナの状態によらずに扱う */
  const usesDevRelay = (): boolean => devRelay.choices().length > 0;
  /** 置き場ごとの、最後に動いているのを見た時刻（ハートビートの `places` の `last_seen_at`）、最後に送った状態、その状態に変わった時刻 */
  const placeSeen = new Map<string, { at: number; state: HeartbeatPlace["state"]; changedAt: number }>();
  /** この回に収集コンテナで見た、開発コンテナの会話ログの大きさ（パスごと） */
  let containerProbes = new Map<string, LogProbe>();
  /** この回に収集コンテナが返した、一時停止の後に書かれた会話ログ（開発コンテナの ID ごと。一覧を作れなかったコンテナは入らない） */
  let containerChanged = new Map<string, readonly ChangedLog[]>();
  /** 会話ログの無くなった送らない範囲を最後に片付けた時刻（メモリ。起動の後の最初の回と、その後は 1 日に 1 回） */
  let lastRangePruneAtMs: number | null = null;
  const rangesPruneDue = (): boolean => lastRangePruneAtMs === null || now() - lastRangePruneAtMs >= SWEEP_EVERY_MS;
  let lastSweptAtMs: number | null = initial.last_sweep_at ?? null;
  /** 後片付けを最後に試した時刻（メモリ）。失敗した後も 24 時間は打ち直さない */
  let lastSweepTriedAtMs: number | null = null;
  /** 送る対象の会話ログ。同じ手元の会話では、前の会話ログ（`containerDraining`）の残りを先に送る */
  const allConvs = (): Conv[] => [...containerDraining, ...(containerScan?.convs ?? [])];
  /** 会話（keyOf）ごとの、会話ログの最後の `skill_listing` の行の Skill と、最後に送れた使える命令（JSON。メモリ）。起こし直した後は、サーバーが前の値を残す */
  const sessionSkills = new Map<string, SessionSkill[]>();
  const sentCommands = new Map<string, string>();
  /** 会話の使える命令のうち、まだ送れていないもの。送るものが無ければ undefined */
  const unsentCommandsOf = (notice: SessionNotice): SessionCommands | undefined => {
    const commands = commandsOf(notice, sessionSkills.get(noticeKey(notice)));
    return commands === null || sentCommands.get(noticeKey(notice)) === JSON.stringify(commands) ? undefined : commands;
  };
  /** この回に読めた会話ログの増えた分から、本体の会話の最後の Skill を覚える。会話ログを頭から読み直さない */
  const noteSkills = (reads: CollectResult["reads"]): void => {
    for (const { containerId, sessionId, skills } of skillsOfReads(reads, allConvs())) sessionSkills.set(keyOf(containerId, sessionId), skills);
    for (const { containerId, sessionId } of compactedOfReads(reads, allConvs())) compactedAt.set(keyOf(containerId, sessionId), now());
  };
  /** status のうち、最後に送った値から変わったもの */
  const pendingStatuses = (): ChangedStatus[] =>
    (containerScan?.statuses ?? []).filter((s) => sentStatuses.find((r) => r.container_id === s.containerId && r.session_id === s.sessionId)?.sha256 !== s.sha256);
  const reportedAll = (): ContainerScan["reported"] => containerScan?.reported ?? [];
  /** セッションのコンテナの実行が待っている承認（読み終えるまでは null）と、最後の応答が資料を求めたもの、最後に 2xx を受けた要約値の一覧（メモリ） */
  let placeApprovals: PlaceApprovals[] | null = null;
  let wantedApprovals: readonly WantedApproval[] = [];
  let sentWaiting: string | null = null;
  /** サーバーが拒んだ承認（approvalKey）。資料が変わるか待たなくなるまで送らない（メモリ） */
  const rejectedApprovals = new Set<string>();
  const waitingNow = (): string | null => (placeApprovals === null ? null : JSON.stringify(waitingPlaces(placeApprovals)));
  /** 質問の Issue のうち、開いていると読めたもの（メモリ）。閉じた Issue の質問は取り下げる */
  const openAskIssues: OpenIssues = new Map();
  let ndfPollAtMs = 0;
  let ndfPolling = false;
  /** 間隔が来ていれば、セッションのコンテナの中の `ndf` の様子を読み始める。終わりは待たず、会話の送信を止めない。読めて変わっていれば、待ちを切り上げて送る */
  const pollNdf = (at: number): void => {
    if (at < ndfPollAtMs) return;
    ndfPollAtMs = at + RUNS_POLL_MS;
    if (ndfPolling) return;
    ndfPolling = true;
    void sessionContainers.checkSidecars();
    void (async () => {
      const waiting = await readSessionApprovals(await sessionPlaces(), signal, openAskIssues, at);
      if (signal?.aborted === true) return;
      const changed = JSON.stringify(waiting) !== JSON.stringify(placeApprovals);
      placeApprovals = waiting;
      keepWaiting(rejectedApprovals, waiting);
      const queuesChanged = paused ? false : await readQueues(at);
      const handoffsChanged = paused ? false : await readHandoffs();
      const diffsChanged = paused ? false : await readDiffs();
      if (changed || queuesChanged || handoffsChanged || diffsChanged) waker.wake();
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("session_ndf_not_read", { reason: "error" });
      })
      .finally(() => {
        ndfPolling = false;
      });
  };
  /** オーガナイザーの返し（`nd-approvals answer|escalate|withdraw`。#1385）。コンテナの中のコマンドが結果を待つので、承認の読み取りより短い間隔で見に行く */
  const triages = createTriageQueue();
  /** 「ndf-home」のセッションの中の `nd-secret-transfer scan|plan` の依頼（secret-transfer.md の「相談しながら送る」）。返しと同じ間隔で見に行く */
  const secretPlans = createSecretPlanQueue(() => scanSecretCandidates(io.home));
  let triagePollAtMs = 0;
  let triagePolling = false;
  const pollTriages = (at: number): void => {
    if (at < triagePollAtMs || triagePolling || paused) return;
    triagePollAtMs = at + TRIAGE_POLL_MS;
    triagePolling = true;
    void (async () => {
      const found: PlacedTriage[] = [];
      let planned = false;
      const missions = await sessionContainers.missions();
      // 読んでいる間に止めたら、張り直さない
      githubLinks.follow(paused || signal?.aborted === true ? [] : missions);
      if (missions.some((mission) => !knownMissions.has(mission.sessionId))) {
        githubRequestsDue = true;
        planned = true;
      }
      for (const mission of missions) knownMissions.add(mission.sessionId);
      for (const place of await sessionPlaces()) {
        found.push(...(await readTriages(place, signal)));
        if (secretPlans.add(await readSecretPlanRequests(place, signal))) planned = true;
        // ストレージの片付けの依頼への返し（`nd-storage`）は、ここで受けて結果を書き戻す
        for (const answer of await readStorageAnswers(place, signal)) await writeStorageOutcome(place, answer.request_id, await storageAsks.receive(place.container_id, answer), signal);
      }
      if (triages.add(found) || planned) waker.wake();
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("approval_triages_not_read", { reason: "error" });
      })
      .finally(() => {
        triagePolling = false;
      });
  };
  /** サーバーの結果をコンテナへ書き戻す。取り下げは、NDF で質問を取り下げてから書く。終わりは待たず、会話の送信を止めない */
  const finishTriages = (items: readonly PlacedTriage[], results: readonly ApprovalTriageResult[]): void => {
    void (async () => {
      const places = await sessionPlaces();
      for (const [index, item] of items.entries()) {
        const place = places.find((p) => p.container_id === item.container_id);
        if (place === undefined) continue;
        const found = placeApprovals?.find((p) => p.container_id === item.container_id)?.approvals.find((a) => a.digest === item.digest);
        const retract = async (questionId: string, reason: string): Promise<string | null> => {
          const clone = found === undefined ? null : await cloneFor(place, found.repository, signal);
          return clone === null ? "質問を出したリポジトリのクローンが見つからない" : await retractAsk(place, clone.path, questionId, reason, signal);
        };
        // 捌きの控えに書く Issue（#1447）
        const issue = found === undefined || found.issue === null ? null : `${found.repository}#${found.issue}`;
        // 断られた取り次ぎの資料に、元の質問の使える選択肢を添える（#1489）
        const askLabels = found?.material?.ask?.options.map((o) => o.label) ?? null;
        const design = found?.step === "approve_design" ? { diff: found.material?.diff ?? null } : null;
        await writeTriageOutcome(place, item.request_id, await outcomeOf(item, results[index], retract, issue, askLabels, design), signal);
      }
      // 取り下げた質問は、次の読み取りで待ちから消える
      ndfPollAtMs = 0;
      waker.wake();
    })().catch(() => {
      if (signal?.aborted !== true) log("approval_triages_not_written", { reason: "error" });
    });
  };
  /** 画面からの答えの受け渡し。終わりは待たず、会話の送信を止めない */
  const answerRunner = createAnswerRunner({
    dir,
    nowMs: now,
    sessionPlace: async (containerId) => (await sessionPlaces()).find((place) => place.container_id === containerId) ?? null,
    signal,
    onDone: () => {
      // 答えを渡した後は、次の間隔を待たずに待っている承認を読む
      ndfPollAtMs = 0;
      waker.wake();
    },
    onProblem: (reason) => log("approval_answer_not_done", { reason }),
  });
  /** フロントで決めた順番待ちの並び順の受け渡し（#1580）。結果は次のハートビートで送る。打ち終えたら、NDF が返す並びを次の間隔を待たずに読む */
  const queueOrders = createQueueOrderRunner({
    sessionPlace: async (containerId) => (await sessionPlaces()).find((place) => place.container_id === containerId) ?? null,
    signal,
    onDone: () => {
      ndfPollAtMs = 0;
      waker.wake();
    },
  });
  let answersDue = false;
  /** 最後に調べた開発コンテナの一覧（調べ終えるまでは null）と、最後に 2xx を受けた一覧（メモリ。起動の後に 1 回は送る） */
  let devContainers: readonly DevContainer[] | null = null;
  let sentDevContainers: string | null = null;
  /** 一度でも一覧に出たコンテナ。止まっていても一覧に残すために、`state.json` に残す */
  let seenDevContainers = [...(initial.dev_containers ?? [])];
  const devProbes: ProbeCache = new Map();
  let devRecheckedAt = 0;
  let devPollAtMs = 0;
  let devPolling = false;
  const devDeps: DevContainerDeps = { docker: collector.docker, uid: io.uid, collectorName: collector.name, signal };
  const devChoices = await readDevContainerChoices(dir);
  /** 持ち主が PC で自分のものとして選んだコンテナ。持ち主の判定に使う */
  let devAdded: ReadonlySet<string> = new Set(devChoices.added);
  /** 開発コンテナの会話への、画面からの送信と回答を、持ち主が PC で許しているか。最後に 2xx を受けた値と違えば、待たずに知らせる */
  let devInput = devChoices.input;
  let sentDevInput: boolean | null = null;
  /** この回に読めなかった開発コンテナ（会話のコンテナの ID）。問いと会話の今の状態が分からない */
  let devUnread: ReadonlySet<string> = new Set();
  const devRelay = createDevContainerRelay({
    ...devDeps,
    bundlePath: collector.bundlePath,
    choices: initial.dev_container_choices ?? [],
    onRecreated: (containerId) => {
      // 作り直したコンテナでは、同じ会話ログでもファイルの番号が変わる。中身の続きかは、直前の要約値で確かめる
      for (const record of records) if (record.container_id === containerId) Object.assign(record, { dev: 0, ino: 0 });
    },
    onProblem: (reason) => log("dev_container_problem", { reason }),
  });
  const devContainersDue = (): boolean => !muted && !paused && devContainers !== null && JSON.stringify(devContainers) !== sentDevContainers;
  /** 間隔が来ていれば、開発コンテナを調べ始める。終わりは待たず、会話の送信を止めない。一時停止の間と、会話を送らない設定では調べない */
  const pollDevContainers = (at: number): void => {
    if (muted || paused || devPolling || at < devPollAtMs) return;
    devPollAtMs = at + DEV_CONTAINERS_POLL_MS;
    devPolling = true;
    void (async () => {
      const { added, rechecked_at } = await readDevContainerChoices(dir);
      if (rechecked_at !== devRecheckedAt) devProbes.clear();
      devRecheckedAt = rechecked_at;
      devAdded = new Set(added);
      // 起動の後、収集コンテナをまだ読めていない間は、前に集めていたものを使う。画面で選んだものは、設置できているかを devRelay が決める
      const relayed = new Set(devRelay.choices().flatMap((c) => c.installed?.docker_container_id ?? []));
      const collected = (collectorLast?.containers.flatMap((c) => c.docker_container_id ?? []) ?? seenDevContainers.flatMap((c) => (c.shown ? [c.docker_container_id] : []))).filter((id) => !relayed.has(id));
      const hints = { added: devAdded, known: new Set(seenDevContainers.map((c) => c.docker_container_id)), collected: new Set(collected) };
      const scan = await scanDevContainers(devDeps, hints, devProbes);
      if (scan === null) return;
      devContainers = await devRelay.apply(scan, devAdded);
      // 中を一時的に見られなかったコンテナは、忘れずに残す
      const unread = seenDevContainers.filter((c) => scan.excluded.some((e) => e.id === c.docker_container_id && e.reason === "unreadable"));
      seenDevContainers = [...devContainers.map((c) => ({ docker_container_id: c.docker_container_id, shown: c.state === "shown" })), ...unread];
      if (devContainersDue()) waker.wake();
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("dev_containers_not_read", { reason: "error" });
      })
      .finally(() => {
        devPolling = false;
        // 調べている間に、持ち主が選び直した
        if (now() >= devPollAtMs) waker.wake();
      });
  };
  const secretReceiver = createSecretReceiver(() => waker.wake());
  /** 「前のセッションから続ける」で始めるセッションの引継ぎ文書の受け取りと、変わった写しの送り（session-handoffs.ts） */
  const handoffReceiver = createHandoffReceiver(() => waker.wake());
  const handoffSender = createHandoffSender();
  /** 相談の、push していない差分の送り（consultation-diffs.ts） */
  const diffSender = createDiffSender();
  // 入れ替える相手だけを状態ディレクトリへ残し、起こし直しても入れ替えを続ける。証明は残さない
  const cloudTokenKeeper = createCloudTokenKeeper(
    {
      now,
      onDue: () => waker.wake(),
      place: async (sessionId, tokens) => await sessionContainers.placeCloudTokens(sessionId, tokens),
      onChange: () => {
        cloudTokensChanged = true;
      },
    },
    initial.cloud_tokens ?? [],
  );
  /** PC の設定を、コンテナの NDF へ渡す（ndf-setting-changes.ts） */
  const settingsDelivery = createNdfSettingsDelivery();
  /** PC 本体のストレージの見張り（disk-space.md）。サーバーに届かなくても、一時停止の間も測り続ける */
  const storage = createStorageMonitor({ dir, io, docker: rawSessionDocker, ...(deps.settingsCat === undefined ? {} : { cat: deps.settingsCat }), now, logger, offline: () => lastHeartbeatAtMs === null || now() - lastHeartbeatAtMs > OFFLINE_AFTER_MS });
  /** 推移の記録のうち、サーバーへ送る行（つながり直した後の推移と出来事） */
  const storageLog = createStorageLogSender({ dir, now });
  /** PC の OS の通知。サーバーに届かなくても、Docker が止まっていても出す */
  const storageNotifier = createStorageNotifier({ dir, now, show: deps.osNotice ?? null, note: storage.note, hostname: () => hostname(), logger });
  /** これから止まる理由（スリープ・シャットダウン）。送り終えたら解く */
  let goingOffline: { readonly reason: PowerEvent; readonly atMs: number; readonly sent: () => void } | null = null;
  /** 止まる理由の待ちを解く（送れた・次の知らせが来た・止める） */
  const releaseOffline = (): void => {
    goingOffline?.sent();
    goingOffline = null;
  };
  const sessionContainers = createSessionManager({
    dir,
    machineId: initial.machine_id ?? "",
    docker: sessionDocker,
    collectorName: collector.name,
    collectorReplaced: runtimeContainer.open,
    bundlePath: collector.bundlePath,
    signal,
    now,
    containersAllowed,
    receiveSecrets: async (session) => (await secretReceiver.receive(session)).secrets,
    receiveGivenSecrets: secretReceiver.receive,
    receiveCloudTokens: cloudTokenKeeper.receive,
    receiveHandoff: handoffReceiver.receive,
    forgetCloudTokens: cloudTokenKeeper.forget,
    deliverSettings: async (sessionId, container) => await settingsDelivery.sync(sessionId, sessionSettingsReceiver(collector.docker, container, signal), await readPcSettings(io.env, io.home)),
    machineStopped: async () => await isMachineStopped(dir),
    onReport: () => waker.wake(),
    onProblem: (reason) => log("session_container_problem", { reason }),
    // プロジェクトのイメージに、どのコミットの Dockerfile を使うか（session-images.md の「守り」）
    onProjectDockerfile: (facts) => logger.info("session_project_dockerfile", facts),
    // 増えたときだけ呼ばれるので、間引かずに残す
    onOutOfMemory: (session_id, killed, total) => logger.warn("session_out_of_memory", { session_id, killed, total }),
    onTmpNotCleared: (session_id, left, kilobytes) => logger.warn("session_tmp_not_cleared", { session_id, left, kilobytes }),
    startsStopped: () => startsStopped(storage.stage()),
    beforeSidecar: async (sessionId) => await storageCleaner.release(sessionId),
  });
  /** 判断の要らない片付け（disk-space.md の「消し方」）。止まっているセッションも起こさずに片付け、サーバーに届かなくても続ける */
  const storageCleaner = createStorageCleaner({
    docker: sessionDocker,
    machineId: initial.machine_id ?? "",
    now,
    sessions: async () => (await sessionContainers.state()).sessions ?? [],
    logger,
    onCleaned: (summary) => void storage.note({ type: "cleaned", at: new Date(now()).toISOString(), ...summary }),
  });
  /** 判断の要る片付け（disk-space.md の「判断する AI」）。動いているセッションのオーガナイザーに先に頼み、返事が無ければ片付けの判断のコンテナに回す */
  const storageActions = createStorageActions({ docker: sessionDocker, machineId: initial.machine_id ?? "", runnerOf: (sessionId, command) => sessionContainers.runnerOf(sessionId, command) });
  const storageAsks = createStorageAsks({
    now,
    logger,
    sessions: async () => (await sessionContainers.state()).sessions ?? [],
    facts: storageActions.facts,
    execute: storageActions.execute,
    // セッションのオーガナイザーの会話へ、フロントの文と同じ道で置く。置いた文の ID はサーバーの入力に無いので、フロントの文の受け渡しに混ざらない
    send: async (sessionId, text) => {
      const organizer = lastOrganizerOf(sessionId);
      if (organizer === undefined) return false;
      const inputId = newId("inp", clock);
      const state = await messageOnce(collector, { container_id: sessionId, session_id: organizer.session.session_id }, { input_id: inputId, text });
      return state !== null && (state.message === inputId || state.handed === inputId);
    },
    // Claude Code の入ったイメージは、このマシンのセッションのコンテナのイメージを使う
    judge: createJudgeRunner({
      docker: sessionDocker,
      machineId: initial.machine_id ?? "",
      image: async () => {
        for (const { session_id } of (await sessionContainers.state()).sessions ?? []) {
          const found = await sessionDocker(["container", "inspect", "--format", "{{.Image}}", sessionNames(session_id, initial.machine_id ?? "").container], { timeoutMs: 30_000 }).catch(() => null);
          if (found?.code === 0 && found.stdout.trim() !== "") return found.stdout.trim();
        }
        return null;
      },
    }),
    record: async (line) => await storage.record(line),
    causes: () => storage.causes(),
  });
  const dockerHost = createDockerHost(io.platform);
  /** 満杯で Docker が止まる前に動いていたセッションの再開を、ハートビートで頼む */
  const resumes = createSessionResumes();
  const keeperDeps: ReserveKeeperDeps = {
    reserve: createReserve({ dir }),
    measure: storage.measureNow,
    dockerAlive: async () => (await rawSessionDocker(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 30_000 }).catch(() => null))?.code === 0,
    desktopRunning: dockerHost.desktopRunning,
    restartDocker: dockerHost.restartDocker,
    cleanup: sessionContainers.cleanup,
    runningSessions: async () => (await sessionContainers.state()).sessions?.filter((s) => s.state === "running").map((s) => s.session_id) ?? null,
    // 予備タンクを確かめた後に呼ばれる。次の間隔を待たずにハートビートを送り、利用者が Docker を終了した後と同じく、作業場所を確かめてからサーバーに再開を頼む
    resume: async (ids) => {
      logger.info("storage_sessions_resume_asked", { count: ids.length });
      interruptions.add(ids);
      resumes.ask(ids);
      waker.wake();
    },
    // 「休ませる」「終了する」で止めている間は、予備タンクを消さない（pc-stop.md）
    userStopped: async () => await isMachineStopped(dir),
    now,
    wait: async (ms) => await sleep(ms, signal),
    logger,
  };
  reserveKeeper ??= typeof deps.reserveKeeper === "function" ? deps.reserveKeeper(keeperDeps) : createReserveKeeper(keeperDeps);
  const keeper = reserveKeeper;
  /** 休ませた印か、止める途中の進みが変わって、まだサーバーに知らせていない（pc-stop.md） */
  let stopDue = false;
  const stopChanged = (): void => {
    stopDue = true;
    waker.wake();
  };
  const stopOrders = createStopOrders(
    {
      dir,
      machineId: initial.machine_id ?? "",
      collectorName: collector.name,
      docker: async (args, opts) => await rawSessionDocker(args, { ...opts, ...(signal === undefined ? {} : { signal }) }),
      reserveReady: async () => keeper.allowed(),
      // 端末へ出す文は、常駐では出さない。フロントは印と進みから文を作る
      out: () => undefined,
      now,
      wait: async (ms) => await sleep(ms),
      ...(signal === undefined ? {} : { signal }),
    },
    stopChanged,
    (kind) => log("pc_stop_failed", { kind }),
  );
  void stopOrders.recover();
  /** 操作せずに止まったセッションの見分けと再開（pc-stop.md の「操作せずに止まるとき」） */
  const interruptions = createInterruptions({
    dir,
    machineId: initial.machine_id ?? "",
    docker: sessionDocker,
    stop: { machineId: initial.machine_id ?? "", docker: rawSessionDocker, out: () => undefined, now, wait: async (ms) => await sleep(ms) },
    now,
    onChecked: () => {
      wakePending = true;
      waker.wake();
    },
    logger,
  });
  /** SIGTERM を受けた後の片付け。受けたらすぐ始める（送っている途中の要求が終わるのを待つと、与えられた時間を使い切る） */
  const endings: Promise<void>[] = [];
  const endWithOs = async (): Promise<void> => {
    // インストールか更新の入れ替えなら、セッションは止めない
    if ((await exists(join(dir, APPLY_PENDING_FILE))) || (await exists(join(dir, UPDATE_FILE)))) return;
    const done = new AbortController();
    await interruptions.osEnding(sleep(osEndMs(io.platform), done.signal)).finally(() => done.abort());
  };
  signal?.addEventListener(
    "abort",
    () => {
      if (signal.reason === "SIGTERM") endings.push(endWithOs().catch(() => logger.warn("sessions_not_stopped_for_os", {})));
    },
    { once: true },
  );
  let sessionInstructionsDue = false;
  /** セッションのエディターの中継へのつなぎ。起こす合図の WebSocket とも、要求を 1 本ずつ送る列とも別に動く */
  const editorLinks = createEditorLinks({
    exec: deps.editorExec ?? createIsolatedDockerExec(dir, io.env, io.home),
    ...(deps.editorConnect === undefined ? {} : { connect: deps.editorConnect }),
    container: (sessionId) => sessionNames(sessionId, initial.machine_id ?? "").container,
    log: (kind, fields) => log(kind, fields),
  });
  /** ミッションのセッションの git と gh を通す、GitHub の仲立ち（work-repository.md の「GitHub の仲立ち」）。*/
  const githubGate = await createGithubGate({
    ...(deps.githubFetch === undefined ? {} : { fetch: deps.githubFetch }),
    readToken: () => sessionContainers.githubToken(),
    now,
    store: {
      load: async () => JSON.parse((await readTextOrNull(join(dir, GITHUB_WRITES_FILE))) ?? "[]") as unknown,
      save: async (writes) => await writeFileAtomic(join(dir, GITHUB_WRITES_FILE), JSON.stringify(writes), 0o600),
    },
    onDue: () => waker.wake(),
    log: (kind, fields) => log(kind, fields),
  });
  let githubRequestsDue = false;
  // 起こしてから見つけたミッションのセッション。初めて見つけたら、効いている許可を受け取る
  const knownMissions = new Set<string>();
  const githubLinks = createGithubLinks({
    exec: deps.editorExec ?? createIsolatedDockerExec(dir, io.env, io.home),
    container: (sessionId) => sessionNames(sessionId, initial.machine_id ?? "").container,
    handle: (session, call) => githubGate.handle(session, call),
    log: (kind, fields) => log(kind, fields),
  });
  const ndfAuths = createNdfAuthManager({
    docker: collector.docker,
    stream: guardStream(deps.dockerStream ?? createStreamRunner("docker"), containersAllowed),
    authArgs: (command, build, name, onImage) => sessionContainers.authArgs(command, build, name, onImage),
    authHoldArgs: (name, seconds, onImage) => sessionContainers.authHoldArgs(name, seconds, onImage),
    authExecArgs: (name, command) => sessionContainers.authExecArgs(name, command),
    authHolds: () => sessionContainers.authHolds(),
    now,
    onReport: () => waker.wake(),
    // 理由のコードだけを残す。URL・コード・認証コードは書かない
    onProblem: (reason) => log("ndf_auth_problem", { reason }),
  });
  let authLoginsDue = false;
  // PC の認証情報を探す依頼があると知らされた。探した候補は、返し終えるまで持つ（値は持たない）
  let secretScansDue = false;
  let secretScanResults: SecretScanResult[] = [];
  // 転送の確定があると知らされた。受け取った確定は、値を送り終えるまで持つ（値は持たず、送る直前に読む）
  let secretTransfersDue = false;
  let secretDeliveries: SecretTransferOrder[] = [];
  const secretShell = deps.secretShell ?? loginShellReader(io.env["SHELL"], io.home);
  /** 動いているセッションのコンテナ。会話のコンテナの ID は、セッションの ID と同じ */
  const sessionPlaces = async (): Promise<SessionPlace[]> =>
    ((await sessionContainers.state()).sessions ?? []).flatMap((s) => (s.state === "running" ? [{ container_id: s.session_id, run: (command: string) => sessionContainers.runnerOf(s.session_id, command) }] : []));
  /** PC 本体の空きを測り、測り直すか古くなったら、動いているセッションの NDF へ渡す（disk-space.md の「NDF との受け渡し」） */
  let hostDiskDelivered: string | null = null;
  const tickStorage = async (): Promise<void> => {
    await storage.tick();
    // 利用者が休ませている間に Docker が止まっているのは、異常として知らせない
    const dockerStopped = keeper.dockerStopped() && !(await isMachineStopped(dir));
    await storageNotifier.tick({ stage: storage.stage(), reserveMissing: keeper.reserveMissing(), dockerStopped, dockerSettingsBlocked: storage.dockerSettingsBlocked(), report: storage.report() });
    const disk = storage.hostDisk();
    const key = disk?.measured_at ?? "none";
    if (key === hostDiskDelivered) return;
    hostDiskDelivered = key;
    const failed = await deliverHostDisk(await sessionPlaces(), disk);
    if (failed > 0) log("host_disk_not_delivered", { containers: failed });
  };
  /** 最後に読んだセッションのキュー（セッションの ID ごと）と、最後に 2xx を受けたその値（メモリ。起動の後に 1 回は送る） */
  const sessionQueues = new Map<string, SessionQueue>();
  const sentQueues = new Map<string, string>();
  /** GitHub から読めた、Issue の題と、止まった実行が済んだか。前の回に読めなかった理由も持つ（セッションの ID ごと） */
  const issueFacts = new Map<string, IssueFacts>();
  /** 持ち主が画面で詳細を開いている実行（最後のハートビートの応答。#1371）。そのセッションの読み取りで、その 1 件の工程ごとの経過を先に読む */
  let queueViewed: HeartbeatResponse["queue_run_viewed"] = undefined;
  /** 持ち主が進捗のパネルで開いている実行の会話の会話ログを送る（#1458）。会話ログのパスは、セッションのキューの読み取りで覚えたもの */
  // マシンの持ち主に効くフィーチャートグル。トグルで絞る機能を足すときに isOn で引く（#1750）
  const featureFlags = createFeatureFlagHolder();
  const runTalks = createRunTalkSender({
    pathOf: (sessionId, talk) => issueFacts.get(sessionId)?.talkPaths.get(talk) ?? null,
    read: (sessionId, path, offset) => readTalkOnce(collector, sessionId, path, offset),
    outside: (sessionId, talk) => issueFacts.get(sessionId)?.talksOutside.add(talk),
    now,
  });
  /** 待機モード（session-restarts.md の「待機モード」）。一時停止の間は測らない */
  const standby = createStandby(sessionContainers);
  const observeStandby = (containers: HeartbeatContainers | undefined): void => {
    if (paused || containers?.sessions === undefined) return;
    standby.observe(containers.sessions, sessionQueues, [...reported.values()].map(({ session }) => session), now());
  };
  const changedQueues = (): HeartbeatQueue[] => [...sessionQueues].flatMap(([session_id, queue]) => (sentQueues.get(session_id) === JSON.stringify(queue) ? [] : [{ session_id, queue }]));
  /** 持ち主が決めた同時実行の上限（ハートビートの応答）。受けるまでは割り振らない */
  let concurrencySettings: ConcurrencySettings | null = null;
  /** 各コンテナのスーパーバイザーに伝えた上限と、最後にスロットを渡したコンテナ（メモリ。読めなかったコンテナの数え方にだけ使う） */
  const appliedLimits = new Map<string, number>();
  let lastAllotted: string | null = null;
  /** 動いているセッションのコンテナのキューを、1 つずつ読む。読めなかったコンテナは前の値のまま */
  const readQueues = async (at: number): Promise<boolean> => {
    const running = ((await sessionContainers.state()).sessions ?? []).filter((s) => s.state === "running");
    let changed = false;
    const read = new Map<string, SessionQueue | null>();
    for (const { session_id } of running) {
      const known = issueFacts.get(session_id) ?? newIssueFacts();
      issueFacts.set(session_id, known);
      const mask = await sessionContainers.maskOf(session_id);
      const viewed = queueViewed?.session_id === session_id ? queueViewed : null;
      const queue = mask === null ? null : await readSessionQueue(collector.docker, sessionNames(session_id, initial.machine_id ?? "").container, at, known, mask, (reason) => log("session_queue_not_read", { session_id, reason }), signal, viewed);
      read.set(session_id, queue);
      if (queue === null || JSON.stringify(queue) === JSON.stringify(sessionQueues.get(session_id))) continue;
      sessionQueues.set(session_id, queue);
      changed = true;
    }
    for (const session_id of sessionQueues.keys()) if (!running.some((s) => s.session_id === session_id)) sessionQueues.delete(session_id);
    for (const session_id of issueFacts.keys()) if (!read.has(session_id)) issueFacts.delete(session_id);
    for (const session_id of appliedLimits.keys()) if (!read.has(session_id)) appliedLimits.delete(session_id);
    await balanceQueues(read);
    return changed;
  };
  /** 同時実行の上限を割り振り、変わったコンテナのキューに伝える（runner.md の「同時実行の上限」） */
  const balanceQueues = async (read: ReadonlyMap<string, SessionQueue | null>): Promise<void> => {
    if (concurrencySettings === null || read.size === 0) return;
    const chosen = limitsOf(concurrencySettings, await readDockerMemory(collector.docker, signal));
    // ストレージの抑制は半分、停止は今動いている数に固定する（disk-space.md の「段階と動き」）
    const limits = { ...chosen, machine: storageCap(storage.stage(), chosen.machine) };
    // 読めなかったコンテナは、前に読めたキューの上限を使っているとみなす
    const loads = [...read].map(([id, queue]) => (queue === null ? { ...loadOf(id, null), limit: sessionQueues.get(id)?.concurrency ?? null } : loadOf(id, queue)));
    const allotted = allot(loads, limits, appliedLimits, lastAllotted);
    lastAllotted = allotted.last;
    for (const load of loads) {
      const limit = allotted.limits.get(load.id);
      if (load.running === null || !load.planned || limit === undefined || limit === load.limit) continue;
      const applied = await applyLimit(collector.docker, sessionNames(load.id, initial.machine_id ?? "").container, limit, read.get(load.id)?.command ?? "supervisor", signal);
      if (applied === "applied") appliedLimits.set(load.id, limit);
      else if (applied === "failed") log("queue_concurrency_not_set", { reason: "failed" });
    }
  };
  /** ndf設定（ndf-settings.ts）。読み終わりは待たず、会話の送信を止めない */
  const ndfSettings = createNdfSettingsReader({ signal, onReading: () => waker.wake(), onProblem: () => log("ndf_settings_not_read", { reason: "error" }) });
  /** 持ち主が画面で見ている場所（最後のハートビートの応答）と、画面が場所を開いたと知らされたか */
  let settingsViewed: string | null = null;
  let settingsAsked = false;
  let settingsPollAtMs = 0;
  let settingsPolling = false;
  /** NDF の設定を読み、PC の設定を渡すコンテナ。動いているセッションのコンテナと、会話を表示している開発コンテナ */
  const settingsContainers = async () => {
    const running = ((await sessionContainers.state()).sessions ?? []).filter((s) => s.state === "running");
    return [
      ...running.map(({ session_id }) => {
        const { container } = sessionNames(session_id, initial.machine_id ?? "");
        return { place: session_id as string, run: sessionSettingsRunner(collector.docker, container, signal), receive: sessionSettingsReceiver(collector.docker, container, signal) };
      }),
      ...(containerScan?.containers ?? []).flatMap(({ container_id, docker_container_id: docker }) =>
        docker === undefined || isSessionContainer(container_id) || container_id === NDF_PC_PLACE || placeSeen.get(container_id)?.state !== "running"
          ? []
          : [{ place: container_id, run: devSettingsRunner(collector.docker, docker, signal), receive: devSettingsReceiver(collector.docker, docker, signal) }],
      ),
    ];
  };
  /** 画面で変えた値を PC のファイルへ書く。書いたら、待たずにコンテナへ渡して読み直す */
  const settingsWriter = createNdfSettingsWriter({
    pathOf: (scope) => pcSettingsPath(io.env, io.home, scope),
    runnerOf: async (files) => {
      const argsOf = await sessionContainers.settingsArgs();
      return argsOf === null ? null : pcSettingsRunner(collector.docker, argsOf, files, signal);
    },
    flagNamesPath: join(dir, "ndf-flag-names.json"),
    onResult: () => {
      settingsPollAtMs = 0;
      waker.wake();
    },
    onProblem: () => {
      if (signal?.aborted !== true) log("ndf_settings_not_written", { reason: "error" });
    },
  });
  /** リポジトリの変更を Pull Request にする。PC への書き込みを待たせないよう、別に進める */
  const settingPulls = createNdfSettingPulls({
    docker: collector.docker,
    argsOf: () => sessionContainers.settingsPullArgs(),
    runner: async () => {
      const argsOf = await sessionContainers.settingsArgs();
      return argsOf === null ? null : pcSettingsRunner(collector.docker, argsOf, {}, signal);
    },
    now,
    signal,
    onResult: () => waker.wake(),
    onProblem: () => {
      if (signal?.aborted !== true) log("ndf_settings_not_written", { reason: "pull" });
    },
  });
  /** まだ送っていない、ndf設定の変更の結果。無ければ null */
  const settingResults = (): NdfSettingResultsRequest | null => {
    const written = settingsWriter.results();
    const pulls = settingPulls.results();
    return pulls.length === 0 ? written : { results: [], ...written, pulls: [...pulls] };
  };
  let settingChangesDue = false;
  /** 読める場所。先に PC の設定を渡してから読む。コンテナと「PC だけ」（イメージがまだ無い間は出さない） */
  const settingsPlaces = async (): Promise<SettingsPlace[]> => {
    const argsOf = await sessionContainers.settingsArgs();
    const files = await readPcSettings(io.env, io.home);
    const containers = await settingsContainers();
    settingsDelivery.retain(containers.map(({ place }) => place));
    for (const { place, receive } of containers) await settingsDelivery.sync(place, receive, files);
    return [
      ...containers.map(({ place, run }) => ({ place, run, stamp: settingsDelivery.stampOf(place), undelivered: settingsDelivery.undeliveredOf(place) })),
      ...(argsOf === null ? [] : [{ place: NDF_PC_PLACE, stamp: JSON.stringify(files), run: pcSettingsRunner(collector.docker, argsOf, files, signal) }]),
    ];
  };
  /** 間隔が来ていれば、読むべき場所を調べて読み始める。一時停止の間は読まない */
  const pollSettings = (at: number): void => {
    if (paused || settingsPolling || at < settingsPollAtMs) return;
    settingsPollAtMs = at + RUNS_POLL_MS;
    settingsPolling = true;
    void (async () => ndfSettings.poll(await settingsPlaces(), settingsViewed, at))()
      .catch(() => {
        if (signal?.aborted !== true) log("ndf_settings_not_read", { reason: "error" });
      })
      .finally(() => {
        settingsPolling = false;
      });
  };
  /** この回で送るものが残っている会話ログ（`slotOf`）。会話ログごとの回の頭の大きさを持つ */
  let roundTargets = new Map<string, number>();
  let roundRemaining = false;

  // ---- WebSocket ----
  let socketUrlKnown = initial.socket_url !== undefined && initial.socket_url !== "";
  const socket: { handle: WakeHandle | null } = { handle: null };
  let wsRetryAtMs: number | null = socketUrlKnown && !muted ? now() : null;
  let wsFailures = 0;
  let wsNeedsHttp = false;
  /** 今の接続がつながった時刻。つながっていなければ無し */
  let wsOpenedAtMs: number | null = null;
  /** この起動で一度でもつながったか（次につながったときは、つなぎ直しである） */
  let wsEverOpened = false;
  const onMessage = (type: SocketMessage["type"]): void => {
    if (type === "input") inputsDue = true;
    else if (type === "session") sessionInstructionsDue = true;
    else if (type === "auth") authLoginsDue = true;
    else if (type === "update") runtimeUpdateDue = true;
    else if (type === "settings") settingsAsked = true;
    else if (type === "stop") stopDue = true;
    else wakePending = true;
    waker.wake();
  };
  const startConnect = (): void => {
    socket.handle?.close();
    wsRetryAtMs = Number.POSITIVE_INFINITY; // つなぐ間は、次を選ばない
    socket.handle = connectWake(ctx, onMessage, {
      ...(deps.pingMs === undefined ? {} : { pingMs: deps.pingMs }),
      ...(deps.pongTimeoutMs === undefined ? {} : { pongTimeoutMs: deps.pongTimeoutMs }),
      onOpen: () => {
        wsFailures = 0;
        wsOpenedAtMs = now();
        logger.info("wake_connected", { reconnect: wsEverOpened });
        // 切れている間に届いた入力の合図は失われているので、次の間隔を待たずに読む
        if (wsEverOpened) inputsDue = true;
        wsEverOpened = true;
        waker.wake();
      },
      onClosed: (info) => {
        socket.handle = null;
        const at = now();
        logger.info("wake_closed", { reason: info.reason, ...(info.status === undefined ? {} : { status: info.status }), ...(wsOpenedAtMs === null ? {} : { connected_ms: at - wsOpenedAtMs }) });
        wsOpenedAtMs = null;
        if (info.status === 401) {
          // 要求の nonce が古い。次の HTTP の応答で nonce を受けてからつなぐ
          wsNeedsHttp = true;
        } else if (info.status === 426) {
          wsRetryAtMs = null; // HTTP の要求の 426 で止まる
        } else if (info.status === 429) {
          const wait = Math.min((info.retryAfterSeconds ?? 60) * 1000, 86_400_000);
          blockedUntilMs = Math.max(blockedUntilMs, at + wait);
          wsRetryAtMs = at + wait;
        } else {
          if (info.everOpened) wsFailures = 0;
          wsRetryAtMs = at + wakeBackoffMs(wsFailures);
          wsFailures += 1;
        }
        waker.wake();
      },
    });
  };

  // ---- ファイルの監視 ----
  const stopWatching = watchFiles([join(dir, PAUSED_FILE), join(dir, PAUSE_LOG_FILE)], () => waker.wake());

  /** 送っていないバイト列がありそうか（会話ログの大きさが送信済みのオフセットより大きい）。行の途中で止まっている間は数えない */
  const approxPending = (): boolean =>
    allConvs().some((conv) => {
      const slot = slotOf(conv);
      if (deferredKeys.has(slot)) return true;
      const rec = conv.record;
      if (rec.sent_offset > 0 && (rec.dev !== conv.dev || rec.ino !== conv.ino)) return true;
      return conv.size > rec.sent_offset && stalledSize.get(slot) !== conv.size;
    });

  const openQuestions = (containerId: string, sessionId: string): string[] =>
    questions
      .filter((q) => q.open && q.container_id === containerId && q.session_id === sessionId)
      .map((q) => q.question_id)
      .slice(-OPEN_QUESTIONS_MAX);
  /** その会話か、続きを受けた前の会話が `ndf ask` で出し、回答を待っている質問があるか。要対応に数える */
  const asksWaiting = ({ containerId, sessionId, continues = [] }: SessionNotice): boolean => {
    const sessionIds = [...continues, sessionId];
    return placeApprovals?.some((place) => place.container_id === containerId && place.approvals.some((approval) => approval.asker != null && sessionIds.includes(approval.asker))) === true;
  };
  const noticeKey = (notice: SessionNotice): string => keyOf(notice.containerId, notice.sessionId);
  const processKeyOf = (notice: SessionNotice): string => JSON.stringify([noticeKey(notice), notice.process]);
  const endedSignature = (notice: SessionNotice): string => JSON.stringify(["ended", notice.process]);
  /** 終わりの hook が来ないまま、プロセスが無くなった会話か。同じプロセスは戻らないので、一度確かめたら確かめ直さない */
  const isGone = (notice: SessionNotice): boolean =>
    notice.process !== undefined && (goneProcesses.has(processKeyOf(notice)) || reported.get(noticeKey(notice))?.signature === endedSignature(notice));
  /** 会話の手元の様子。最後に知らせたときから変われば、次の間隔を待たずにハートビートを送る */
  const signatureOf = (notice: SessionNotice): string =>
    isGone(notice) ? endedSignature(notice) : JSON.stringify([notice.process ?? null, notice.working === true, notice.workingSince ?? null, notice.background ?? null, openQuestions(notice.containerId, notice.sessionId), asksWaiting(notice)]);
  const isUnreported = (notice: SessionNotice): boolean => reported.get(noticeKey(notice))?.signature !== signatureOf(notice);

  /** 会話ごとの Claude Code のプロセスがまだあるかを確かめる。確かめられなかったものは、どちらの集まりにも入れない */
  const checkProcesses = async (places: readonly HeartbeatPlace[]): Promise<void> => {
    aliveProcesses.clear();
    const notices = reportedAll().filter((notice) => !isGone(notice));
    const readStarts = async (containerId: string, pids: readonly number[]): Promise<ReadonlyMap<number, string | null> | null> => {
      const place = places.find((p) => p.container_id === containerId);
      const dockerId = containerScan?.containers.find((c) => c.container_id === containerId)?.docker_container_id;
      // どの Docker のコンテナか分からなければ、止まったかも確かめられない
      if (place === undefined || dockerId === undefined) return null;
      return place.state === "running" ? await containerProcesses(collector, dockerId, pids) : new Map(pids.map((pid) => [pid, null]));
    };
    await Promise.all(
      [...new Set(notices.map((notice) => notice.containerId))].map(async (containerId) => {
        const here = notices.flatMap((notice) => (notice.containerId === containerId && notice.process !== undefined ? [{ key: processKeyOf(notice), process: notice.process }] : []));
        if (here.length === 0) return;
        const starts = await readStarts(containerId, here.map((item) => item.process.pid));
        for (const { key, process: { pid, started } } of here) {
          const now = starts?.get(pid);
          if (now !== undefined) (now === started ? aliveProcesses : goneProcesses).add(key);
        }
      }),
    );
  };
  /** 動いているセッションのコンテナが人を待っているかを見る。端末の選択画面の答え（閉じてよいお知らせは閉じる）と、コマンドのブラウザーでの承認 */
  const checkWaits = async (sessions: NonNullable<HeartbeatContainers["sessions"]>): Promise<void> => {
    const running = sessions.filter(({ state }) => state === "running").map(({ session_id }) => session_id);
    // 問いの選択肢も選択画面に見えるので、問いが開いている間の時刻は、次に出る選択画面へ引き継がない
    const sinceOf = (id: string, role: TerminalRole): string => (questions.some((q) => q.open && q.container_id === id) ? undefined : waitingTerminals[role].get(id)) ?? new Date(now()).toISOString();
    const settle = (role: TerminalRole) => Promise.all(running.map(async (id) => ((await settleTerminal(sessionContainers.runnerOf(id, "tmux"), role)) ? [[id, sinceOf(id, role)] as const] : [])));
    const [organizer, butler, approvals] = await Promise.all([
      settle("organizer"),
      settle("butler"),
      Promise.all(
        running.map(async (id) => {
          const found = await readBrowserApproval(sessionContainers.runnerOf(id, "sh"), now());
          return found === null ? [] : [[id, found] as const];
        }),
      ),
    ]);
    waitingTerminals = { organizer: new Map(organizer.flat()), butler: new Map(butler.flat()) };
    browserApprovals = new Map(approvals.flat());
  };
  /** 知らせる会話の状態。確かめられない間は、最後に知らせた状態と時刻のままにする。一度も確かめられていなければ、分からない */
  const sessionStateOf = (notice: SessionNotice, at: string): HeartbeatSession["state"] => {
    if (notice.process === undefined) return undefined;
    if (isGone(notice)) return { kind: "ended", at };
    if (!aliveProcesses.has(processKeyOf(notice))) {
      const last = reported.get(noticeKey(notice))?.session.state;
      return last?.kind === "ended" ? undefined : last;
    }
    // 人が話す会話にだけ載せる。同じコンテナの ndf run の会話に載せると、1 つの承認が 2 つ並ぶ
    const approval = notice.role === "organizer" ? browserApprovals.get(notice.containerId) : undefined;
    const browser = approval === undefined ? {} : { browser_approval: approval };
    if (openQuestions(notice.containerId, notice.sessionId).length > 0 || asksWaiting(notice)) return { kind: "asking", at, ...browser };
    // 端末は会話の役ごとに分かれるので、バトラーの端末の待ちをオーガナイザーの会話に付けない（#1473）
    const choiceSince = waitingTerminals[terminalRoleOf(notice.role)].get(notice.containerId);
    const terminal = choiceSince === undefined ? {} : { terminal_waiting: true as const, terminal_waiting_since: choiceSince };
    const { working, workingSince, background } = notice;
    if (working === true) return { kind: "working", at, ...terminal, ...browser, ...(workingSince === undefined ? {} : { since: new Date(workingSince).toISOString() }) };
    return { kind: "waiting", at, ...terminal, ...browser, ...(background === undefined ? {} : { background: { count: background.count, since: new Date(background.since).toISOString() } }) };
  };
  /** 知らせた後にセッションファイルが消えた会話。その置き場の今のセッションファイルを読めていないものは除く */
  const vanished = (): ReportedSession[] => {
    if (containerScan === null) return [];
    const current = new Set(reportedAll().map(noticeKey));
    const rejected = containerScan.rejected.filter((item) => item.scope === "session");
    return [...reported.values()].filter(({ session: { container_id, session_id } }) => {
      if (current.has(keyOf(container_id, session_id))) return false;
      // 起動の後、収集コンテナをまだ一度も読めていない
      if (collectorLast === null && !devRelay.knows(container_id)) return false;
      // 読めないセッションファイルは、どの会話のものか分からない
      return !rejected.some((item) => item.containerId === container_id && (item.sessionId === session_id || (item.sessionId === "" && item.reason === "unreadable")));
    });
  };
  /** セッションのコンテナの、最後に知らせた人の話す会話 */
  const lastOrganizerOf = (containerId: string): ReportedSession | undefined =>
    [...reported.values()]
      .filter(({ session }) => session.container_id === containerId && session.role === "organizer")
      .reduce<ReportedSession | undefined>((last, one) => (last === undefined || Date.parse(one.session.started_at) > Date.parse(last.session.started_at) ? one : last), undefined);
  /** 再開したが、会話の始まる前に端末が選択画面（ログイン・フォルダの信頼など）で止まっている会話。セッションファイルはまだ無いか、前のプロセスのもの */
  const blockedSessions = (): ReportedSession[] =>
    [...waitingTerminals.organizer.keys()].flatMap((id) => (reportedAll().some((notice) => notice.containerId === id && notice.role === "organizer" && !isGone(notice)) ? [] : (lastOrganizerOf(id) ?? [])));
  const isBlocked = (containerId: string, sessionId: string): boolean => blockedSessions().some(({ session }) => session.container_id === containerId && session.session_id === sessionId);
  /** 終わったことを、もう 1 度だけ知らせる会話 */
  const endedSessions = (): ReportedSession[] => vanished().filter(({ session }) => session.state?.kind !== "ended" && !isBlocked(session.container_id, session.session_id));
  const inputPlan = (): { results: InputResult[]; answers: AnswerInput[]; messages: MachineInput[] } => {
    const stopped = inputs.flatMap(({ input_id }): InputResult[] => {
      const state = interrupted.get(input_id);
      return state === undefined ? [] : [{ input_id, state }];
    });
    // 読めていない間は、問いと会話の今の状態が分からないので、渡さずに待つ
    const readNow = ({ container_id }: MachineInput): boolean => (devRelay.knows(container_id) ? !devUnread.has(container_id) : collectorOk);
    const known = inputs.filter(readNow);
    const answers = planAnswers(known, questions);
    const messages = planMessages(known, messageStates, { ...relayed.view(now()), lost: (inputId) => lostMessages.has(inputId) });
    // 添えた画像を渡せないと決まった文は、文だけを渡さずに、届いていないと返す
    const imageless = messages.place.filter(({ input_id }) => messageImages.failed(input_id));
    const results = [...answers.results, ...messages.results, ...imageless.map(({ input_id }): InputResult => ({ input_id, state: "failed", failure: "not_delivered" }))];
    // 持ち主が PC で許していない開発コンテナの会話へは、何も置かずに断る。許しを取り消す前に渡ったものは、渡したと返す
    const isRefused = (input: MachineInput): boolean => !devInput && !isSessionContainer(input.container_id);
    const refused = inputs.flatMap((input): InputResult[] => {
      if (!isRefused(input) || input.interrupt === true || (input.state !== "pending" && !readNow(input))) return [];
      if (results.some((r) => r.input_id === input.input_id && r.state === "delivered")) return [{ input_id: input.input_id, state: "delivered" }];
      // 渡し始めた文は、hook が受け取ったかもしれない
      return [{ input_id: input.input_id, state: "failed", ...(input.question_id === null ? { failure: input.state === "pending" ? "not_delivered" : "unconfirmed" } : {}) }];
    });
    const refusedIds = new Set(inputs.filter(isRefused).map((input) => input.input_id));
    const allowed = (input: { input_id: string }): boolean => !refusedIds.has(input.input_id);
    // 命令の結果は、サーバーの今の状態と同じなら返さない（claimed を記せた後）
    const commanded = inputs.flatMap(({ input_id, state }): InputResult[] => {
      const result = commandReports.get(input_id);
      return result === undefined || result.state === state ? [] : [result];
    });
    return { results: [...stopped, ...commanded.filter(allowed), ...results.filter(allowed), ...refused], answers: answers.place.filter(allowed), messages: messages.place.filter((input) => allowed(input) && !imageless.includes(input)) };
  };
  /** 読み直した状態で、hook が受け取ったのに会話ログに載らないまま時間の過ぎた文を覚える。端末が選択画面で止まっている間は、答えると載るので数え直す */
  const noteHanded = async (): Promise<void> => {
    for (const { container_id, session_id, handed, landed } of messageStates) {
      if (handed === null || landed === true || lostMessages.has(handed)) continue;
      const since = handedSince.get(handed) ?? now();
      handedSince.set(handed, since);
      if (now() - since < LANDING_WAIT_MS) continue;
      // 答えた直後でまだ載っていないことがあるので、最後のハートビートの前に止まっていたときも数え直す
      const role = terminalRoleOf(reportedAll().find((notice) => notice.containerId === container_id && notice.sessionId === session_id)?.role);
      const blocked = waitingTerminals[role].has(container_id) || (isSessionContainer(container_id) && (await terminalAwaitsChoice(sessionContainers.runnerOf(container_id, "tmux"), role)));
      if (blocked) handedSince.set(handed, now());
      else lostMessages.add(handed);
    }
  };
  const putAnswerAt = (input: AnswerInput, answer: QuestionAnswer | null): Promise<boolean> =>
    devRelay.knows(input.container_id) ? devRelay.answer(devAdded, input, answer) : answerOnce(collector, input, answer);
  const putMessageAt = async (input: MachineInput, message: SessionMessage | null): Promise<boolean> => {
    const { container_id, session_id } = input;
    const state = await (devRelay.knows(container_id) ? devRelay.message(devAdded, input, message) : messageOnce(collector, input, message));
    if (state === null) return false;
    messageStates = [...messageStates.filter((known) => known.container_id !== container_id || known.session_id !== session_id), { container_id, ...state }];
    return true;
  };
  /** 文に添えた画像の受け取り。取れなければ、入力を受け取り直して、新しい取り出し先で試す */
  const messageImages = createMessageImages({
    place: (input, image) => (devRelay.knows(input.container_id) ? devRelay.image(devAdded, input, image) : imageOnce(collector, input, image)),
    onSettled: (result, { session_id }) => {
      if (result === "retry") inputsDue = true;
      if (result !== "ready") log("message_image_not_placed", { session_id, reason: result });
      waker.wake();
    },
    signal,
  });
  /** claimed を記した答えと文を、待っている hook へ渡す。渡せなければ、次の繰り返しでもう一度試す */
  const placeInputs = async (): Promise<void> => {
    const plan = inputPlan();
    for (const input of plan.messages) {
      const paths = messageImages.pathsFor(input);
      if (paths === null) continue;
      // この 1 行の形は、画面も会話ログから読み分ける。エージェントが組んだ文には人の印を付けない（packages/contracts/src/hook-notice.ts）
      const from = inputMark(ownerName, input.origin);
      if (!(await putMessageAt(input, { input_id: input.input_id, text: [from, ...input.answers, ...paths.map((path, i) => imageLineOf(i + 1, path))].join("\n") }))) log("message_not_placed", { session_id: input.session_id });
    }
    for (const input of plan.answers) {
      if (placedInputs.has(input.input_id)) continue;
      if (await putAnswerAt(input, { input_id: input.input_id, answers: input.answers })) placedInputs.add(input.input_id);
      else log("answer_not_placed", { session_id: input.session_id });
    }
  };

  /** 動いているセッションのコンテナの hook が写した引継ぎ文書を、1 つずつ読む。読めなかったセッションは前の値のまま。変わったものがあれば真 */
  const readHandoffs = async (): Promise<boolean> => {
    const sessions = (await sessionContainers.state()).sessions ?? [];
    handoffSender.keep(new Set(sessions.map((s) => s.session_id)));
    let changed = false;
    for (const { session_id } of sessions.filter((s) => s.state === "running")) {
      const read = await readHandoffNote(collector.docker, runtimeContainer.open() ? RUNTIME_CONTAINER : collector.name, session_id, signal);
      if (read === null || !handoffSender.update(session_id, read.handoffs)) continue;
      changed = true;
      // 本文と名前は残さない。上限を超えた文書の数だけを残す
      if (read.tooLarge > 0) log("session_handoff_too_large", { session_id, count: read.tooLarge });
    }
    return changed;
  };

  /** 動いている相談の、push していない差分を読む。相談でないセッションと、読めなかった相談は前の値のまま */
  const readDiffs = async (): Promise<boolean> => {
    const sessions = (await sessionContainers.state()).sessions ?? [];
    diffSender.keep(new Set(sessions.map((s) => s.session_id)));
    let changed = false;
    for (const { session_id } of sessions.filter((s) => s.state === "running")) {
      const diff = await sessionContainers.consultationDiff(session_id);
      if (diff !== undefined && diffSender.update(session_id, diff)) changed = true;
    }
    return changed;
  };

  /** 受け取った応答の停止を、すぐに行う。行えなかったものは手元で捨てる（持ち続けると後の応答を止める。渡せる間は、サーバーがまた渡す） */
  const interruptResponses = async (): Promise<void> => {
    for (const input of inputs.filter((i) => i.interrupt === true && !interrupted.has(i.input_id))) {
      const notice = reportedAll().find((n) => n.containerId === input.container_id && n.sessionId === input.session_id);
      const state = paused || notice === undefined || !isSessionContainer(notice.containerId) ? null : await interruptResponse(sessionContainers.runnerOf(notice.containerId, "sh"), notice);
      if (state !== null) interrupted.set(input.input_id, state);
      else {
        inputs = inputs.filter((i) => i !== input);
        log("response_not_interrupted", { session_id: input.session_id });
      }
    }
  };

  /** 命令の入力を打つ先の会話の、端末の様子。渡す先の会話が無ければ gone。切り替えの途中・停止の間・作業の途中・選択肢を出している間は待つ */
  const commandTerminalOf = async (notice: SessionNotice | undefined, awaited: boolean): Promise<CommandSituation["terminal"]> => {
    if (paused || !collectorOk) return "wait";
    if (notice === undefined) return awaited ? "wait" : "gone";
    if (notice.role !== "organizer" || !isSessionContainer(notice.containerId) || notice.process === undefined) return "gone";
    if (notice.working === true || waitingTerminals.organizer.has(notice.containerId)) return "wait";
    return await commandTerminal(sessionContainers.runnerOf(notice.containerId, "tmux"));
  };
  /** 同じコンテナで、ほかのオーガナイザーの会話が最後に始まった時刻。`/clear` が動いたかを見る */
  const organizerStartedAfter = (containerId: string, sessionId: string): number | undefined =>
    reportedAll()
      .filter((n) => n.containerId === containerId && n.role === "organizer" && n.sessionId !== sessionId)
      .reduce<number | undefined>((last, n) => Math.max(last ?? 0, Date.parse(n.startedAt)), undefined);
  /** 受け取った許す命令を、端末へ打ち込む（machine-inputs.md の「端末へ打ち込む決まり」）。結果は次に返す */
  const typeCommands = async (): Promise<void> => {
    const view = relayed.view(now());
    // 返していない結果のある入力は、返すまで次へ進めない
    for (const input of inputs.filter((i) => i.command === true && (commandReports.get(i.input_id)?.state ?? i.state) === i.state)) {
      const report = (result: Omit<InputResult, "input_id">): void => void commandReports.set(input.input_id, { input_id: input.input_id, ...result });
      // 受けた文をそのまま打たず、許す命令の形に読めたものだけを組み直して打つ
      const parsed = input.answers.length === 1 ? parseBuiltinCommand(input.answers[0] ?? "") : null;
      if (parsed === null) {
        report({ state: "failed", failure: "not_delivered" });
        continue;
      }
      const typed = typedCommands.get(input.input_id);
      const target = { ...input, session_id: typed?.sessionId ?? view.currentOf(input) };
      const notice = reportedAll().find((n) => n.containerId === target.container_id && n.sessionId === target.session_id && !isGone(n));
      const step = commandStep(input, {
        terminal: input.state === "pending" ? await commandTerminalOf(notice, view.awaited(target)) : "wait",
        claimed: claimedCommands.has(input.input_id),
        typed,
        compactedAt: compactedAt.get(keyOf(target.container_id, target.session_id)),
        clearedAt: organizerStartedAfter(target.container_id, target.session_id),
        now: now(),
      });
      if (step.kind === "report") {
        report(step.result);
        if (step.result.state === "claimed") claimedCommands.add(input.input_id);
        continue;
      }
      if (step.kind === "wait") continue;
      // claimed を記した後に、もう一度端末を見てから 1 度だけ打つ。打てなければ渡す前に戻す
      claimedCommands.delete(input.input_id);
      const again = await commandTerminalOf(notice, false);
      if (notice === undefined || again === "gone" || again === "draft") {
        report({ state: "failed", failure: "not_delivered" });
        continue;
      }
      const result = again === "ready" ? await typeCommand(sessionContainers.runnerOf(notice.containerId, "sh"), notice, commandLineOf(parsed)) : "busy";
      if (result === "typed" || result === "half") typedCommands.set(input.input_id, { command: parsed.command, at: now(), sessionId: target.session_id });
      if (result === "half") report({ state: "failed", failure: "unconfirmed" });
      else if (result !== "typed") report({ state: "pending" });
      if (result !== "typed") log("command_not_typed", { session_id: input.session_id, reason: result });
    }
  };

  /** 次に送る承認資料。サーバーが求めたもののうち、今も待っているもの */
  /** そのコンテナのオーガナイザーとバトラーの会話（続きを受けた前の会話を含む）。`ndf ask` の質問を出した者を見分ける（#1385） */
  const askersOf = (containerId: string): Askers =>
    new Map(reportedAll().flatMap(({ containerId: id, role, continues, sessionId }) => (id === containerId && role !== "conductor" ? [...(continues ?? []), sessionId].map((one) => [one, role] as const) : [])));
  const nextApproval = () => sessionApprovalDue(wantedApprovals, placeApprovals ?? [], rejectedApprovals, askersOf);
  const buildView = (at: number, quiet: boolean): SendView => {
    const connected = socket.handle?.connected() === true;
    const unreported =
      (!paused && changedQueues().length > 0) ||
      stopDue ||
      devContainersDue() ||
      devInput !== sentDevInput ||
      waitingNow() !== sentWaiting ||
      goingOffline !== null ||
      endedSessions().length > 0 ||
      reportedAll().some((notice) => (isUnreported(notice) || unsentCommandsOf(notice) !== undefined) && !isBlocked(notice.containerId, notice.sessionId));
    return {
      lastRequestAtMs,
      lastRequestKind,
      lastHeartbeatAtMs,
      blockedUntilMs,
      backoffs,
      chunksBlockedUntilMs,
      paused: quiet,
      wsConnected: connected,
      wsRetryAtMs: socketUrlKnown && !quiet ? wsRetryAtMs : null,
      hasPending: approxPending(),
      roundRemaining,
      wakePending,
      unreported,
      inputsDue,
      resultsDue: inputPlan().results.length > 0,
      // 会話を送らない設定（muted）でも、答えは渡す
      answersDue: !paused && answersDue,
      answerResultsDue: !paused && answerRunner.results().length > 0,
      triagesDue: !paused && triages.next().length > 0,
      githubRequestsDue: !paused && (githubRequestsDue || githubGate.next() !== null),
      secretPlansDue: !paused && secretPlans.next() !== null,
      sessionInstructionsDue: !paused && sessionInstructionsDue,
      sessionReportsDue: !paused && sessionContainers.reports().length > 0,
      sessionSecretsDue: !paused && secretReceiver.due(),
      cloudTokensDue: !paused && cloudTokenKeeper.due(),
      sessionHandoffDue: !paused && handoffReceiver.due(),
      sessionHandoffsDue: !paused && handoffSender.next() !== null,
      consultationDiffsDue: !paused && diffSender.next() !== null,
      authLoginsDue: !paused && authLoginsDue,
      authReportsDue: !paused && (ndfAuths.reports().length > 0 || ndfAuths.statuses() !== undefined),
      secretScansDue: !paused && secretScansDue,
      secretScanResultsDue: !paused && secretScanResults.length > 0,
      secretTransfersDue: !paused && secretTransfersDue,
      secretDeliveriesDue: !paused && secretDeliveries.length > 0,
      approvalDue: !paused && nextApproval() !== null,
      runtimeUpdateDue: runtimeUpdateDue || updater.due(),
      settingsDue: !paused && ndfSettings.due() !== null,
      settingsAsked: !paused && settingsAsked,
      resumesDue: !paused && resumes.due(),
      settingChangesDue: !paused && settingChangesDue,
      settingResultsDue: !paused && settingResults() !== null,
      runTalkDue: !paused && !muted && runTalks.due(),
      intervalMs: connected ? intervalMs : Math.min(intervalMs, DISCONNECTED_INTERVAL_MS),
      lastRoundAtMs,
    };
  };

  /** 応答の値（間隔・WebSocket の URL）を取り込む。2xx の後 */
  const afterOk = async (): Promise<void> => {
    const state = await readState(dir);
    if (state?.request_interval_seconds !== undefined) intervalMs = state.request_interval_seconds * 1000;
    if (state?.socket_url !== undefined && state.socket_url !== "") {
      socketUrlKnown = true;
      if (wsRetryAtMs === null && !muted) wsRetryAtMs = now();
    }
    if (wsNeedsHttp) {
      wsNeedsHttp = false;
      wsRetryAtMs = now();
    }
    retryDelayMs = REQUEST_SPACING_MS;
    backoffs.delete(lastRequestKind);
    lastOkAtMs = now();
    signingFailed = null;
    clockSkews = 0;
  };

  type Step = { exit: number } | { exit?: undefined };

  /** 直前に送った要求（`lastRequestKind`）の、送れなかった結果を扱う。止めるときは終了コードを返す */
  const handleFailure = (result: SendFailure): Step => {
    const at = now();
    switch (result.kind) {
      case "outdated":
        stopReason = "outdated";
        log("runtime_outdated", { min_version: result.outdated });
        io.err("nd ランタイムを更新してください");
        return { exit: EXIT_OUTDATED };
      case "stopped":
        stopReason = result.reason;
        if (result.reason === "clock_skew" && clockSkews < CLOCK_SKEW_TRIES) {
          // スリープから戻った直後は、OS がまだ時計を合わせていないことがある
          clockSkews += 1;
          blockedUntilMs = Math.max(blockedUntilMs, at + CLOCK_SKEW_RETRY_MS);
          log("clock_skew_waiting");
          return {};
        }
        log("stopped", { reason: result.reason, status: result.status });
        io.err(result.reason === "clock_skew" ? "PC の時計を合わせてください" : "フロントで登録し直してください");
        return { exit: result.exitCode };
      case "limited": {
        const until = at + result.retryAfterSeconds * 1000;
        if (result.limited === "request_limit") blockedUntilMs = Math.max(blockedUntilMs, until);
        else chunksBlockedUntilMs = Math.max(chunksBlockedUntilMs, until);
        limited = { kind: result.limited, untilMs: until };
        log("limited", { reason: result.limited, retry_after: result.retryAfterSeconds });
        return {};
      }
      case "retry":
      case "rejected": {
        // つながらない・5xx・拒み: 送信済みのオフセットを進めず、間隔を倍にして 60 秒まで延ばす。
        // つながらないときはどの種類も通らないので全部を、応答があったときは失敗した種類だけを待たせる
        const doubled = (delayMs: number): number => Math.min(delayMs * 2, RETRY_MAX_MS);
        if (result.kind === "retry" && result.reason === "network") {
          retryDelayMs = doubled(retryDelayMs);
          blockedUntilMs = Math.max(blockedUntilMs, at + retryDelayMs);
        } else {
          const delayMs = doubled(backoffs.get(lastRequestKind)?.delayMs ?? REQUEST_SPACING_MS);
          backoffs.set(lastRequestKind, { untilMs: at + delayMs, delayMs });
        }
        log("send_failed", { kind: lastRequestKind, reason: result.kind === "retry" ? result.reason : String(result.status) });
        return {};
      }
    }
  };

  /** 種類を覚えて 1 回送り、応答を読む。形の違う応答は `UNREADABLE` にする */
  const exchange = async <T>(kind: SendView["lastRequestKind"], route: MachineRoute, body: unknown, shape: z.ZodType<T>): Promise<{ data: T; failed: null } | { data: null; failed: SendFailure }> => {
    lastRequestAtMs = now();
    lastRequestKind = kind;
    const result = await sendSigned(route, body, ctx);
    if (result.kind !== "ok") return { data: null, failed: result };
    const parsed = shape.safeParse(result.body);
    return parsed.success ? { data: parsed.data, failed: null } : { data: null, failed: UNREADABLE };
  };
  /** 1 回のやり取りを終える */
  const finish = async (failed: SendFailure | null): Promise<Step> => {
    if (failed !== null) return handleFailure(failed);
    await afterOk();
    return {};
  };

  /**
   * ハートビートの `places`（開発コンテナの置き場）。収集コンテナで読めなかった回と `docker ps` を打てなかった回は載せない（サーバーは前の値を保つ）。
   * 状態は `container.json` の Docker のコンテナの ID を `docker ps -a` と照合して決め、`container.json` が無ければ前の値か `running` にする
   */
  const heartbeatPlaces = async (): Promise<HeartbeatPlace[] | undefined> => {
    // 一時停止の間は places を載せない（サーバーは前の値を保つ）。収集コンテナへも何も打たない
    if (muted || paused || containerScan === null) return undefined;
    // 画面で選んだ開発コンテナがあれば、収集コンテナを読めない回も、前に読めた置き場と合わせて載せる。収集コンテナをまだ読めていなければ、その置き場が消えたと伝えないよう載せない
    if (!collectorOk && !(usesDevRelay() && (collectorLast !== null || collectorState === "not_used"))) return undefined;
    const states = await dockerContainerStates(collector);
    if (states === null) return undefined;
    const at = now();
    const places = containerScan.containers.slice(0, PLACES_MAX).map((container): HeartbeatPlace => {
      const previous = placeSeen.get(container.container_id);
      const docker = container.docker_container_id;
      const state: HeartbeatPlace["state"] = docker === undefined ? (previous?.state ?? "running") : (states.get(docker) ?? "removed");
      const seenAt = state === "running" ? at : (previous?.at ?? container.changed_at ?? at);
      // 初めて見た置き場は、ディレクトリの変更の時刻を変わった時刻にする
      const changedAt = previous === undefined ? (container.changed_at ?? at) : previous.state === state ? previous.changedAt : at;
      placeSeen.set(container.container_id, { at: seenAt, state, changedAt });
      return { container_id: container.container_id, container_name: container.container_name, state, last_seen_at: new Date(seenAt).toISOString() };
    });
    lastPlaces = places;
    return places;
  };

  const heartbeatBody = (places: HeartbeatPlace[] | undefined, unverified: boolean): HeartbeatRequest => {
    const readAt = new Date(now()).toISOString();
    const storageReport = storage.report();
    const settingsBlocked = storage.dockerSettingsBlocked();
    const names = new Map((containerScan?.reported ?? []).map((n) => [keyOf(n.containerId, n.sessionId), n.containerName]));
    // 一時停止の間は、在ることも送らない（sessions と statuses を空にする）
    const quiet = muted || paused;
    const ended = endedSessions().map(({ session: { open_questions: _closed, ...session } }): HeartbeatSession => ({ ...session, state: { kind: "ended", at: readAt } }));
    // プロセスの無くなった会話はファイルが残り続けるので、終わったと知らせた後は載せない
    const listed = reportedAll().filter((notice) => (!isGone(notice) || isUnreported(notice)) && !isBlocked(notice.containerId, notice.sessionId));
    const blocked = blockedSessions().map(
      ({ session: { open_questions: _closed, ...session } }): HeartbeatSession => ({
        ...session,
        state: { kind: "waiting", at: readAt, terminal_waiting: true, terminal_waiting_since: waitingTerminals.organizer.get(session.container_id) ?? readAt },
      }),
    );
    const present = listed.map((notice): HeartbeatSession => {
      const questions = isGone(notice) ? [] : openQuestions(notice.containerId, notice.sessionId);
      const containerName = names.get(noticeKey(notice));
      const state = sessionStateOf(notice, readAt);
      const previous = notice.continues?.at(-1);
      const commands = isGone(notice) ? undefined : unsentCommandsOf(notice);
      return {
        container_id: notice.containerId,
        ...(containerName === undefined ? {} : { container_name: containerName }),
        session_id: notice.sessionId,
        name: notice.name,
        role: notice.role,
        started_at: notice.startedAt,
        ...(notice.ndfVersion === undefined ? {} : { ndf_version: notice.ndfVersion }),
        ...(questions.length === 0 ? {} : { open_questions: questions }),
        ...(state === undefined ? {} : { state }),
        ...(previous === undefined ? {} : { continues: previous }),
        ...(commands === undefined ? {} : { commands }),
      };
    });
    const sessions = quiet ? [] : [...blocked, ...ended, ...present].slice(0, SESSIONS_MAX);
    const statuses = quiet ? [] : pendingStatuses().slice(0, STATUS_BATCH_MAX).map((s) => ({ ...s.item, read_at: readAt }));
    const rejected = containerScan?.rejected ?? [];
    return heartbeatRequest.parse({
      sessions,
      ...(places === undefined ? {} : { places }),
      ...(statuses.length > 0 ? { statuses } : {}),
      // 会話を送らない設定（muted）でも、セッションの承認は知らせる。変わらなくても毎回載せるので、サーバーが 1 回の書き込みに失敗しても次の回が同じ所から続く
      ...(paused || placeApprovals === null ? {} : { approvals_waiting: waitingPlaces(placeApprovals) }),
      paused,
      dev_container_input: devInput,
      collector: collectorState,
      no_organizer: containerScan?.noOrganizer ?? true,
      rejected_sessions: rejected.filter((item) => item.scope === "session").length,
      key_storage: initial.key_storage,
      ...(unverified ? { reports: ["response_unverified"] } : {}),
      // PC 本体のストレージは、一時停止の間も載せる（disk-space.md の「サービスの側」）
      ...(storageReport === null ? {} : { storage: storageReport }),
      ...(storage.unmeasured() ? { storage_unmeasured: true as const } : {}),
      ...(settingsBlocked === null ? {} : { docker_settings_blocked: settingsBlocked }),
    });
  };

  /**
   * チャンクの回の頭に 1 回だけ呼ぶ。収集コンテナへ `collect` の `docker exec` を 1 回打ち、増えた分を会話ログの記録に結びつける。
   * 使えない回は位置を進めない（増えた分を持たない）
   */
  const collectRound = async (): Promise<void> => {
    const previousConvs = [...containerDraining, ...(containerScan?.convs ?? [])];
    const cursors: Cursor[] = [...new Set(previousConvs.map((conv) => conv.record))]
      .sort((a, b) => a.last_sent_at - b.last_sent_at)
      .map((rec) => ({ container_id: rec.container_id, path: rec.path, device: rec.dev, inode: rec.ino, offset: rec.sent_offset }));
    const logPaths = [
      ...[...new Set([...records, ...previousConvs.map((conv) => conv.record)])].map((r) => ({ container_id: r.container_id, path: r.path })),
      ...pausedRanges.flatMap((range) => (range.paths ?? []).map((path) => ({ container_id: range.container_id, path }))),
    ];
    const probed = new Map(
      logPaths.filter((r) => needsProbe(rangeKeyOf(r.container_id, r.path))).map((r) => [r.path, r.container_id]),
    );
    // 大きさだけを見る行は本文を返さず量の上限に当たらないので、先に並べる
    const changedSince = pendingResumes.length === 0 ? undefined : Math.floor(Math.min(...pendingResumes.map((r) => r.paused_at)));
    const wanted = [...[...probed].map(([path, containerId]) => sizeCursor(containerId, path)), ...cursors];
    const devIds = new Set(devRelay.choices().map((c) => c.container_id));
    const [result, devReads] = await Promise.all([
      collectOnce(collector, wanted.filter((c) => !devIds.has(c.container_id)), undefined, changedSince),
      devRelay.collect(devAdded, wanted.filter((c) => devIds.has(c.container_id)), changedSince),
    ]);
    noteCollected(result, devIds, devReads);
    await noteHanded();
    const fresh = [...("unavailable" in result ? [] : [result]), ...devReads.flatMap((read) => (read.fresh ? [read.result] : []))];
    containerChanged = new Map(fresh.flatMap((r) => r.changed_logs ?? []).map((c) => [c.container_id, c.logs]));
    const { probes, reads } = splitProbes(fresh.flatMap((r) => r.reads));
    const freshIds = new Set(devReads.flatMap((read) => (read.fresh ? [read.containerId] : [])));
    containerProbes = new Map();
    for (const [path, containerId] of probed) if (devIds.has(containerId) ? freshIds.has(containerId) : collectorOk) containerProbes.set(path, probes.get(path) ?? { kind: "unreadable" });
    if (!collectorOk && devIds.size === 0) {
      for (const conv of previousConvs) conv.fetched = null;
    } else {
      await rescanContainers(previousConvs, devIds, devReads, reads);
      noteSkills(reads);
    }
    await sweepIfDue();
  };

  /** 収集コンテナの様子と、この回に読めた質問・発言の状態を持つ。収集コンテナを読めなかった回は、その分を前の値のままにする */
  const noteCollected = (result: CollectResult | { unavailable: CollectorUnavailable }, devIds: ReadonlySet<string>, devReads: readonly DevRead[]): void => {
    collectorOk = !("unavailable" in result);
    collectorState = "unavailable" in result ? result.unavailable : "running";
    if (!("unavailable" in result)) {
      collectorLast = result;
    } else if (result.unavailable !== "not_used") log("collector_unavailable", { reason: result.unavailable });
    // ハートビートの間に Docker が終わって戻ることがある。次のハートビートで、止まったセッションと収集コンテナを見直す
    if (collectorState === "docker_unavailable") {
      interruptions.dockerLost();
      collectorKeptFor = null;
    }
    devUnread = new Set(devReads.flatMap((read) => (read.fresh ? [] : [read.containerId])));
    const ofCollector = ({ container_id }: { container_id: string }): boolean => !devIds.has(container_id);
    const collected = "unavailable" in result ? { questions: questions.filter(ofCollector), messages: messageStates.filter(ofCollector) } : result;
    questions = [collected, ...devReads.map((read) => read.result)].flatMap((r) => r.questions ?? []);
    messageStates = [collected, ...devReads.map((read) => read.result)].flatMap((r) => r.messages ?? []);
  };

  /** 読めた所の会話の一覧を読み直し、終わった会話ログの送り切る残りを決める。読めなかった所の会話の一覧は、前に読めたもののままにする */
  const rescanContainers = async (previousConvs: readonly Conv[], devIds: ReadonlySet<string>, devReads: readonly DevRead[], reads: CollectResult["reads"]): Promise<void> => {
    const sources = [...(collectorLast === null ? [] : [collectorLast]), ...devReads.map((read) => read.result)];
    containerScan = scanContainers(
      { op: "collect", containers: sources.flatMap((r) => r.containers), sessions: sources.flatMap((r) => r.sessions), statuses: sources.flatMap((r) => r.statuses), reads },
      {
        records,
        onRecordsChanged: () => {
          recordsChanged = true;
        },
      },
    );
    relayed.update(containerScan.reported, messageStates, now());
    // セッションファイルが消えた会話ログも、送っていない分が残る間は送り切る（ラッパーは終わるときにセッションファイルを消す）。表示をやめた開発コンテナの残りは送らない
    const active = new Set(devReads.map((read) => read.containerId));
    const sendable = previousConvs.filter((conv) => !devIds.has(conv.containerId) || active.has(conv.containerId));
    containerDraining = carryOverContainers(sendable, containerScan.convs, records, reads, containerScan.noRelayPaths);
    if (recordsChanged) await persist();
    for (const item of containerScan.rejected) log("session_not_read", { session_id: item.sessionId, reason: item.reason });
  };

  /** 1 日に 1 回、消したコンテナのディレクトリを片付ける */
  const sweepIfDue = async (): Promise<void> => {
    const sweepRef = Math.max(lastSweptAtMs ?? Number.NEGATIVE_INFINITY, lastSweepTriedAtMs ?? Number.NEGATIVE_INFINITY);
    if (collectorState !== "running" || now() - sweepRef < SWEEP_EVERY_MS) return;
    lastSweepTriedAtMs = now();
    const removed = await sweepOnce(collector, now(), null);
    if (removed === null) return;
    lastSweptAtMs = now();
    const sweptAt = lastSweptAtMs;
    await updateState(dir, (state) => ({ ...state, last_sweep_at: sweptAt }));
    if (removed.length > 0) log("containers_swept", { count: removed.length });
  };

  /** その置き場に、送らない範囲へ変換し終えていない再開の記録が残るか（残る間は、その置き場のチャンクと status を送らない） */
  const blockedPlace = (containerId: string): boolean => pendingResumes.some((r) => !r.converted.includes(containerId));

  /** 同じ会話ログ（置き場とファイル名の組）の記録。まだ記録に入れていない仮の記録（開発コンテナの写しの照合の間）も含める */
  const recordsOf = (key: RangeKey): TranscriptRecord[] =>
    [...new Set([...records, ...allConvs().map((conv) => conv.record)])].filter((r) => sameLog(rangeKeyOf(r.container_id, r.path), key));

  /** 大きさを見る要のある会話ログか（再開の記録をまだ変換していない置き場・終わりの決まっていない範囲・後片付けの回の範囲） */
  const needsProbe = (key: RangeKey): boolean =>
    blockedPlace(key.container_id) || pausedRanges.some((range) => sameLog(range, key) && (range.end === null || rangesPruneDue()));

  /** 範囲の会話ログのパスごとの今の大きさ。この回に見ていないものがあれば null（次の回に見る） */
  const probeLog = (key: RangeKey & { paths?: string[] | undefined }): Map<string, LogProbe> | null => {
    const probes = new Map<string, LogProbe>();
    for (const path of new Set([...recordsOf(key).map((r) => r.path), ...(key.paths ?? [])])) {
      const probe = containerProbes.get(path);
      if (probe === undefined) return null;
      probes.set(path, probe);
    }
    return probes;
  };

  /** この回に collect で読めた置き場（会話のコンテナの ID）。読めなかった回は null */
  const readPlaces = (): string[] | null => (collectorOk || usesDevRelay() ? (containerScan?.containers ?? []).map((c) => c.container_id) : null);

  /**
   * 終わりの決まっていない範囲の終わりを決め、後片付けの回には、会話ログの無くなった範囲を消す。collect で読めた回だけ扱う。
   * 終わりを決められない範囲は残し、その会話ログだけを、次に決められる回まで送らない
   */
  const settleRanges = async (): Promise<void> => {
    const read = readPlaces();
    if (pausedRanges.length === 0 || read === null) return;
    const places = new Set(read);
    const prune = rangesPruneDue();
    let next: PausedRange[] = [];
    for (const range of pausedRanges) {
      // コンテナのディレクトリごと片付いた。表示をやめた開発コンテナの範囲は、もう一度始めたときのために残す
      if (!places.has(range.container_id) && collectorOk && !devRelay.knows(range.container_id)) continue;
      next = settleRange(next, range, range.end === null || prune ? probeLog(range) : null, recordsOf);
    }
    if (prune) lastRangePruneAtMs = now();
    if (JSON.stringify(next) === JSON.stringify(pausedRanges)) return;
    pausedRanges = next;
    await persist();
  };

  /**
   * 変換を終えたと言える置き場の全体。収集コンテナを使ったことが無く（後片付けの時刻も会話ログの記録も無い）、今も無い（not_used）なら空。
   * ほかの読めなかった回は決められないので null にし、記録を残す（収集コンテナを消して作り直す間に記録を消すと、止めていた間の会話を後で送ってしまう）
   */
  const allPlacesOf = (containers: string[]): string[] | null => {
    const unused = collectorState === "not_used" && lastSweptAtMs === null && records.every((r) => devRelay.knows(r.container_id));
    return collectorOk || unused ? containers : null;
  };

  /**
   * 再開の記録を、置き場ごとに送らない範囲（`paused_ranges`）へ変換する。チャンクの回の頭（読み直しと collect の後）に呼ぶ。
   * 再開より前に起動したセッションと、すでに終わったセッションの会話ログは、送信済みのオフセットから後ろを、終わりの決まっていない範囲として
   * `state.json` に書き終えてから、記録の `converted` に置き場を足す。範囲の終わりは `settleRanges` が今の大きさで決める。
   * 止めている間に始まって終わり、一度も見つけられなかった会話ログは、置き場の会話ログの一覧から、止めた後に書かれ再開の前からあるものを探し、
   * 今の大きさまでを送らない範囲にする。
   * すべてのコンテナを終えた記録は消す。この回に collect で読めた置き場だけを変換する
   */
  const convertPauses = async (): Promise<void> => {
    if (pendingResumes.length === 0) return;
    const containers = readPlaces() ?? [];
    const allPlaces = allPlacesOf(containers);
    const ready = containers.filter((place) => containerChanged.has(place) && blockedPlace(place));
    // 変換する置き場が無くても、すべて終えていれば記録を消す
    if (ready.length === 0 && (allPlaces === null || allPlaces.some((place) => blockedPlace(place)))) return;
    const startedAt = new Map(allConvs().map((conv) => [conv.record, Date.parse(conv.notice.startedAt)]));
    /** 再開の後に起動したセッションの記録は、それだけでは送らない範囲を作らない（終わったセッションの起動の時刻は分からないので作る側に倒す） */
    const startedLater = (rec: TranscriptRecord): boolean => {
      const started = startedAt.get(rec);
      return started !== undefined && pendingResumes.every((r) => r.converted.includes(rec.container_id) || started >= (r.resumed_at ?? Number.POSITIVE_INFINITY));
    };
    const hit = [...new Set([...records, ...startedAt.keys()])].filter((rec) => ready.includes(rec.container_id) && !startedLater(rec));
    for (const rec of hit) {
      const key = rangeKeyOf(rec.container_id, rec.path);
      pausedRanges = addRange(pausedRanges, { ...key, start: sentUpTo(recordsOf(key)), end: null });
    }
    for (const place of ready) {
      const pauses = pendingResumes.filter((r) => !r.converted.includes(place));
      pausedRanges = addWrittenWhilePaused(pausedRanges, place, containerChanged.get(place) ?? [], pauses, recordsOf);
    }
    await persist();
    const targets = new Set(pendingResumes.map((r) => r.paused_at));
    try {
      const next = await updatePauseLog(dir, (records) => markConverted(records, targets, ready, allPlaces));
      pendingResumes = next.filter((r) => r.resumed_at !== undefined);
    } catch {
      // 記録が残るので、その置き場は送らないまま、次の回に続きを変換する
      log("pause_log_locked");
    }
  };

  const markStatusesSent = (sent: readonly ChangedStatus[]): void => {
    if (sent.length === 0) return;
    sentStatuses = [
      ...sentStatuses.filter((r) => !sent.some((s) => s.containerId === r.container_id && s.sessionId === r.session_id)),
      ...sent.map((s) => ({ container_id: s.containerId, session_id: s.sessionId, sha256: s.sha256 })),
    ];
  };

  /** 知らせた会話を覚え直す。終わったと知らせた後に消えたファイルの分は、もう覚えておかない。セッションのコンテナがある間は、再開の途中で止まったことを知らせる先として、最後の会話だけを残す */
  const rememberReported = (sessions: HeartbeatRequest["sessions"], containers: HeartbeatContainers | undefined): void => {
    const kept = ({ session }: ReportedSession): boolean =>
      isSessionContainer(session.container_id) && (containers === undefined || containers.sessions?.some((s) => s.session_id === session.container_id) === true) && lastOrganizerOf(session.container_id)?.session.session_id === session.session_id;
    for (const one of vanished()) {
      if (one.session.state?.kind !== "ended" || kept(one)) continue;
      const key = keyOf(one.session.container_id, one.session.session_id);
      reported.delete(key);
      sessionSkills.delete(key);
      sentCommands.delete(key);
    }
    const notices = new Map(reportedAll().map((notice) => [noticeKey(notice), notice]));
    for (const session of sessions) {
      const key = keyOf(session.container_id, session.session_id);
      const notice = notices.get(key);
      const blocked = isBlocked(session.container_id, session.session_id);
      // 知らせ終えた手元の様子が無い会話は、止まりが解けたときに知らせ直す
      const next = { session, signature: notice === undefined || blocked ? "" : signatureOf(notice) };
      if (session.commands !== undefined) sentCommands.set(key, JSON.stringify(session.commands));
      reported.set(key, next);
      if (notice === undefined && !blocked && !kept(next)) reported.delete(key);
    }
  };

  /** ハートビートの応答が知らせた、読みに行くとよいもの */
  const takeDue = (response: HeartbeatResponse): void => {
    if (response.has_inputs === true) inputsDue = true;
    if (response.has_approval_answers === true) answersDue = true;
    if (response.has_session_instructions === true) sessionInstructionsDue = true;
    if (response.has_auth_logins === true) authLoginsDue = true;
    if (response.has_github_requests === true) githubRequestsDue = true;
    if (response.has_secret_scans === true) secretScansDue = true;
    if (response.has_secret_transfers === true) secretTransfersDue = true;
    if (response.has_runtime_update === true) runtimeUpdateDue = true;
    if (response.has_ndf_setting_changes === true) settingChangesDue = true;
  };

  /** ハートビートの応答が、セッションのコンテナへ置くよう知らせたもの */
  const placeInSessions = (response: HeartbeatResponse, sessions: NonNullable<HeartbeatContainers["sessions"]>): void => {
    if (response.shared_document_places !== undefined) sessionContainers.placeDocuments(response.shared_document_places, sessions);
    if (response.session_numbers !== undefined) sessionContainers.placeSessionNumbers(response.session_numbers, sessions);
    if (response.session_projects !== undefined) sessionContainers.placeSessionProjects(response.session_projects, sessions);
    if (response.session_secrets_wanted !== undefined) sessionContainers.giveSecrets(response.session_secrets_wanted, sessions);
  };

  /** ハートビートの応答の、フロントが見ているものと、セッションのコンテナへ置くものを受ける */
  const applyHeartbeatResponse = (response: HeartbeatResponse, sessions: NonNullable<HeartbeatContainers["sessions"]>): void => {
    takeDue(response);
    settingsViewed = response.ndf_settings_viewed ?? null;
    if (settingsViewed !== null) {
      settingsPollAtMs = 0;
      waker.wake();
    }
    // 開いた実行が替わったら、画面の人が待っているので、次の間隔を待たずに読む
    if (response.queue_run_viewed !== undefined && JSON.stringify(response.queue_run_viewed) !== JSON.stringify(queueViewed)) {
      ndfPollAtMs = 0;
      waker.wake();
    }
    queueViewed = response.queue_run_viewed;
    runTalks.accept(response.run_talk_viewed);
    wantedApprovals = response.approvals_wanted ?? [];
    if (!paused && response.queue_orders_wanted !== undefined) queueOrders.accept(response.queue_orders_wanted);
    if (response.stop_wanted !== undefined) stopOrders.accept(response.stop_wanted);
    resumes.settled(response.resumes_settled ?? []);
    if (response.concurrency !== undefined) concurrencySettings = response.concurrency;
    featureFlags.accept(response.feature_flags);
    // 送っている間に一時停止したら書かない（再開した後のハートビートで受け直す）
    if (!paused && response.ndf_features !== undefined) void settingsWriter.acceptFlags(response.ndf_features);
    placeInSessions(response, sessions);
    if (!muted && response.dev_container_document_places !== undefined) void devRelay.placeDocuments(devAdded, response.dev_container_document_places);
    // 画面の人が待っているので、次の間隔を待たずに調べて、置くか消す
    if (response.dev_containers_wanted !== undefined && devRelay.want(response.dev_containers_wanted)) {
      devPollAtMs = 0;
      waker.wake();
    }
  };

  /** 休ませた印の写しと、止める途中の進みと、受けた指示の ID */
  type StopFacts = Pick<HeartbeatRequest, "stop" | "stop_progress" | "stop_taken">;
  const stopFacts = (mark: StopMark | null): StopFacts => {
    const progress = stopOrders.progress(mark);
    const taken = stopOrders.taken();
    return { ...(mark === null ? {} : { stop: mark }), ...(progress === null ? {} : { stop_progress: progress }), ...(taken === undefined ? {} : { stop_taken: taken }) };
  };

  /** ハートビートの要求。変わったものと、送っていない結果だけを足す */
  const heartbeatRequestOf = (base: HeartbeatRequest, containers: HeartbeatContainers | undefined, queues: HeartbeatQueue[], orderResults: QueueOrderResult[], resuming: readonly string[], stop: StopFacts): HeartbeatRequest => ({
    ...base,
    ...stop,
    ...(containers === undefined ? {} : { containers }),
    ...(queues.length === 0 ? {} : { queues }),
    ...(orderResults.length === 0 ? {} : { queue_order_results: orderResults }),
    ...(resuming.length === 0 ? {} : { resume_sessions: [...resuming] }),
    ...(devContainersDue() && devContainers !== null ? { dev_containers: [...devContainers] } : {}),
  });

  /** サーバーが受けたハートビートで送ったものを、送り終えたと覚える（変わるまで送り直さない） */
  const markHeartbeatSent = (body: HeartbeatRequest, orderResults: readonly QueueOrderResult[]): void => {
    if (body.approvals_waiting !== undefined) sentWaiting = JSON.stringify(body.approvals_waiting);
    markStatusesSent(pendingStatuses().slice(0, body.statuses?.length ?? 0));
    for (const { session_id, queue } of body.queues ?? []) sentQueues.set(session_id, JSON.stringify(queue));
    queueOrders.sent(orderResults);
    sentDevInput = body.dev_container_input ?? null;
    if (body.dev_containers !== undefined) sentDevContainers = JSON.stringify(body.dev_containers);
  };

  /** 収集コンテナを整えたときに、起こしてよかったか（予備タンクを確かめてあり、PC を休ませていない）。Docker が使えない間は null */
  let collectorKeptFor: boolean | null = null;
  /** ハートビートで送るセッションのコンテナ。一時停止の間は読まない。読んだら、コンテナの中の hook・バトラー・待ちを整える */
  const heartbeatContainers = async (): Promise<HeartbeatContainers | undefined> => {
    const read = paused ? undefined : await sessionContainers.state();
    // 収集コンテナの再起動の設定を外し、止まっていれば起こす（起こすのは予備タンクを確かめた後で、PC を休ませていない間だけ）。
    // Docker が使えるようになった回と、判定が変わった回だけ打つ
    const startable = keeper.allowed() && !(await isMachineStopped(dir));
    if (read?.state !== "ready") collectorKeptFor = null;
    else if (collectorKeptFor !== startable) {
      collectorKeptFor = startable;
      await sessionContainers.keepCollector();
    }
    // サービスの応答を受けてから開く。起きられない新しい版の本体が、収集コンテナを消してから前の版へ戻ることを防ぐ
    if (lastOkAtMs !== null) void runtimeContainer.keep();
    const containers = read === undefined ? undefined : { ...read, state: keeper.hostState(read.state) };
    if (containers?.state === "ready") {
      ndfAuths.refresh();
      // 登録が済んで Docker を使えると分かったら、セッションと認証が待たずに済むよう、イメージを裏で用意する（#691）
      void sessionContainers.prepareImage();
    }
    sessionContainers.refreshHooks(containers?.sessions ?? []);
    sessionContainers.keepButlers(containers?.sessions ?? []);
    if (!muted) await checkWaits(containers?.sessions ?? []);
    return containers;
  };

  /** ハートビートに足す、ストレージの通知の欄（disk-space.md の「サービスの側」）。止まる理由は、休ませた印・スリープ・シャットダウンの順に見る */
  const storageFields = (stopMark: StopMark | null, lines: HeartbeatRequest["storage_log"] & object): Partial<HeartbeatRequest> => {
    const soon = goingOffline !== null && now() - goingOffline.atMs < OFFLINE_REASON_MS ? goingOffline.reason : null;
    const reason = stopMark !== null && stopMark.phase !== "starting" ? "user_stopped" : soon;
    return {
      ...(reason === null ? {} : { offline_reason: reason }),
      ...(keeper.reserveMissing() ? { reserve_missing: true as const } : {}),
      ...(lines.length === 0 ? {} : { storage_log: lines }),
      ...(storageNotifier.wantsOwner() ? { owner_wanted: true as const } : {}),
    };
  };
  /** サーバーが受けたハートビートの、ストレージの通知の欄の後始末 */
  const storageReplied = async (body: HeartbeatRequest, response: HeartbeatResponse | undefined, cursor: Parameters<typeof storageLog.seen>[0] | null): Promise<void> => {
    if (goingOffline !== null && body.offline_reason === goingOffline.reason) releaseOffline();
    if (response?.storage_log_seen === true && cursor !== null) await storageLog.seen(cursor);
    if (response?.storage_acknowledged !== undefined) await storageNotifier.acknowledged(response.storage_acknowledged);
    if (response?.owner !== undefined) await storageNotifier.owner(response.owner);
  };

  const doHeartbeat = async (): Promise<Step> => {
    const places = await heartbeatPlaces();
    if (!muted && !paused) await checkProcesses(places ?? []);
    const containers = await heartbeatContainers();
    const queues = paused ? [] : changedQueues();
    const orderResults = [...queueOrders.results()];
    // 休ませた印の写し（pc-stop.md の「止めた印」）。サーバーに届かない間に止めても戻しても、つながった回に今の印が届く
    const stopMark = await interruptions.copy(containers);
    // 送る間に変わった分は、次の回で送る
    stopDue = false;
    const resuming = interruptions.checkedOf(resumes.next(containers));
    const logBatch = await storageLog.next().catch(() => null);
    const body = { ...heartbeatRequestOf(heartbeatBody(places, (await readState(dir))?.response_unverified === true), containers, queues, orderResults, resuming, stopFacts(stopMark)), ...storageFields(stopMark, logBatch?.lines ?? []) };
    const sentAt = now();
    lastRequestAtMs = sentAt;
    lastRequestKind = "heartbeat";
    wakePending = false;
    settingsAsked = false;
    const result = await sendSigned("heartbeats/create", body, ctx);
    await updater.responded(result);
    if (result.kind !== "ok") {
      stopDue ||= body.stop !== undefined || body.stop_taken !== undefined;
      return handleFailure(result);
    }
    lastHeartbeatAtMs = sentAt;
    if (body.reports !== undefined) await updateState(dir, ({ response_unverified: _reported, ...state }) => state);
    rememberReported(body.sessions, containers);
    observeStandby(containers);
    const response = heartbeatResponse.safeParse(result.body).data;
    // サーバーが止めたセッションの再開を受けたので、戻している途中の印を消す
    if (response?.stop_seen !== undefined && (await interruptions.settled(response.stop_seen))) stopChanged();
    if (body.stop_taken !== undefined) stopOrders.sent(body.stop_taken);
    interruptions.resumed(response?.resumes_settled ?? []);
    if (response !== undefined) applyHeartbeatResponse(response, containers?.sessions ?? []);
    await storageReplied(body, response, logBatch?.cursor ?? null);
    markHeartbeatSent(body, orderResults);
    await persist();
    await afterOk();
    return {};
  };

  /** 画面からの入力を受け取る。前に受け取った分は、サーバーの今の値で置き換える（取り下げた入力は消える） */
  const doInputs = async (): Promise<Step> => {
    inputsDue = false;
    const { data, failed } = await exchange("inputs", "local_inputs/list", { messages: true, interrupts: true, origins: true, commands: true }, inputsResponse);
    if (failed !== null) {
      // 拒まれた要求は繰り返さない（次のハートビートの応答で、また知らされる）
      inputsDue = failed.kind !== "rejected";
      return handleFailure(failed);
    }
    inputs = data.inputs;
    ownerName = data.owner_name ?? null;
    standby.touched(inputs.map((i) => i.container_id));
    return await finish(null);
  };

  /** 入力の結果を返す。claimed を記せた入力は手元へ渡し、確定した入力と、もう渡せない入力は片付ける */
  const doResults = async (): Promise<Step> => {
    const results: InputResult[] = inputPlan().results.slice(0, INPUT_BATCH_MAX);
    const { data, failed } = await exchange("results", "local_input_results/create", { results }, inputResultsResponse);
    if (data?.results.length !== results.length) {
      if (failed?.kind === "rejected") inputs = [];
      return handleFailure(failed ?? UNREADABLE);
    }
    const ended = new Set<string>();
    for (const [index, { input_id, state }] of results.entries()) {
      if ((state === "claimed" || state === "pending") && data.results[index] === "recorded") inputs = inputs.map((i) => (i.input_id === input_id ? { ...i, state } : i));
      else ended.add(input_id);
    }
    const closed = inputs.filter((i) => ended.has(i.input_id));
    inputs = inputs.filter((i) => !ended.has(i.input_id));
    for (const input of closed) {
      placedInputs.delete(input.input_id);
      if (interrupted.delete(input.input_id)) continue;
      if (input.command === true) {
        claimedCommands.delete(input.input_id);
        typedCommands.delete(input.input_id);
        commandReports.delete(input.input_id);
        // サーバーは会話の文と命令を 1 つずつ返すので、待っている次の文を受け取りに行く
        inputsDue = true;
        continue;
      }
      const { question_id } = input;
      if (question_id === null) {
        if (lostMessages.delete(input.input_id)) log("message_not_landed", { session_id: input.session_id });
        handedSince.delete(input.input_id);
        messageImages.forget(input.input_id);
        // 中継が切り替えた会話への文は、続きの会話へ渡している
        const holder = messageStates.find((s) => s.container_id === input.container_id && (s.handed === input.input_id || s.message === input.input_id));
        await putMessageAt({ ...input, session_id: holder?.session_id ?? input.session_id }, null);
        // サーバーは会話の文を 1 つずつ返すので、待っている次の文を受け取りに行く
        inputsDue = true;
        continue;
      }
      // 同じ問いに、結果をまだ返していない入力が残る間は、その判断に使うファイルを消さない
      if (!inputs.some((i) => i.container_id === input.container_id && i.session_id === input.session_id && i.question_id === question_id)) await putAnswerAt({ ...input, question_id }, null);
    }
    await afterOk();
    return {};
  };

  /** 求められた承認資料を 1 件送る。受けたら次のハートビートの応答が求めるまで、拒まれたら資料が変わるまで送らない */
  const doApproval = async (): Promise<Step> => {
    const request = nextApproval();
    if (request === null) return {};
    const { failed } = await exchange("approval", "approvals/create", request, approvalResponse);
    if (failed?.kind === "rejected") {
      rejectedApprovals.add(approvalKey(request));
      log("approval_rejected", { step: request.step, status: failed.status, reason: failed.reason });
    }
    if (isSettled(failed)) wantedApprovals = wantedApprovals.filter((w) => w.container_id !== request.container_id || w.digest !== request.digest);
    return await finish(failed);
  };

  /** 承認への答えを受け取り、裏で渡し始める */
  const doAnswers = async (): Promise<Step> => {
    answersDue = false;
    const { data, failed } = await exchange("answers", "approval_answers/list", {}, approvalAnswersResponse);
    if (failed !== null) {
      // 読めない応答と拒まれた要求は繰り返さない（次のハートビートの応答で、また知らされる）
      answersDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    answerRunner.accept(data.answers);
    standby.touched(data.answers.map((a) => a.container_id));
    return await finish(null);
  };

  /** 渡せなかった答えの結果を送る。閉じたと返った結果（もう答えを待っていない依頼）も、片付ける */
  const doAnswerResults = async (): Promise<Step> => {
    const results = answerRunner.results().slice(0, APPROVAL_ANSWERS_MAX);
    const { failed } = await exchange("answer_results", "approval_answer_results/create", { results }, approvalAnswerResultsResponse);
    if (isSettled(failed)) answerRunner.sent(results);
    return await finish(failed);
  };

  /** オーガナイザーの返しを送り、結果をコンテナへ書き戻す。拒まれた要求は、断られたとしてコマンドへ返す */
  const doTriages = async (): Promise<Step> => {
    const items = triages.next();
    if (items.length === 0) return {};
    const { data, failed } = await exchange("triages", "approval_triages/create", { triages: items }, approvalTriagesResponse);
    if (data !== null) finishTriages(items, data.results);
    else if (failed.kind === "rejected") finishTriages(items, items.map(() => ({ result: "refused" as const, status: failed.status, reason: "item_invalid" as const })));
    if (data !== null || failed.kind === "rejected") triages.settle(items);
    return await finish(failed);
  };

  /**
   * セッションの中の `nd-secret-transfer scan|plan` の依頼を 1 件送り、結果をコンテナへ書き戻す。探す依頼は、ここで PC の決めた場所を読み、名前・種類・場所・大きさ・推す扱いだけを送る。
   * 値は読まない。拒まれた要求は、送れなかったとしてコマンドへ返す。ログには数だけを残す
   */
  const doSecretPlans = async (): Promise<Step> => {
    const item = secretPlans.next();
    if (item === null) return {};
    const place = (await sessionPlaces()).find((p) => p.container_id === item.container_id);
    const prepared = await secretPlans.prepare(item);
    if ("outcome" in prepared) {
      if (place !== undefined) await writeSecretPlanOutcome(place, item.request_id, prepared.outcome, signal);
      secretPlans.settle(item);
      return {};
    }
    const { data, failed } = await exchange("secret_plans", "secret_transfer_plans/create", prepared.send, secretTransferPlanResponse);
    const outcome = data !== null ? secretPlans.outcomeOf(item, prepared.candidates, data.result) : failed.kind === "rejected" ? { result: "failed" as const, text: `サーバーが受けませんでした（${failed.status}）` } : null;
    if (outcome !== null) {
      if (place !== undefined) await writeSecretPlanOutcome(place, item.request_id, outcome, signal);
      secretPlans.settle(item);
      log("secret_planned", { action: item.action, candidates: prepared.candidates.length, entries: prepared.send.entries.length, result: outcome.result });
    }
    return await finish(failed);
  };

  /** セッションのコンテナの指示を受け取り、裏で処理を始める */
  const doSessionInstructions = async (): Promise<Step> => {
    sessionInstructionsDue = false;
    const { data, failed } = await exchange("session_instructions", "session_instructions/list", { teams: true, secrets: true, consultations: true, runs: true, clis: true, cloud_tokens: true, languages: true, handoffs: true, editors: true, handovers: true, materials: true, forces: true }, sessionInstructionsResponse);
    if (failed !== null) {
      sessionInstructionsDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    interruptions.instructed(data.instructions);
    sessionContainers.accept(data.instructions, data.enabled_team_ids ?? []);
    editorLinks.accept(data.editors ?? []);
    // 再開した後に読んだ値は、止まる前と同じでも送る。画面は、再開の後に届くまで中断のまま出す
    for (const { session_id } of data.instructions.filter((i) => i.kind === "start")) {
      sessionQueues.delete(session_id);
      sentQueues.delete(session_id);
    }
    return await finish(null);
  };

  /** セッションのコンテナの知らせを送る。閉じたと返った知らせ（前の世代・もう無いセッション）も、片付ける */
  const doSessionReports = async (): Promise<Step> => {
    const reports = sessionContainers.reports().slice(0, SESSION_CONTAINERS_MAX);
    const { failed } = await exchange("session_reports", "session_reports/create", { reports }, sessionReportsResponse);
    if (isSettled(failed)) sessionContainers.sent(reports);
    return await finish(failed);
  };

  /** 始める途中のセッション 1 つに渡すシークレットを受け取る。応答の本文はログに出さない */
  const doSessionSecrets = async (): Promise<Step> => {
    lastRequestAtMs = now();
    lastRequestKind = "session_secrets";
    let failed: SendFailure | null = null;
    await secretReceiver.exchange(async (request) => {
      const result = await sendSigned("session_secrets/list", request, ctx);
      const response = result.kind === "ok" ? sessionSecretsResponse.safeParse(result.body) : null;
      if (response?.success === true) return response.data;
      failed = result.kind === "ok" ? UNREADABLE : result;
      return null;
    });
    if (failed !== null) return handleFailure(failed);
    await afterOk();
    return {};
  };

  /** セッションに渡すクラウドの証明を 1 つ受け取るか入れ替え、期限の過ぎた証明を空にする。応答の本文はログに出さない */
  const doCloudTokens = async (): Promise<Step> => {
    lastRequestAtMs = now();
    lastRequestKind = "cloud_tokens";
    let failed: SendFailure | null = null;
    let sent = false;
    await cloudTokenKeeper.exchange(async (request) => {
      sent = true;
      const result = await sendSigned("cloud_tokens/list", request, ctx);
      const response = result.kind === "ok" ? cloudTokensResponse.safeParse(result.body) : null;
      if (response?.success === true) return response.data;
      failed = result.kind === "ok" ? UNREADABLE : result;
      return null;
    });
    if (cloudTokensChanged) await persist();
    if (failed !== null) return handleFailure(failed);
    if (sent) await afterOk();
    return {};
  };

  /** 始める途中のセッション 1 つに置く引継ぎ文書を受け取る。応答の本文はログに出さない */
  const doSessionHandoff = async (): Promise<Step> => {
    lastRequestAtMs = now();
    lastRequestKind = "session_handoff";
    let failed: SendFailure | null = null;
    await handoffReceiver.exchange(async (request) => {
      const result = await sendSigned("session_handoffs/get", request, ctx);
      const response = result.kind === "ok" ? sessionHandoffGetResponse.safeParse(result.body) : null;
      if (response?.success === true) return response.data;
      failed = result.kind === "ok" ? UNREADABLE : result;
      // 拒まれた要求は、送り直しても変わらない
      return result.kind === "rejected" ? { handoff: null } : null;
    });
    if (failed !== null) return handleFailure(failed);
    await afterOk();
    return {};
  };

  /** 変わった引継ぎ文書の写しを、セッション 1 つ分送る。閉じたと返った写し（相談・もう無いセッション）も、送り終えたものにする */
  const doSessionHandoffs = async (): Promise<Step> => {
    const request = handoffSender.next();
    if (request === null) return {};
    const { failed } = await exchange("session_handoffs", "session_handoffs/create", request, sessionHandoffsResponse);
    if (isSettled(failed)) handoffSender.sent(request);
    return await finish(failed);
  };

  /** 変わった相談の差分を、相談 1 つ分送る。閉じたと返った差分（もう無いセッション）も、送り終えたものにする */
  const doConsultationDiffs = async (): Promise<Step> => {
    const request = diffSender.next();
    if (request === null) return {};
    const { failed } = await exchange("consultation_diffs", "consultation_diffs/create", request, consultationDiffsResponse);
    if (isSettled(failed)) diffSender.sent(request);
    return await finish(failed);
  };

  /** 開いている実行の会話の会話ログを、サーバーが次に受ける位置から 1 チャンク送る。増えていなければ何も送らない */
  const doRunTalk = async (): Promise<Step> => {
    const request = await runTalks.next();
    if (request === null) return {};
    const { data, failed } = await exchange("run_talk", "run_talk_messages/create", request, runTalkChunkResponse);
    runTalks.sent(data);
    return await finish(failed);
  };

  /** NDF の認証のログイン・取り消し・認証を外す指示を受け取り、裏で進める */
  const doAuthLogins = async (): Promise<Step> => {
    authLoginsDue = false;
    const { data, failed } = await exchange("auth_logins", "auth_logins/list", { removals: true }, authLoginsResponse);
    if (failed !== null) {
      authLoginsDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    ndfAuths.accept(data.logins, data.cancelled);
    return await finish(null);
  };

  /** NDF の認証の知らせと状態を送る。閉じたと返った知らせ（期限切れ・取り消し）も片付ける */
  const doAuthReports = async (): Promise<Step> => {
    const reports = ndfAuths.reports().slice(0, NDF_AUTHS_MAX);
    const statuses = ndfAuths.statuses();
    const { failed } = await exchange("auth_reports", "auth_reports/create", { reports, ...(statuses === undefined ? {} : { statuses }) }, authReportsResponse);
    if (isSettled(failed)) ndfAuths.sent(reports, statuses);
    return await finish(failed);
  };

  /** PC の認証情報を探す依頼を受け取り、決めた場所を 1 回読む。候補は名前・種類・場所・大きさ・推す扱いだけで、値を読まない（secret-transfer.md の「見つける場所」） */
  const doSecretScans = async (): Promise<Step> => {
    secretScansDue = false;
    const { data, failed } = await exchange("secret_scans", "secret_scans/list", {}, secretScansResponse);
    if (failed !== null) {
      secretScansDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    if (data.scans.length > 0) {
      const candidates = await scanSecretCandidates(io.home);
      const waiting = new Set(secretScanResults.map((result) => result.scan_id));
      secretScanResults = [...secretScanResults, ...data.scans.filter((scan) => !waiting.has(scan.scan_id)).map((scan) => ({ scan_id: scan.scan_id, candidates }))];
      // 数だけを残す。名前と場所は書かない
      log("secret_scanned", { scans: data.scans.length, candidates: candidates.length });
    }
    return await finish(null);
  };

  /** GitHub の仲立ちの依頼・結果・扱った書き込みを送り、本人の答えを受け取る。公開の文は、受け取った 1 回だけ出す（work-repository.md の「GitHub の仲立ち」） */
  const doGithubRequests = async (): Promise<Step> => {
    githubRequestsDue = false;
    const sent = githubGate.next() ?? { asks: [], results: [], writes: [] };
    const { data, failed } = await exchange("github_requests", "github_requests/update", sent, githubRequestsResponse);
    if (failed !== null) {
      githubRequestsDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    // 数だけを残す。宛先と文は書かない
    log("github_requests_exchanged", { asks: sent.asks.length, results: sent.results.length, writes: sent.writes.length, grants: data.grants.length, publications: data.publications.length });
    // 公開の文を出すのは待たず、会話の送信を止めない
    void githubGate.settle(sent, data).catch(() => log("github_gate_failed", { reason: "settle" }));
    return await finish(null);
  };

  /** 探した候補を返す。閉じたと返った依頼（期限切れ・もう受けたもの）も片付ける */
  const doSecretScanResults = async (): Promise<Step> => {
    const scans = secretScanResults.slice(0, SECRET_SCAN_BATCH_MAX);
    const { failed } = await exchange("secret_scan_results", "secret_scans/update", { scans }, secretScanResultsResponse);
    if (isSettled(failed)) secretScanResults = secretScanResults.filter((result) => !scans.includes(result));
    return await finish(failed);
  };

  /** 本人が確定した転送を受け取る。受け取るのは候補の読み方だけで、値はまだ読まない（secret-transfer.md の「値の届け方」） */
  const doSecretTransfers = async (): Promise<Step> => {
    secretTransfersDue = false;
    const { data, failed } = await exchange("secret_transfers", "secret_transfers/list", {}, secretTransfersResponse);
    if (failed !== null) {
      secretTransfersDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    const waiting = new Set(secretDeliveries.map((order) => order.transfer_id));
    secretDeliveries = [...secretDeliveries, ...data.transfers.filter((order) => !waiting.has(order.transfer_id))];
    return await finish(null);
  };

  /** 確定 1 つの値を、送る直前に読んで送る。読んだ値は要求の本文にだけ使い、持ち続けない。ログには数だけを残す */
  const doSecretDeliveries = async (): Promise<Step> => {
    const [order] = secretDeliveries;
    if (order === undefined) return await finish(null);
    const values = await readTransferValues(io.home, order.entries, secretShell);
    const { data, failed } = await exchange("secret_deliveries", "secret_transfers/deliver", { transfer_id: order.transfer_id, values }, secretTransferDeliverResponse);
    if (isSettled(failed)) secretDeliveries = secretDeliveries.filter((other) => other !== order);
    log("secret_transferred", { entries: order.entries.length, unread: values.filter((value) => "problem" in value).length, result: data?.result ?? null });
    return await finish(failed);
  };

  /** 新しい版を受け取り、入れるなら入れ替えて起き直す */
  const doRuntimeUpdate = async (): Promise<Step> => {
    lastRequestKind = "runtime_update";
    runtimeUpdateDue = false;
    const step = await updater.step();
    // 途中で段階を知らせているので、次の要求は最後の知らせから間を空ける
    lastRequestAtMs = now();
    if (step.kind === "failed") {
      // 拒まれた要求は繰り返さない（次のハートビートの応答で、また知らされる）
      runtimeUpdateDue = step.failure.kind !== "rejected";
      return handleFailure(step.failure);
    }
    if (step.kind === "restart") {
      stopReason = "updated";
      return { exit: EXIT_RESTART };
    }
    await afterOk();
    return {};
  };

  /** ndf設定の読み取りを 1 つ送る。サーバーが定義の本体を持たなければ、同じ読み取りに添えて次に送る */
  const doSettings = async (): Promise<Step> => {
    const request = ndfSettings.due();
    if (request === null) return {};
    const { data, failed } = await exchange("settings", "ndf_setting_reports/create", request, ndfSettingReportResponse);
    if (isSettled(failed)) ndfSettings.sent(request, data);
    return await finish(failed);
  };

  /** 画面で変えた ndf設定を受け取り、裏で書く */
  const doSettingChanges = async (): Promise<Step> => {
    settingChangesDue = false;
    const { data, failed } = await exchange("setting_changes", "ndf_settings/list", {}, ndfSettingsResponse);
    if (failed !== null) {
      settingChangesDue = isUnanswered(failed);
      return handleFailure(failed);
    }
    void settingsWriter.accept(data);
    void settingPulls.accept(data.repositories);
    return await finish(null);
  };

  /** ndf設定の変更の結果を送る。閉じたと返った結果も片付ける */
  const doSettingResults = async (): Promise<Step> => {
    const request = settingResults();
    if (request === null) return {};
    const { failed } = await exchange("setting_results", "ndf_setting_results/create", request, ndfSettingResultsResponse);
    if (isSettled(failed)) {
      settingsWriter.sent(request);
      settingPulls.sent(request.pulls ?? []);
    }
    return await finish(failed);
  };

  const STEPS = {
    heartbeat: () => doHeartbeat(),
    chunk: () => doChunkStep(),
    inputs: doInputs,
    results: doResults,
    approval: doApproval,
    answers: doAnswers,
    answer_results: doAnswerResults,
    triages: doTriages,
    secret_plans: doSecretPlans,
    github_requests: doGithubRequests,
    session_instructions: doSessionInstructions,
    session_reports: doSessionReports,
    session_secrets: doSessionSecrets,
    cloud_tokens: doCloudTokens,
    session_handoff: doSessionHandoff,
    session_handoffs: doSessionHandoffs,
    consultation_diffs: doConsultationDiffs,
    auth_logins: doAuthLogins,
    auth_reports: doAuthReports,
    secret_scans: doSecretScans,
    secret_scan_results: doSecretScanResults,
    secret_transfers: doSecretTransfers,
    secret_deliveries: doSecretDeliveries,
    runtime_update: doRuntimeUpdate,
    settings: doSettings,
    setting_changes: doSettingChanges,
    setting_results: doSettingResults,
    run_talk: doRunTalk,
  };

  const doChunkStep = async (): Promise<Step> => {
    const continuing = lastRequestKind === "chunk" && roundRemaining;
    if (!continuing) {
      // 新しい回の頭: 会話ログとセッションファイルと status を読み、この回で送る会話を決める
      lastRoundAtMs = now();
      wakePending = false;
      await collectRound();
      await convertPauses();
      await settleRanges();
      roundTargets = new Map(allConvs().map((conv) => [slotOf(conv), conv.size]));
    }
    const at = now();
    const items: PendingItem[] = [];
    // pickBatch は手元の会話ごとに最初のチャンクを選ぶので、前の会話ログ（containerDraining）の残りが新しい会話ログより先に送られる
    for (const conv of allConvs()) {
      const slot = slotOf(conv);
      if (continuing && !roundTargets.has(slot)) continue;
      if (blockedPlace(conv.containerId)) continue;
      const item = readPending(conv, deferredKeys.has(slot), at, pausedRanges);
      if (item === null) {
        stalledSize.set(slot, conv.size);
        roundTargets.delete(slot);
      } else {
        stalledSize.delete(slot);
        items.push(item);
      }
    }
    const openStatuses = pendingStatuses().filter((s) => !blockedPlace(s.containerId));
    const batch = pickBatch(items, openStatuses, { maxChunks: BATCH_MAX_CHUNKS, maxBytes: BATCH_BODY_LIMIT, maxStatuses: STATUS_BATCH_MAX });
    // storage_limit の待ちの間はチャンクを送らない
    const chunks = at < chunksBlockedUntilMs ? [] : batch.chunks;
    const { statuses } = batch;
    // status は応答のたびに変わるので、それだけの要求は作らない。チャンクに相乗りするか、次のハートビートに載せる
    if (chunks.length === 0) {
      roundRemaining = false;
      return {};
    }
    const readAt = new Date(at).toISOString();
    const parsed = chunkRequest.safeParse({
      chunks: chunks.map(toChunkItem),
      ...(statuses.length > 0 ? { statuses: statuses.map((s) => ({ ...s.item, read_at: readAt })) } : {}),
    });
    if (!parsed.success) {
      log("request_invalid", { reason: "chunk_request" });
      roundRemaining = false;
      return {};
    }
    lastRequestAtMs = at;
    lastRequestKind = "chunk";
    wakePending = false;
    const result = await sendSigned("local_messages/create", parsed.data, ctx);
    if (result.kind !== "ok") {
      roundRemaining = false;
      return handleFailure(result);
    }
    const response = chunkResponse.safeParse(result.body);
    if (!response.success || response.data.results.length !== chunks.length) {
      log("response_invalid", { reason: "chunk_response" });
      return handleFailure(UNREADABLE);
    }
    deferredKeys.clear();
    for (const [index, item] of chunks.entries()) {
      const outcome = response.data.results[index];
      if (outcome === undefined) continue;
      const slot = slotOf(item.conv);
      if (applyOutcome(item, outcome, now())) deferredKeys.add(slot);
      else if (outcome.result === "stored" || outcome.result === "duplicate") {
        const head = roundTargets.get(slot) ?? 0;
        if (item.kind === "gap" ? item.conv.size === 0 : item.conv.record.sent_offset >= head) roundTargets.delete(slot);
      }
    }
    markStatusesSent(statuses);
    await persist();
    await afterOk();
    roundRemaining = roundTargets.size > 0 || deferredKeys.size > 0;
    return {};
  };

  /** 一時停止の印と記録を読み直す。止めたら WebSocket を閉じ、再開したらつなぎ直す */
  const checkPause = async (): Promise<void> => {
    let records: PauseRecord[] | null;
    try {
      records = await readPauseLog(dir);
    } catch {
      log("pause_log_unreadable");
      records = null;
    }
    // 読めない記録は、止めている側に倒す（どの置き場も送らない）
    const nowPaused = records === null || (await isPaused(dir, records));
    pendingResumes = records === null ? [{ paused_at: 0, converted: [] }] : records.filter((r) => r.resumed_at !== undefined);
    if (nowPaused && !paused) {
      socket.handle?.close();
      socket.handle = null;
      githubLinks.follow([]);
      logger.info("paused");
    } else if (!nowPaused && paused) {
      if (socketUrlKnown && !muted) wsRetryAtMs = now();
      logger.info("resumed");
    }
    paused = nowPaused;
  };

  /**
   * 前の周から壁時計が大きく動いていれば、スリープから戻ったとみて、WebSocket をつなぎ直し、すぐハートビートを送る。異常にはせず、コンテナには何もしない
   * （コンテナは OS と一緒に止まって戻る）。時計が戻されたときは、先の時刻で覚えた待ちを、戻された分だけ早める
   */
  const noteClockJump = (at: number): void => {
    const moved = lastTurnAtMs === null ? 0 : at - lastTurnAtMs;
    lastTurnAtMs = at;
    if (Math.abs(moved) <= CLOCK_JUMP_MS) return;
    logger.info("clock_jumped", { moved_ms: moved });
    socket.handle?.close();
    socket.handle = null;
    wsFailures = 0;
    if (socketUrlKnown && !muted && !paused) wsRetryAtMs = at;
    lastHeartbeatAtMs = null;
    backoffs.clear();
    if (moved > 0) return;
    lastRequestAtMs = null;
    lastRoundAtMs = null;
    blockedUntilMs += moved;
    chunksBlockedUntilMs += moved;
    ndfPollAtMs = 0;
    triagePollAtMs = 0;
    devPollAtMs = 0;
    settingsPollAtMs = 0;
  };

  const snapshotSessions = (): SnapshotSession[] => {
    const names = new Map((containerScan?.containers ?? []).map((c) => [c.container_id, c.container_name ?? undefined]));
    const nameOf = (containerId: string): { container_name?: string } => {
      const name = names.get(containerId);
      return name === undefined || name === null ? {} : { container_name: name };
    };
    const hasStatus = (containerId: string, sessionId: string): boolean =>
      sentStatuses.some((r) => r.container_id === containerId && r.session_id === sessionId) || pendingStatuses().some((s) => s.containerId === containerId && s.sessionId === sessionId);
    const sending = reportedAll().map((n): SnapshotSession => ({
      container_id: n.containerId,
      ...nameOf(n.containerId),
      session_id: n.sessionId,
      name: n.name,
      role: n.role,
      state: "sending",
      has_status: hasStatus(n.containerId, n.sessionId),
      transcript_path: n.transcriptPath,
    }));
    const quiet = (containerScan?.quiet ?? []).map((n): SnapshotSession => ({
      container_id: n.containerId,
      ...nameOf(n.containerId),
      session_id: n.sessionId,
      name: n.name,
      role: n.role,
      state: "no_relay",
    }));
    const rejected = (containerScan?.rejected ?? [])
      .filter((item) => item.scope === "session")
      .map((item): SnapshotSession => ({ container_id: item.containerId, ...nameOf(item.containerId), session_id: item.sessionId, state: "rejected", reason: item.reason }));
    return [...sending, ...quiet, ...rejected].slice(0, SNAPSHOT_SESSIONS_MAX);
  };

  /** 手元の状態の写し（`runtime-status.json`）。会話の中身・token・proof・サーバーの nonce を持たない */
  const snapshot = (stopped?: RuntimeSnapshot["stopped"]): RuntimeSnapshot => {
    const at = now();
    const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());
    return {
      version: deps.version,
      pid: process.pid,
      started_at: startedAtIso,
      paused,
      limited: limited !== null && limited.untilMs > at ? { kind: limited.kind, until: new Date(limited.untilMs).toISOString() } : null,
      last_request_at: iso(lastRequestAtMs),
      last_ok_at: iso(lastOkAtMs),
      signing_failed: signingFailed,
      sessions: snapshotSessions(),
      collector: collectorState,
      containers: lastPlaces.map((p): SnapshotContainer => ({
        container_id: p.container_id,
        ...(p.container_name === null || p.container_name === undefined ? {} : { container_name: p.container_name }),
        state: p.state,
        changed_at: new Date(placeSeen.get(p.container_id)?.changedAt ?? now()).toISOString(),
      })),
      log_dir: join(dir, LOG_DIR),
      log_error: logger.failed(),
      ...(stopped === undefined ? {} : { stopped }),
    };
  };
  const saveSnapshot = async (stopped?: RuntimeSnapshot["stopped"]): Promise<void> => {
    try {
      await writeRuntimeStatus(dir, snapshot(stopped));
    } catch (error) {
      log("status_write_failed", { reason: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error" });
    }
  };

  /** 止める合図の後に、止まる理由を載せた最後のハートビートを 1 回送る（disk-space.md の「連絡が途絶えたとき」）。送れなくても待ちすぎない */
  const sayGoodbye = async (): Promise<void> => {
    try {
      // 印の無いハートビートは休ませていないことを表すので、最後の回にも印の写しを載せる
      const body: HeartbeatRequest = { ...heartbeatBody(undefined, false), ...stopFacts(await readStopMark(dir).catch(() => null)), offline_reason: (await isMachineStopped(dir)) ? "user_stopped" : "shutdown" };
      const sent = await Promise.race([sendSigned("heartbeats/create", body, ctx).then((result) => result.kind), new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), GOODBYE_WAIT_MS).unref())]);
      if (sent !== "ok") log("goodbye_not_sent", { reason: sent });
    } catch {
      log("goodbye_not_sent", { reason: "error" });
    }
  };
  /** スリープ・シャットダウンの見張り。受けたら、理由を載せたハートビートをすぐ送り、送り終えるまで待つ */
  const stopPowerWatch =
    deps.powerWatch?.({
      onEvent: async (event) =>
        await new Promise<void>((resolve) => {
          releaseOffline();
          goingOffline = { reason: event, atMs: now(), sent: resolve };
          waker.wake();
        }),
      onSlept: (fromMs, atMs) => void storage.note({ type: "asleep", from: new Date(fromMs).toISOString(), at: new Date(atMs).toISOString() }),
      logger,
    }) ?? null;

  // ---- 繰り返し ----
  let exitCode = 0;
  try {
    if (startup === "too_old") {
      stopReason = "outdated";
      exitCode = await updater.awaitUpdate(0);
      return exitCode;
    }
    for (;;) {
      if (signal?.aborted === true) break;
      try {
        await checkPause();
        noteClockJump(now());
        void tickStorage()
          .catch(() => {
            if (signal?.aborted !== true) log("host_disk_not_delivered", { reason: "error" });
          })
          .then(async () => {
            await storageCleaner.tick(storage.stage());
            await storageAsks.tick(storage.stage());
          });
        void keeper.tick();
        devInput = (await readDevContainerChoices(dir)).input;
        pollNdf(now());
        pollTriages(now());
        pollDevContainers(now());
        pollSettings(now());
        await saveSnapshot();
        await interruptResponses();
        if (!muted && !paused) {
          await typeCommands();
          await placeInputs();
        }
        const at = now();
        const times = (await readSendTimes(dir)) ?? [];
        const recent = times.filter((time) => time > at - SEND_WINDOW_MS);
        const windowFreeAt = recent.length >= SEND_WINDOW_MAX ? (recent[recent.length - SEND_WINDOW_MAX] ?? at) + SEND_WINDOW_MS : at;
        let decision = nextSend(buildView(at, muted || paused), at);
        if (decision.kind !== "wait" && windowFreeAt > at) decision = { kind: "wait", atMs: windowFreeAt };

        if (decision.kind === "wait") {
          // オーガナイザーの返しは、コンテナの中のコマンドが待っているので、その間隔でも起きて見に行く
          await waker.wait(Math.max(Math.min(decision.atMs - at, ndfPollAtMs - at, paused ? WAIT_CAP_MS : triagePollAtMs - at, WAIT_CAP_MS), 0));
          continue;
        }
        if (decision.kind === "connect") {
          lastRequestAtMs = at;
          lastRequestKind = "connect";
          startConnect();
          continue;
        }
        const step = await STEPS[decision.kind]();
        if (step.exit !== undefined) {
          exitCode = step.exit;
          break;
        }
      } catch (error) {
        if (error instanceof SigningError) {
          // 端末キーで署名できない。ほかの想定外の失敗と分け、保管庫と理由（秘密を含まない標準エラーの先頭）を記録と状態の写しに残す（#1129）
          signingFailed = { at: new Date(now()).toISOString(), key_storage: error.keyStorage, detail: error.detail };
          log("run_error", { reason: "signing_failed", key_storage: error.keyStorage, detail: error.detail });
        } else {
          // 想定の外の失敗で止まらない。種類だけを出して、少し待つ
          log("run_error", { reason: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error" });
        }
        await waker.wait(REQUEST_SPACING_MS);
      }
    }
    // 最小の版より古い。終わらずに、新しい版を入れるのを待つ
    if (exitCode === EXIT_OUTDATED && updatable) {
      socket.handle?.close();
      exitCode = await updater.awaitUpdate(EXIT_OUTDATED);
    }
  } finally {
    socket.handle?.close();
    editorLinks.closeAll();
    runtimeContainer.close();
    githubLinks.follow([]);
    stopWatching();
    stopPowerWatch?.();
    storage.close();
    releaseOffline();
    // OS の終了では、セッションを止める間（始めてある）に送る。止め終えてからでは、SIGKILL に間に合わないことがある
    if (stopPowerWatch !== null && signal?.aborted === true) await sayGoodbye();
    await Promise.all(endings);
    await saveSnapshot({ reason: exitCode === 0 ? "signal" : stopReason, exit_code: exitCode });
    logger.info("run_stopped", { reason: exitCode === 0 ? "signal" : stopReason, exit_code: exitCode });
  }
  return exitCode;
}

async function exists(path: string): Promise<boolean> {
  return await orMissing(access(path).then(() => true), false);
}

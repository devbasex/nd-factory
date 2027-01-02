import type { HeartbeatRequest, HeartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import type { MachineStorage, StartLimit, StartLimitCode } from "@nd-factory/contracts/rows/local";
import { hostname } from "node:os";
import type { CommandRunner } from "../command.ts";
import { isMachineStopped, type StopMark } from "../pc-stops.ts";
import type { PowerEvent } from "../power-watch.ts";
import { containerImage } from "../session-containers.ts";
import { createStorageCleaner } from "../storage-cleanup.ts";
import { createJudgeRunner, createStorageActions, createStorageAsks, storageAnswersOf, writeStorageOutcome } from "../storage-asks.ts";
import { createStorageLogSender } from "../storage-log.ts";
import { createStorageNotifier, type StorageNotifier } from "../storage-notices.ts";
import { createDockerHost, createReserveKeeper, createSessionResumes, type ReserveKeeper, type ReserveKeeperDeps, type SessionResumes, startLimitOf } from "../storage-recovery.ts";
import { createReserve } from "../storage-reserve.ts";
import { createStorageMonitor, deliverHostDisk, type StorageMonitor } from "../storage.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { Sessions } from "./sessions.ts";

// PC 本体のストレージの見張り・片付け・予備タンク・通知と、止まる理由の知らせ（disk-space.md）

/** 最後に届いたハートビートからこれを過ぎたら、サーバーに届かない間とみる。その間に測った空きは、つながり直した後に送る */
const OFFLINE_AFTER_MS = 3 * 60_000;
/** 止まる理由（スリープ・シャットダウン）を送るのは、受けてからこの間だけ。送れずに過ぎたら、ふつうの途絶えとして扱う */
const OFFLINE_REASON_MS = 60_000;

export type Storage = ReturnType<typeof createStorage>;

export type StorageDeps = {
  /** 予備タンクの判定を通さない `docker` */
  readonly rawDocker: CommandRunner;
  /** 予備タンクを確かめるまで通常のコンテナを起こさない `docker` */
  readonly docker: CommandRunner;
  readonly sessions: Sessions;
  /** 差し替えた予備タンクの見張り。無ければ作って入れる */
  readonly reserve: { keeper: ReserveKeeper | null };
  readonly lastHeartbeatAtMs: () => number | null;
  /** セッションのオーガナイザーの会話へ、フロントの文と同じ道で置く */
  readonly sendToOrganizer: (sessionId: string, text: string) => Promise<boolean>;
  /** ローカル検証環境の、作り直せるものを片付ける。消せないものがあれば偽 */
  readonly cleanLocalEnvs: (isTight: boolean) => Promise<boolean>;
  /** 満杯で止まったセッションを、作業場所を確かめて再開する */
  readonly onInterrupted: (sessionIds: readonly string[]) => void;
};

/** これから止まる理由（スリープ・シャットダウン）の知らせ。受けたら起こし、サーバーに届くまで見張りを待たせる */
function createOfflineNotice({ deps, logger, now, waker }: RunBase, onSlept: (fromMs: number, atMs: number) => void) {
  let goingOffline: { readonly reason: PowerEvent; readonly atMs: number; readonly sent: () => void } | null = null;
  let stopPowerWatch: (() => void) | null = null;
  /** 止まる理由の待ちを解く（送れた・次の知らせが来た・止める） */
  const release = (): void => {
    goingOffline?.sent();
    goingOffline = null;
  };
  const onEvent = async (event: PowerEvent): Promise<void> =>
    await new Promise<void>((resolve) => {
      release();
      goingOffline = { reason: event, atMs: now(), sent: resolve };
      waker.wake();
    });
  return {
    /** ハートビートに載せる理由。受けてから時間がたったものは載せない */
    reason: (): PowerEvent | null => (goingOffline !== null && now() - goingOffline.atMs < OFFLINE_REASON_MS ? goingOffline.reason : null),
    isWaiting: (): boolean => goingOffline !== null,
    /** サーバーが受けた理由が、待っているものなら待ちを解く */
    reported: (reason: HeartbeatRequest["offline_reason"]): void => {
      if (goingOffline !== null && reason === goingOffline.reason) release();
    },
    watch: (): void => {
      stopPowerWatch = deps.powerWatch?.({ onEvent, onSlept, logger }) ?? null;
    },
    isWatching: (): boolean => stopPowerWatch !== null,
    close: (): void => {
      stopPowerWatch?.();
      release();
    },
  };
}

/** 置き場の報告をハートビートの欄にする。残りの数は、storage の中に入れると前の版の API が要求ごと断るので、外の欄に移す */
function storageFieldsOf({ top_remaining: remaining, ...storage }: MachineStorage): Pick<HeartbeatRequest, "storage" | "storage_top_remaining"> {
  return { storage, ...(remaining === undefined ? {} : { storage_top_remaining: remaining }) };
}

/** 判断の要らない片付けと、判断の要る片付け。止まっているセッションも起こさずに片付け、サーバーに届かなくても続ける */
function createCleanups({ logger, machineId, now }: RunBase, { docker, sessions, sendToOrganizer, cleanLocalEnvs }: StorageDeps, storage: StorageMonitor) {
  /** 片付けの側に渡すセッション。一時停止のものを触らないことは、片付けの側が決める */
  const sessionsToClean = async () => (await sessions.manager.state()).sessions ?? [];
  /** 判断の要らない片付け（disk-space.md の「消し方」） */
  const cleaner = createStorageCleaner({
    docker,
    machineId,
    now,
    sessions: sessionsToClean,
    logger,
    cleanLocalEnvs,
    onCleaned: (summary) => void storage.note({ type: "cleaned", at: new Date(now()).toISOString(), ...summary }),
  });
  /** 判断の要る片付け（disk-space.md の「判断する AI」）。動いているセッションのオーガナイザーに先に頼み、返事が無ければ片付けの判断のコンテナに回す */
  const actions = createStorageActions({ docker, machineId, runnerOf: (sessionId, command) => sessions.manager.runnerOf(sessionId, command) });
  const asks = createStorageAsks({
    now,
    logger,
    sessions: sessionsToClean,
    facts: actions.facts,
    execute: actions.execute,
    // セッションのオーガナイザーの会話へ、フロントの文と同じ道で置く。置いた文の ID はサーバーの入力に無いので、フロントの文の受け渡しに混ざらない
    send: sendToOrganizer,
    // Claude Code の入ったイメージは、このマシンのセッションのコンテナのイメージを使う
    judge: createJudgeRunner({
      docker,
      machineId,
      image: async () => {
        for (const { session_id } of await sessionsToClean()) {
          const image = await containerImage(docker, sessions.containerOf(session_id), 30_000);
          if (image !== null) return image;
        }
        return null;
      },
    }),
    record: async (line) => await storage.record(line),
    decisions: storage.decisions,
    causes: () => storage.causes(),
  });
  return { cleaner, asks };
}

/** 予備タンクの見張りに渡すもの */
function keeperDepsOf({ dir, io, logger, now, signal, sleep, waker }: RunBase, { rawDocker, sessions, onInterrupted }: StorageDeps, storage: StorageMonitor, resumes: SessionResumes): ReserveKeeperDeps {
  const dockerHost = createDockerHost(io.platform);
  return {
    reserve: createReserve({ dir }),
    measure: storage.measureNow,
    dockerAlive: async () => (await rawDocker(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 30_000 }).catch(() => null))?.code === 0,
    desktopRunning: dockerHost.desktopRunning,
    restartDocker: dockerHost.restartDocker,
    cleanup: sessions.manager.cleanup,
    runningSessions: async () => (await sessions.manager.state()).sessions?.filter((s) => s.state === "running").map((s) => s.session_id) ?? null,
    // 予備タンクを確かめた後に呼ばれる。次の間隔を待たずにハートビートを送り、利用者が Docker を終了した後と同じく、作業場所を確かめてからサーバーに再開を頼む
    resume: async (ids) => {
      logger.info("storage_sessions_resume_asked", { count: ids.length });
      onInterrupted(ids);
      resumes.ask(ids);
      waker.wake();
    },
    // 「休ませる」「終了する」で止めている間は、予備タンクを消さない（pc-stop.md）
    userStopped: async () => await isMachineStopped(dir),
    now,
    wait: async (ms) => await sleep(ms, signal),
    logger,
  };
}

/** PC 本体の空きを測り、測り直すか古くなったら、動いているセッションの NDF へ渡す回（disk-space.md の「NDF との受け渡し」） */
function createHostDiskTick({ dir, log }: RunBase, sessions: Sessions, storage: StorageMonitor, notifier: StorageNotifier, keeper: ReserveKeeper): () => Promise<void> {
  let delivered: string | null = null;
  return async () => {
    await storage.tick();
    // 利用者が休ませている間に Docker が止まっているのは、異常として知らせない
    const dockerStopped = keeper.dockerStopped() && !(await isMachineStopped(dir));
    await notifier.tick({ stage: storage.stage(), reserveMissing: keeper.reserveMissing(), dockerStopped, report: storage.report() });
    const disk = storage.hostDisk();
    const key = disk?.measured_at ?? "none";
    if (key === delivered) return;
    delivered = key;
    const failed = await deliverHostDisk(await sessions.places(), disk);
    if (failed > 0) log("host_disk_not_delivered", { containers: failed });
  };
}

export function createStorage(base: RunBase, storageDeps: StorageDeps) {
  const { deps, dir, io, log, logger, now, signal } = base;
  const { rawDocker, sessions, reserve, lastHeartbeatAtMs } = storageDeps;
  /** PC 本体のストレージの見張り（disk-space.md）。サーバーに届かなくても、一時停止の間も測り続ける */
  const storage = createStorageMonitor({ dir, io, docker: rawDocker, ...(deps.storagePs === undefined ? {} : { ps: deps.storagePs }), now, logger, offline: () => { const at = lastHeartbeatAtMs(); return at === null || now() - at > OFFLINE_AFTER_MS; } });
  /** 推移の記録のうち、サーバーへ送る行（つながり直した後の推移と出来事） */
  const storageLog = createStorageLogSender({ dir, now });
  /** PC の OS の通知。サーバーに届かなくても、Docker が止まっていても出す */
  const storageNotifier = createStorageNotifier({ dir, now, show: deps.osNotice ?? null, note: storage.note, hostname: () => hostname(), logger });
  const offline = createOfflineNotice(base, (fromMs, atMs) => void storage.note({ type: "asleep", from: new Date(fromMs).toISOString(), at: new Date(atMs).toISOString() }));
  const { cleaner, asks } = createCleanups(base, storageDeps, storage);
  /** 満杯で Docker が止まる前に動いていたセッションの再開を、ハートビートで頼む */
  const resumes = createSessionResumes();
  const keeperDeps = keeperDepsOf(base, storageDeps, storage, resumes);
  reserve.keeper ??= typeof deps.reserveKeeper === "function" ? deps.reserveKeeper(keeperDeps) : createReserveKeeper(keeperDeps);
  const keeper = reserve.keeper;
  const tickHostDisk = createHostDiskTick(base, sessions, storage, storageNotifier, keeper);

  /** ハートビートに足す、ストレージの通知の欄（disk-space.md の「サービスの側」）。止まる理由は、休ませた印・スリープ・シャットダウンの順に見る */
  const storageFields = (stopMark: StopMark | null, lines: HeartbeatRequest["storage_log"] & object): Partial<HeartbeatRequest> => {
    const reason = stopMark !== null && stopMark.phase !== "starting" ? "user_stopped" : offline.reason();
    return {
      ...(reason === null ? {} : { offline_reason: reason }),
      ...(keeper.reserveMissing() ? { reserve_missing: true as const } : {}),
      ...(lines.length === 0 ? {} : { storage_log: lines }),
      ...(storageNotifier.wantsOwner() ? { owner_wanted: true as const } : {}),
    };
  };
  /** サーバーが受けたハートビートの、ストレージの通知の欄の後始末 */
  const storageReplied = async (body: HeartbeatRequest, response: HeartbeatResponse | undefined, cursor: Parameters<typeof storageLog.seen>[0] | null): Promise<void> => {
    offline.reported(body.offline_reason);
    if (response?.storage_log_seen === true && cursor !== null) await storageLog.seen(cursor);
    if (response?.storage_acknowledged !== undefined) await storageNotifier.acknowledged(response.storage_acknowledged);
    if (response?.owner !== undefined) await storageNotifier.owner(response.owner);
  };

  return {
    keeper,
    resumes,
    stage: () => storage.stage(),
    /** 時刻を待たずに空きを測り直す。測れなければ null */
    measure: storage.measureNow,
    /** ストレージの上限で始められなかったときの、待てば空くか、待っても通らないか。判定を読めなければ null */
    startLimit: async (code: StartLimitCode): Promise<StartLimit | null> => startLimitOf(code, await storage.measureNow(), keeper),
    sessionBytes: storage.sessionBytes,
    containerSizes: storage.containerSizes,
    release: (sessionId: string): Promise<void> => cleaner.release(sessionId),
    /** 繰り返しの 1 回ごと。空きを測って渡し、片付けを進める。終わりは待たない */
    tick: (): void => {
      void tickHostDisk()
        .catch(() => {
          if (signal?.aborted !== true) log("host_disk_not_delivered", { reason: "error" });
        })
        .then(async () => {
          await cleaner.tick(storage.stage());
          await asks.tick(storage.stage());
        });
      void keeper.tick();
    },
    /** 送っていない推移の記録 */
    nextLog: () => storageLog.next().catch(() => null),
    fields: storageFields,
    replied: storageReplied,
    /** 会話の一覧と一緒に、毎回のハートビートに載せる欄。一時停止の間も載せる（disk-space.md の「サービスの側」） */
    report: (): Partial<HeartbeatRequest> => {
      const storageReport = storage.report();
      return {
        ...(storageReport === null ? {} : storageFieldsOf(storageReport)),
        ...(storage.unmeasured() ? { storage_unmeasured: true as const } : {}),
      };
    },
    /** スリープ・シャットダウンの見張りを始める。受けたら、理由を載せたハートビートをすぐ送り、送り終えるまで待つ */
    watchPower: offline.watch,
    /** スリープとシャットダウンを見張っているか */
    watchesPower: offline.isWatching,
    close: offline.close,
    area: {
      due: () => ({ resumesDue: resumes.due() }),
      unreported: () => offline.isWaiting(),
      isHurried: () => offline.isWaiting(),
      heard: (response) => resumes.settled(response.resumes_settled ?? []),
      // ストレージの片付けの依頼への返し（`nd-storage`）は、ここで受けて結果を書き戻す
      readRequests: async (reading, place) => {
        for (const answer of storageAnswersOf(reading)) await writeStorageOutcome(sessions.jobs, place.container_id, answer.request_id, await asks.receive(place.container_id, answer));
        return false;
      },
    } satisfies RunArea as RunArea,
  };
}

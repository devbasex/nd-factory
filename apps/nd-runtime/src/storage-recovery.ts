import type { HeartbeatContainers } from "@nd-factory/contracts/machine-endpoint";
import type { StartLimit, StartLimitCode } from "@nd-factory/contracts/rows/local";
import { type CommandRunner, createCommandRunner, type StreamRunner } from "./command.ts";
import type { LogWriter } from "./logs.ts";
import { floorsOf, RECOVER_MARGIN_BYTES, storageCapacity, type StorageReading } from "./storage.ts";
import { type Reserve, reserveShortBytes, startFreeBytes } from "./storage-reserve.ts";
import type { StorageTarget } from "./storage-target.ts";

// 予備タンクの見張りと、満杯で Docker が止まったときの復旧（#1715。設計は docs/nd-factory/disk-space.md の「予備タンク」「Docker が止まったときの復旧」）。
// 予備タンクを確かめるまでは、通常のコンテナ（nd-factory のコンテナのうち、片付けの役のほかのすべて）を起こさない。
// 判定は `allowed` の 1 つで、コンテナを起こす `docker` の引数はすべて `guardDocker`・`guardStream` を通る。サーバーにも AI にも頼らない

const MINUTE_MS = 60_000;
/** 見張る間隔。Docker が応えないのを数える間（1 分）も兼ねる */
const TICK_MS = MINUTE_MS;
/** Docker が続けてこの回数応えなければ、止まったとみる */
const MISSES_TO_STOPPED = 3;
/** Docker を起こし直す回数と、1 回ごとに応えるのを待つ長さ・見る間隔 */
const RESTART_TRIES = 3;
const RESTART_WAIT_MS = 5 * MINUTE_MS;
const RESTART_POLL_MS = 10_000;
/** 片付けて測り直す回数。超えたら知らせて待つ（測り直しと作り直しは続ける） */
const CLEANUP_ROUNDS = 3;

/** コンテナを起こす `docker` の引数か（`run`・`start`・`restart`・`unpause` と、その `container` の形） */
export function startsContainer(args: readonly string[]): boolean {
  const [first, second] = args;
  const starts = (word: string | undefined): boolean => word === "run" || word === "start" || word === "restart" || word === "unpause";
  return starts(first) || (first === "container" && starts(second));
}

/** 予備タンクを確かめる前に、コンテナを起こそうとした */
class StorageReserving extends Error {
  readonly code = "STORAGE_RESERVING";
  constructor() {
    super("予備タンクを確かめるまで、コンテナを起こしません");
  }
}

/** `docker` の実行器に判定を掛ける。通常のコンテナを起こせない間は、起こす引数を打たずに StorageReserving を投げる */
export function guardDocker(runner: CommandRunner, allowed: () => boolean): CommandRunner {
  return async (args, opts) => {
    if (startsContainer(args) && !allowed()) throw new StorageReserving();
    return await runner(args, opts);
  };
}

/** 標準入出力を流す `docker` の実行器に判定を掛ける。起こせない間は、打たずに終わりを StorageReserving で返す */
export function guardStream(runner: StreamRunner, allowed: () => boolean): StreamRunner {
  return (args) => {
    if (!startsContainer(args) || allowed()) return runner(args);
    const exited = Promise.reject(new StorageReserving());
    // 待つ前に捨てられても、処理されない拒否にしない
    exited.catch(() => undefined);
    return { onOutput: () => undefined, write: () => undefined, kill: () => undefined, exited };
  };
}

/** 外のコマンドを打ち、終了コードを返す。起動できない・時間内に終わらなければ null */
type HostRun = (command: string, args: readonly string[], timeoutMs: number) => Promise<number | null>;
const hostRun: HostRun = async (command, args, timeoutMs) => await createCommandRunner(command)(args, { timeoutMs }).then((result) => result.code, () => null);

const DESKTOP_KINDS: ReadonlySet<StorageTarget["kind"]> = new Set(["docker_desktop_mac", "docker_desktop_linux", "docker_desktop_wsl"]);
const COMMAND_MS = 60_000;
const RESTART_COMMAND_MS = 3 * MINUTE_MS;
/** WSL2 から Windows の PowerShell で打つ文 */
const powershell = (script: string): [string, string[]] => ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]];

/**
 * PC 本体の Docker Desktop を見て、起こし直す（disk-space.md の「予備タンクを消す条件」「Docker が止まったときの復旧」の 2）。
 * Linux の Docker Engine とほか（OrbStack など）は、管理者の権限が要るか起こし方が決まらないので起こさない
 */
export function createDockerHost(platform: NodeJS.Platform, run: HostRun = hostRun): Pick<ReserveKeeperDeps, "desktopRunning" | "restartDocker"> {
  return {
    desktopRunning: async (kind) => {
      if (!DESKTOP_KINDS.has(kind)) return null;
      // 満杯でエンジンが落ちたときはアプリが残り、利用者が終えたときはアプリも終わる。見られなければ「終えた」とみて消さない
      const [command, args] = kind === "docker_desktop_wsl" ? powershell("if (Get-Process 'Docker Desktop' -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }") : ["pgrep", ["-x", "com.docker.backend"]];
      return (await run(command, args, COMMAND_MS)) === 0;
    },
    restartDocker: async (kind) => {
      if (!DESKTOP_KINDS.has(kind)) return false;
      if ((await run("docker", ["desktop", "restart"], RESTART_COMMAND_MS)) === 0) return true;
      // Docker Desktop の CLI が無い版。アプリを起こす
      const [command, args] =
        kind === "docker_desktop_wsl"
          ? powershell("Start-Process \"$env:ProgramFiles\\Docker\\Docker\\Docker Desktop.exe\"")
          : platform === "darwin"
            ? ["open", ["-a", "Docker"]]
            : ["systemctl", ["--user", "restart", "docker-desktop"]];
      return (await run(command, args, RESTART_COMMAND_MS)) === 0;
    },
  };
}

/** 止まる前に動いていたセッションの再開の依頼（docs/nd-factory/detail/storage-reserve.md の「止まる前のセッションの再開」）。ハートビートでサーバーに頼み、済んだと返るまで持つ */
export type SessionResumes = {
  ask(sessionIds: readonly string[]): void;
  /** 頼んだ後、まだハートビートを送っていないか */
  due(): boolean;
  /** 次のハートビートに載せるもの。止まっているコンテナの分だけで、もう動いているか消えたものは忘れる。Docker を使えない回は載せない */
  next(containers: HeartbeatContainers | undefined): string[];
  settled(sessionIds: readonly string[]): void;
};

export function createSessionResumes(): SessionResumes {
  const wanted = new Set<string>();
  let asked = false;
  return {
    ask: (sessionIds) => {
      for (const id of sessionIds) wanted.add(id);
      asked = wanted.size > 0;
    },
    due: () => asked,
    next: (containers) => {
      asked = false;
      if (containers?.state !== "ready" || containers.sessions === undefined) return [];
      const stopped = new Set<string>(containers.sessions.filter((s) => s.state === "stopped").map((s) => s.session_id));
      for (const id of wanted) if (!stopped.has(id)) wanted.delete(id);
      return [...wanted];
    },
    settled: (sessionIds) => {
      for (const id of sessionIds) wanted.delete(id);
    },
  };
}

/** 見張りの今の段。ready は通常のコンテナを起こしてよい */
type Phase = "checking" | "ready" | "reserving" | "recovering" | "docker_stopped" | "docker_not_restarted";

export type ReserveKeeperDeps = {
  reserve: Reserve;
  /** 時刻を待たずに PC 本体の空きを測る。Docker が応えなければ、前に決めた場所を測る。測れなければ null */
  measure(): Promise<StorageReading | null>;
  /** Docker が応えるか（`docker info`） */
  dockerAlive(): Promise<boolean>;
  /** Docker Desktop のアプリのプロセスが残っているか。Docker Desktop でなければ null（Linux の Docker Engine などは見ない） */
  desktopRunning(kind: StorageTarget["kind"]): Promise<boolean | null>;
  /** Docker を起こし直す合図を出す。起こせない（Linux の Docker Engine など）か、合図を出せなければ偽 */
  restartDocker(kind: StorageTarget["kind"]): Promise<boolean>;
  /** 判断の要らない片付け。#1718 の nd ランタイムのコンテナが入るまでは、今の nd ランタイムが行う */
  cleanup(): Promise<void>;
  /** 今動いているセッション。Docker に聞けなければ null */
  runningSessions(): Promise<readonly string[] | null>;
  /** 止まる前に動いていたセッションを再開する */
  resume(sessionIds: readonly string[]): Promise<void>;
  /** 利用者が「休ませる」「終了する」（#1721）で止めている間か。この間は予備タンクを消さない */
  userStopped(): Promise<boolean>;
  now(): number;
  wait(ms: number): Promise<void>;
  logger: LogWriter;
};

export type ReserveKeeper = {
  /** 見る時刻が来ていれば、予備タンクと Docker を見て、要れば作り直し・復旧する。前の回が終わっていなければ何もしない */
  tick(): Promise<void>;
  /** 通常のコンテナを動かしてよいか。予備タンクを使用量で確かめた後だけ真 */
  allowed(): boolean;
  /** ハートビートに載せる Docker の状態。予備タンクを確かめる前と、Docker を起こせずに止めたことを足す */
  hostState(docker: HeartbeatContainers["state"]): HeartbeatContainers["state"];
  /** 予備タンクを作れずに諦めたか、Docker を起こし直せなかった。起動の直後の、まだ確かめている間は偽（disk-space.md の「予備タンクが無い間」） */
  reserveMissing(): boolean;
  /** 空きは足りたのに、予備タンクを置けなかった。待っても、空きを増やしても作れるとは限らない */
  reserveUnplaceable(): boolean;
  /** Docker が止まっていて、nd-factory は起こさない（利用者が終えた・空きのある停止・休ませている） */
  dockerStopped(): boolean;
};

/**
 * 始める指示をストレージの上限で始められなかったときに、待てば空くか、待っても通らないかを決める（detail/storage-reserve.md の「ストレージの上限で始められないとき」）。
 * 停止の段階は、抜けるのに要る空きがもうあれば待てば戻る。予備タンクは、片付けても空きが足りずに諦めるまでは、確保が進むのを待てばよい。
 * 測れないか、空きのほかの理由で予備タンクを置けなければ、どちらとも言えないので null
 */
export function startLimitOf(code: StartLimitCode, reading: StorageReading | null, keeper: Pick<ReserveKeeper, "reserveMissing" | "reserveUnplaceable">): StartLimit | null {
  if (reading === null) return null;
  const isLow = code === "storage_low";
  if (!isLow && keeper.reserveUnplaceable()) return null;
  const keepBytes = isLow ? floorsOf(reading.totalBytes).stop + RECOVER_MARGIN_BYTES : startFreeBytes(reading.totalBytes, false);
  if (reading.freeBytes >= keepBytes || (!isLow && !keeper.reserveMissing())) return { waiting: true };
  return { capacity: storageCapacity(reading, keepBytes) };
}

export function createReserveKeeper(deps: ReserveKeeperDeps): ReserveKeeper {
  let open = false;
  let phase: Phase = "checking";
  let running = false;
  let lastTickAtMs: number | null = null;
  let misses = 0;
  /** 予備タンクを作るために片付けた回数。作れたら 0 に戻す */
  let rounds = 0;
  let shortLogged = false;
  /** 予備タンクを作ろうとして、足りないか作れずに諦めた。作れたら偽に戻す */
  let gaveUp = false;
  /** 諦めた理由が、空きの不足でなく、置けなかったこと */
  let unplaceable = false;
  /** Docker が動いていて予備タンクがある間に、最後に見た動いているセッション */
  let lastRunning: readonly string[] = [];
  /** 予備タンクを消して起こし直した後に、再開するセッション */
  let resumeAfter: readonly string[] | null = null;

  const enter = (next: Phase, fields: Record<string, string | number> = {}): void => {
    if (phase === next) return;
    phase = next;
    const level = next === "docker_not_restarted" ? "error" : next === "ready" || next === "reserving" ? "info" : "warn";
    deps.logger[level]("storage_reserve_phase", { phase: next, ...fields });
  };

  /** 予備タンクを作り、使用量で確かめてから、通常のコンテナを許し、止まる前に動いていたセッションを再開する */
  const restore = async (): Promise<void> => {
    enter("reserving");
    for (;;) {
      if (await deps.reserve.verified()) break;
      const reading = await deps.measure();
      if (reading === null) return;
      const short = reserveShortBytes(reading.freeBytes, reading.totalBytes, deps.reserve.sizeBytes);
      if (short === 0) {
        const made = await deps.reserve.create(reading.target.paths[0] ?? "");
        if (made !== "created") {
          deps.logger.warn("storage_reserve_not_created", { result: made });
          gaveUp = true;
          unplaceable = true;
          return;
        }
        continue;
      }
      unplaceable = false;
      if (rounds >= CLEANUP_ROUNDS) {
        if (!shortLogged) deps.logger.warn("storage_reserve_short", { short_bytes: short, free_bytes: reading.freeBytes });
        shortLogged = true;
        gaveUp = true;
        return;
      }
      rounds += 1;
      await deps.cleanup().catch(() => undefined);
    }
    open = true;
    gaveUp = false;
    unplaceable = false;
    rounds = 0;
    shortLogged = false;
    enter("ready");
    const ids = resumeAfter;
    resumeAfter = null;
    if (ids !== null && ids.length > 0) await deps.resume(ids);
  };

  /** Docker を起こし直し、応えるまで待つ。RESTART_TRIES 回で応えなければ偽 */
  const restart = async (kind: StorageTarget["kind"]): Promise<boolean> => {
    for (let attempt = 1; attempt <= RESTART_TRIES; attempt += 1) {
      if (!(await deps.restartDocker(kind))) return false;
      for (let waited = 0; waited < RESTART_WAIT_MS; waited += RESTART_POLL_MS) {
        await deps.wait(RESTART_POLL_MS);
        if (await deps.dockerAlive()) return true;
      }
      deps.logger.warn("storage_docker_restart_waiting", { attempt });
    }
    return false;
  };

  /** Docker が応えない回。予備タンクを消す条件がそろったときだけ、消して起こし直す */
  const whenDown = async (): Promise<void> => {
    if (phase === "docker_not_restarted" || phase === "docker_stopped") return;
    misses += 1;
    if (misses < MISSES_TO_STOPPED) return;
    const reading = await deps.measure();
    const kind = reading?.target.kind ?? "other";
    const desktop = await deps.desktopRunning(kind);
    const full = reading !== null && reading.freeBytes < deps.reserve.sizeBytes;
    // 利用者が終えた Docker・空きのある停止・利用者が止めている間は、消さず起こさない。止まっていることだけを残す
    if (desktop === false || !full || (await deps.userStopped()) || !(await deps.reserve.verified())) {
      enter("docker_stopped", { desktop: desktop === null ? "none" : String(desktop), full: String(full) });
      return;
    }
    open = false;
    enter("recovering", { free_bytes: reading.freeBytes });
    resumeAfter = lastRunning;
    await deps.reserve.release();
    deps.logger.warn("storage_reserve_released", { free_bytes: reading.freeBytes });
    if (!(await restart(kind))) {
      enter("docker_not_restarted", { tries: RESTART_TRIES });
      return;
    }
    misses = 0;
    await restore();
  };

  const whenAlive = async (): Promise<void> => {
    misses = 0;
    if (open && !(await deps.reserve.verified())) {
      // 置いた予備タンクが消えた（利用者が消したなど）。作り直すまで通常のコンテナを起こさない
      open = false;
      deps.logger.warn("storage_reserve_missing");
    }
    if (!open) await restore();
    if (!open) return;
    enter("ready");
    const sessions = await deps.runningSessions();
    if (sessions !== null) lastRunning = sessions;
  };

  return {
    tick: async () => {
      const nowMs = deps.now();
      if (running || (lastTickAtMs !== null && nowMs - lastTickAtMs < TICK_MS)) return;
      running = true;
      lastTickAtMs = nowMs;
      try {
        if (await deps.dockerAlive()) await whenAlive();
        else await whenDown();
      } catch (error) {
        deps.logger.warn("storage_reserve_failed", { reason: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "error" });
      } finally {
        running = false;
      }
    },
    allowed: () => open,
    reserveMissing: () => phase === "docker_not_restarted" || (!open && gaveUp),
    reserveUnplaceable: () => !open && unplaceable,
    dockerStopped: () => phase === "docker_stopped",
    hostState: (docker) => {
      if (phase === "docker_not_restarted") return "docker_not_restarted";
      return docker === "ready" && !open ? "storage_reserving" : docker;
    },
  };
}

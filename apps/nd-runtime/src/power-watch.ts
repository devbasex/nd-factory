import type { Logger } from "@nd-factory/core/log";
import type { StreamProcess, StreamRunner } from "./command.ts";

// スリープとシャットダウンを先に知る（docs/nd-factory/disk-space.md の「連絡が途絶えたとき」）。外のライブラリを使わず、OS の標準の仕組みを子のプロセスで受ける。
// 受けたら、サーバーへ理由（offline_reason）を送り終えるまで待つ。受けられないとき（相互運用を切っている・D-Bus が無い）は、起きた後の時計の飛びから
// スリープしていたと分かった間を推移の記録に残し、つながり直した後にサーバーが知らせを直す

export type PowerEvent = "sleep" | "shutdown";
export type PcOs = "darwin" | "linux" | "wsl";

/** 1 分ごとの見回りの間がこれを超えたら、その間はスリープしていたとみる */
const SLEPT_GAP_MS = 5 * 60_000;
const CHECK_EVERY_MS = 30_000;
/** 起こしてからこれより早く終わった子は、この PC では使えないとみる */
const UNUSABLE_WITHIN_MS = 10_000;
/** 子を止めた・終わった後に、起こし直すまで */
const RESTART_AFTER_MS = 30_000;
/** 理由を送り終えるのを待つ長さ（systemd-logind の既定の待ちの上限 InhibitDelayMaxSec に合わせる） */
const SEND_WAIT_MS = 5_000;

// macOS: AppKit の NSWorkspaceWillSleepNotification・NSWorkspaceWillPowerOffNotification を JXA で受け、1 行ずつ書く
const MAC_SCRIPT = [
  "ObjC.import('AppKit');",
  "const say = (word) => $.NSFileHandle.fileHandleWithStandardOutput.writeData($(`nd-power:${word}\\n`).dataUsingEncoding($.NSUTF8StringEncoding));",
  "ObjC.registerSubclass({ name: 'NdPowerWatch', methods: { 'willSleep:': { types: ['void', ['id']], implementation: () => say('sleep') }, 'willPowerOff:': { types: ['void', ['id']], implementation: () => say('shutdown') } } });",
  "const watcher = $.NdPowerWatch.alloc.init;",
  "const center = $.NSWorkspace.sharedWorkspace.notificationCenter;",
  "center.addObserverSelectorNameObject(watcher, 'willSleep:', $.NSWorkspaceWillSleepNotification, $());",
  "center.addObserverSelectorNameObject(watcher, 'willPowerOff:', $.NSWorkspaceWillPowerOffNotification, $());",
  "$.NSRunLoop.currentRunLoop.run;",
].join("\n");

// WSL2: Windows の Win32_PowerManagementEvent（EventType 4 が休止に入る）を受ける。シャットダウンは WSL2 が止まる前の SIGTERM で知る
const WSL_SCRIPT = [
  "Register-WmiEvent -Query 'SELECT * FROM Win32_PowerManagementEvent WHERE EventType = 4' -SourceIdentifier ndpower | Out-Null",
  "while ($true) { Wait-Event -SourceIdentifier ndpower | Remove-Event; [Console]::Out.WriteLine('nd-power:sleep'); [Console]::Out.Flush() }",
].join("; ");

/** OS ごとに打つコマンド。Linux は systemd-logind の信号を gdbus で受け、systemd-inhibit の delay の錠で、送り終えるまで待たせる */
export function powerWatchCommand(os: PcOs): { readonly command: string; readonly args: readonly string[] } {
  switch (os) {
    case "darwin":
      return { command: "osascript", args: ["-l", "JavaScript", "-e", MAC_SCRIPT] };
    case "linux":
      return {
        command: "systemd-inhibit",
        args: ["--what=sleep:shutdown", "--mode=delay", "--who=nd-factory", "--why=nd-factory に、止まることを知らせる", "gdbus", "monitor", "--system", "--dest", "org.freedesktop.login1", "--object-path", "/org/freedesktop/login1"],
      };
    case "wsl":
      return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", WSL_SCRIPT] };
  }
}

/** 子の出力の 1 行から、受けた知らせ。ほかの行（スリープから戻った false など）は null */
export function powerEventOf(line: string): PowerEvent | null {
  if (/PrepareForSleep \(true,?\)/.test(line) || /^nd-power:sleep\s*$/.test(line)) return "sleep";
  if (/PrepareForShutdown \(true,?\)/.test(line) || /^nd-power:shutdown\s*$/.test(line)) return "shutdown";
  return null;
}

/** 見回りの前の時刻と今から、スリープしていた間。飛んでいなければ null */
export function sleptBetween(lastMs: number, nowMs: number): { readonly fromMs: number; readonly atMs: number } | null {
  return nowMs - lastMs > SLEPT_GAP_MS ? { fromMs: lastMs, atMs: nowMs } : null;
}

export type PowerWatchDeps = {
  readonly os: PcOs | null;
  /** コマンドの名前から、出力を読む実行器を作る（本物は createStreamRunner） */
  readonly streamOf: (command: string) => StreamRunner;
  /** 止まる前の知らせを受けた。サーバーへ送り終えたら解く */
  readonly onEvent: (event: PowerEvent) => Promise<void>;
  /** 起きた後に、スリープしていた間が分かった */
  readonly onSlept: (fromMs: number, atMs: number) => void;
  readonly now: () => number;
  readonly logger: Pick<Logger, "info" | "warn">;
};

/** 見張りを始める。返す関数で止める */
export function startPowerWatch(deps: PowerWatchDeps): () => void {
  let stopped = false;
  let child: StreamProcess | null = null;
  let restartTimer: NodeJS.Timeout | null = null;
  let last = deps.now();
  const clock = setInterval(() => {
    const now = deps.now();
    const slept = sleptBetween(last, now);
    last = now;
    if (slept !== null) deps.onSlept(slept.fromMs, slept.atMs);
  }, CHECK_EVERY_MS);
  clock.unref();

  const later = (): void => {
    if (stopped || restartTimer !== null) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      start();
    }, RESTART_AFTER_MS);
    restartTimer.unref();
  };

  const start = (): void => {
    if (stopped || deps.os === null) return;
    const { command, args } = powerWatchCommand(deps.os);
    const startedAt = deps.now();
    let own: StreamProcess;
    try {
      own = deps.streamOf(command)(args);
    } catch {
      deps.logger.warn("power_watch_unavailable", { command });
      return;
    }
    child = own;
    let rest = "";
    let handling = false;
    /** 送り終えて、こちらから止めた */
    let released = false;
    own.onOutput((text) => {
      const lines = `${rest}${text}`.split(/\r?\n/);
      rest = lines.pop() ?? "";
      const event = lines.map(powerEventOf).find((e) => e !== null);
      if (event === undefined || handling) return;
      handling = true;
      const sent = Promise.race([deps.onEvent(event), new Promise<void>((resolve) => setTimeout(resolve, SEND_WAIT_MS).unref())]);
      void sent.finally(() => {
        handling = false;
        // Linux は、子を止めて待たせる錠を放す。起きた後に見張り直す
        if (deps.os === "linux" && child === own) {
          released = true;
          own.kill();
        }
      });
    });
    own.exited.then(
      () => {
        if (child === own) child = null;
        if (stopped) return;
        if (!released && deps.now() - startedAt < UNUSABLE_WITHIN_MS) {
          deps.logger.warn("power_watch_unavailable", { command });
          return;
        }
        later();
      },
      () => {
        if (child === own) child = null;
        deps.logger.warn("power_watch_unavailable", { command });
      },
    );
  };

  start();
  return () => {
    stopped = true;
    clearInterval(clock);
    if (restartTimer !== null) clearTimeout(restartTimer);
    child?.kill();
  };
}

import { createHash } from "node:crypto";
import { access, chmod, constants, lstat, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { createClock } from "@nd-factory/core/clock";
import { bundledNodePath, hasBundledNode, launcherPath, launcherScript } from "./bundled-node.ts";
import { hookCalling, removeHook, settingsWithHook } from "./hook-settings.ts";
import type { ExecResult, Io } from "./io.ts";
import { LAUNCHD_LABEL, refusesForOwnService, SERVICE_NAME, serviceFilePath } from "./own-service.ts";
import { orMissing, readState, readTextOrNull, sleep, stateDir, writeFileAtomic, type RuntimeState } from "./state.ts";

// nd ランタイムを利用者の OS ユーザーの常駐サービスとして入れ、外す。管理者の権限（sudo）は使わない。
// 何を行うかは `installPlan` が副作用なしに並べ、`installCommand` が表示して確認を受けてから順に行う

export const RUNTIME_FILE = "nd-runtime.mjs";
/** 0.2 台までが、PC の会話のセッションファイルと問い・文を置いていた場所 */
const HOST_RELAY_DIR = "relay";
/** サービスへの反映（読み直し・起こし直し）が済んでいない印。反映のステップを行う前に置き、すべて済んだら消す。在る間に常駐が受けた SIGTERM は、OS の終了でなく入れ替えとみる（run.ts） */
export const APPLY_PENDING_FILE = "apply-pending";
/** サービスの PATH に必ず入れる、OS の既定の場所（macOS は `/etc/paths` にある場所） */
const SERVICE_PATH_DIRS = {
  linux: ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"],
  darwin: ["/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"],
} as const;
/** Node.js・NDF の更新や端末の終了で消えるパス。版数の入ったものと、fnm が端末ごとに作るリンク */
const UNSTABLE_PATH = /\d+\.\d+\.\d+|\/fnm_multishells\//;
/** `bootout` の後、外れるのを待つ上限。launchd が終わらないサービスを強制終了するまで（既定 20 秒）より長くする */
const UNLOAD_TIMEOUT_MS = 30_000;
const UNLOAD_POLL_MS = 200;
/** サービスの PATH に足す道具（`node` はサービスに書く Node.js の場所を使う）。無ければ名前を表示して進む */
const SERVICE_TOOLS = ["docker", "claude"] as const;
const systemClock = createClock();

export type InstallStep =
  | { id: string; kind: "mkdir"; description: string; path: string; mode: number }
  | { id: string; kind: "copy"; description: string; from: string; to: string }
  | { id: string; kind: "write"; description: string; path: string; content: string; mode?: number }
  | { id: string; kind: "remove"; description: string; path: string; recursive?: boolean }
  | { id: string; kind: "exec"; description: string; command: string; args: readonly string[] }
  | { id: string; kind: "wait-unloaded"; description: string }
  | { id: string; kind: "unhook"; description: string; path: string; runtime: string };

/** 今の手元の状態。`installPlan` はこれを見て、済んでいるステップを飛ばす */
type InstallCurrent = {
  /** 状態ディレクトリがあり、権限が 0700 */
  stateDirReady: boolean;
  /** 前の版の hook がセッションファイルを書いていた、PC の共有ディレクトリがある */
  relayDirPresent: boolean;
  /** 状態ディレクトリの `nd-runtime.mjs` の SHA-256（無ければ null） */
  copySha256: string | null;
  /** 今ある常駐サービスの設定のファイルの中身（無ければ null） */
  serviceFile: string | null;
  /** 常駐サービスが OS に登録されている（systemd は enable 済み、launchd は読み込み済み） */
  serviceLoaded: boolean;
  /** 常駐サービスが動いている */
  serviceRunning: boolean;
  /** 状態ディレクトリの `bin/nd-runtime` の中身（無ければ null） */
  launcherFile: string | null;
  /** 状態ディレクトリに `outdated.json` がある */
  outdatedPresent: boolean;
  /**
   * 前の回が、写し・設定の書き換え・設定のディレクトリの保存の後、サービスへの反映を終えずに止まった。
   * ファイルは揃っていても動いているサービスは古いままなので、読み直しと起こし直しをやり直す
   */
  applyPending: boolean;
};

export type InstallPaths = {
  home: string;
  uid: number;
  /** 常駐サービスが使う Node.js の絶対パス */
  nodePath: string;
  /** `nodePath` が状態ディレクトリの同梱の Node.js（#1718）。真なら、利用者が打つコマンドの入口 `bin/nd-runtime` も置く */
  bundledNode: boolean;
  /** サービスの PATH に足す、打った時の PATH で道具が見つかったディレクトリ */
  toolDirs: readonly string[];
  /** 打った時の PATH のディレクトリと、その実パス。サービスの PATH の並びだけに使う */
  terminalDirs: readonly { dir: string; real: string }[];
  /** サービスに渡す `CLAUDE_CONFIG_DIR`。共有の設定のディレクトリを指す（渡さないなら null） */
  claudeConfigDir: string | null;
  stateDir: string;
  /** 前の版が足した hook のある、PC の Claude Code の settings.json */
  hookedSettings: readonly string[];
  /** 打った配布物 */
  bundlePath: string;
  bundleSha256: string;
  /** 打った時の `XDG_CONFIG_HOME`。NDF の設定のファイルを、利用者の端末と同じ場所で読み書きするよう、サービスにも同じ値を渡す */
  xdgConfigHome: string | null;
  /** Linux で `XDG_STATE_HOME` を使って入れたときの値。サービスにも同じ値を渡す */
  xdgStateHome: string | null;
  current: InstallCurrent;
};

/** 動いている常駐サービスを起こし直すコマンド */
export function restartCommand(platform: NodeJS.Platform, uid: number): [command: string, args: string[]] {
  return platform === "darwin" ? ["launchctl", ["kickstart", "-k", `gui/${uid}/${LAUNCHD_LABEL}`]] : ["systemctl", ["--user", "restart", SERVICE_NAME]];
}

/** OS ごとに作るものを、副作用なしに順に並べる。済んでいるステップは並べない */
export function installPlan(platform: NodeJS.Platform, paths: InstallPaths): readonly InstallStep[] {
  if (platform !== "linux" && platform !== "darwin") throw new Error(`対応していない OS です: ${platform}`);
  const { current } = paths;
  const runtimeCopy = join(paths.stateDir, RUNTIME_FILE);
  const steps: InstallStep[] = unhookSteps(paths.hookedSettings, runtimeCopy);

  if (!current.stateDirReady) {
    steps.push({ id: "mkdir-state", kind: "mkdir", description: `状態ディレクトリを 0700 で作成する: ${paths.stateDir}`, path: paths.stateDir, mode: 0o700 });
  }
  // 初めて入れる（写しが無い）回は「置き換え」ではない
  const copyReplaced = current.copySha256 !== paths.bundleSha256 && current.copySha256 !== null;
  steps.push(...copySteps(paths, runtimeCopy, copyReplaced));

  const launcher = paths.bundledNode ? launcherScript(paths.stateDir, RUNTIME_FILE) : null;
  if (launcher !== null && current.launcherFile !== launcher) {
    const path = launcherPath(paths.stateDir);
    steps.push({ id: "write-launcher", kind: "write", description: `同梱の Node.js で動かすコマンドを書く: ${path}`, path, content: launcher, mode: 0o700 });
  }

  const service = platform === "linux" ? linuxService(paths, runtimeCopy) : darwinService(paths, runtimeCopy);
  const serviceChanged = current.serviceFile !== service.content;
  if (serviceChanged) {
    steps.push({ id: "write-service", kind: "write", description: `常駐サービスの設定を書く: ${service.path}`, path: service.path, content: service.content });
  }
  const state: ServiceState = { serviceChanged, restartNeeded: copyReplaced || current.applyPending };
  steps.push(...(platform === "linux" ? linuxServiceSteps(paths, state) : darwinServiceSteps(paths, service.path, state)));
  // 前の版のサービスが読んでいる間は消さない。待っている hook は、待つ印のファイルが消えると自分で終わる
  if (current.relayDirPresent) {
    const path = join(paths.stateDir, HOST_RELAY_DIR);
    steps.push({ id: "remove-relay", kind: "remove", description: `使わなくなった、PC の会話の共有ディレクトリを削除する: ${path}`, path, recursive: true });
  }
  return steps;
}

/** 常駐サービスへの反映で見る、この回の変化 */
type ServiceState = {
  /** 常駐サービスの設定のファイルを書き換える */
  serviceChanged: boolean;
  /** 写しの置き換え・設定の変更・前の回の反映のやり残しがあり、起こし直す */
  restartNeeded: boolean;
};

/** 写しが配布物と違えば、写しを置き換え、更新の印（outdated.json）があれば消す */
function copySteps(paths: InstallPaths, runtimeCopy: string, copyReplaced: boolean): InstallStep[] {
  if (paths.current.copySha256 === paths.bundleSha256) return [];
  const copy: InstallStep = {
    id: "copy-runtime",
    kind: "copy",
    description: `${copyReplaced ? "nd-runtime.mjs のコピーを新しい配布物に置き換える" : "nd-runtime.mjs をコピーする"}: ${runtimeCopy}`,
    from: paths.bundlePath,
    to: runtimeCopy,
  };
  if (!paths.current.outdatedPresent) return [copy];
  return [
    copy,
    {
      id: "remove-outdated",
      kind: "remove",
      description: "更新が必要なことを示すファイル（outdated.json）を消す",
      path: join(paths.stateDir, "outdated.json"),
    },
  ];
}

const execStep = (id: string, description: string, command: string, args: readonly string[]): InstallStep => ({ id, kind: "exec", description, command, args });

const WAIT_UNLOADED: InstallStep = { id: "wait-unloaded", kind: "wait-unloaded", description: "LaunchAgent がアンロードされるまで待つ" };

/** Linux（systemd の --user）で、サービスを有効にする・読み直させる・起こし直す */
function linuxServiceSteps(paths: InstallPaths, { serviceChanged, restartNeeded }: ServiceState): InstallStep[] {
  const { current } = paths;
  const steps: InstallStep[] = [];
  const restart = execStep("restart-service", "サービスを再起動する", ...restartCommand("linux", paths.uid));
  if (serviceChanged || current.applyPending) steps.push(execStep("daemon-reload", "systemd に設定を読み直させる", "systemctl", ["--user", "daemon-reload"]));
  if (!current.serviceLoaded) {
    steps.push(execStep("enable-service", "サービスを有効にして起動する", "systemctl", ["--user", "enable", "--now", SERVICE_NAME]));
    // 自動起動だけを無効にして動かし続けているサービスは、enable --now では起こし直されない
    if (current.serviceRunning && (restartNeeded || serviceChanged)) steps.push(restart);
  } else if (restartNeeded || serviceChanged) {
    steps.push(restart);
  } else if (!current.serviceRunning) {
    steps.push(execStep("start-service", "止まっているサービスを起動する", "systemctl", ["--user", "start", SERVICE_NAME]));
  }
  return steps;
}

/** macOS（launchd の LaunchAgent）で、読み込む・読み込み直す・起こし直す */
function darwinServiceSteps(paths: InstallPaths, servicePath: string, { serviceChanged, restartNeeded }: ServiceState): InstallStep[] {
  const { current } = paths;
  const domain = `gui/${paths.uid}`;
  const target = `${domain}/${LAUNCHD_LABEL}`;
  const bootstrap = execStep("bootstrap-service", "LaunchAgent を読み込んで起動する", "launchctl", ["bootstrap", domain, servicePath]);
  // `quit` が無効にしたままなら、bootstrap が失敗する。無効でなければ何も変わらない
  if (!current.serviceLoaded) return [execStep("enable-service", "LaunchAgent を有効にする", "launchctl", ["enable", target]), bootstrap];
  if (serviceChanged || current.applyPending) {
    // 前の回で plist を書いた後に止まっていれば、ファイルは揃っていても読み込まれた設定が古い。読み込み直す
    return [
      execStep("bootout-service", "読み込み済みの LaunchAgent をアンロードする", "launchctl", ["bootout", target]),
      // bootout はサービスが終わり切る前に戻ることがあり、その間の bootstrap は失敗する（Input/output error）
      WAIT_UNLOADED,
      bootstrap,
    ];
  }
  if (restartNeeded) return [execStep("kickstart-service", "サービスを再起動する", ...restartCommand("darwin", paths.uid))];
  if (!current.serviceRunning) return [execStep("start-service", "止まっているサービスを起動する", "launchctl", ["kickstart", target])];
  return [];
}

const unhookSteps = (settings: readonly string[], runtime: string): InstallStep[] =>
  settings.map((path) => ({ id: "unhook", kind: "unhook", description: `前のバージョンが追加した Claude Code の hook をアンインストールする（ほかの設定は変更しない）: ${path}`, path, runtime }));

function linuxService(paths: InstallPaths, runtimeCopy: string): { path: string; content: string } {
  const lines = [
    "[Unit]",
    "Description=nd-factory nd ランタイム（コンテナの中の会話をサービスへ送る）",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${systemdQuote(paths.nodePath)} ${systemdQuote(runtimeCopy)} run`,
    "Restart=on-failure",
    "RestartSec=10",
    // 終了コード 3（登録し直しが要る）と 4（更新が要る）は、起こし直しても同じ失敗になる
    "RestartPreventExitStatus=3 4",
    // 既定（control-group）では、0.1.x がサービスの中から切り離して始めた ndf run が残っていると、入れ替えの起こし直しで止まる
    "KillMode=process",
  ];
  if (paths.xdgStateHome !== null) lines.push(`Environment=${systemdQuote(`XDG_STATE_HOME=${paths.xdgStateHome}`)}`);
  for (const [name, value] of serviceEnvironment("linux", paths)) lines.push(`Environment=${systemdQuote(`${name}=${value}`)}`);
  lines.push("", "[Install]", "WantedBy=default.target", "");
  return { path: join(paths.home, ".config", "systemd", "user", SERVICE_NAME), content: lines.join("\n") };
}

/**
 * サービスに持たせる環境変数。PATH には OS の既定の場所と道具の場所だけを入れ、打った時の PATH と同じ順に並べる。
 * 同じ名前の道具が複数の場所にあっても、端末と同じ版が選ばれる。打った時の PATH に無い場所は後ろに足す
 */
function serviceEnvironment(platform: keyof typeof SERVICE_PATH_DIRS, paths: InstallPaths): [string, string][] {
  const dirs = new Set([...SERVICE_PATH_DIRS[platform], ...paths.toolDirs]);
  // 道具の場所は実パスで書くことがある（端末ごとのリンクなど）。そのときは、リンクのあった位置に並べる
  const ordered = paths.terminalDirs.flatMap(({ dir, real }) => [dir, real].find((path) => dirs.has(path)) ?? []);
  return [
    ["PATH", [...new Set([...ordered, ...dirs])].join(delimiter)],
    ...(paths.claudeConfigDir === null ? [] : [["CLAUDE_CONFIG_DIR", paths.claudeConfigDir] satisfies [string, string]]),
    ...(paths.xdgConfigHome === null ? [] : [["XDG_CONFIG_HOME", paths.xdgConfigHome] satisfies [string, string]]),
  ];
}

/** systemd の設定の値に置けるよう二重引用符で囲み、`\`・`"`・`%`（指定子）・`$`（変数展開）を逃がす */
function systemdQuote(value: string): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$");
  return `"${escaped}"`;
}

function darwinService(paths: InstallPaths, runtimeCopy: string): { path: string; content: string } {
  const args = [paths.nodePath, runtimeCopy, "run"].map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  const environment = serviceEnvironment("darwin", paths)
    .map(([name, value]) => `    <key>${name}</key>\n    <string>${xmlEscape(value)}</string>`)
    .join("\n");
  const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${environment}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <!-- 0 以外で終わったときだけ再起動する。終了コード 3・4 は nd ランタイムが印を残して 0 で終わり直す -->
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(paths.stateDir, "launchd.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(paths.stateDir, "launchd.log"))}</string>
</dict>
</plist>
`;
  return { path: join(paths.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`), content };
}

function xmlEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export type InstallDeps = {
  sleep?: (ms: number) => Promise<void>;
  /**
   * サービスへ反映した後に、常駐から `sinceMs` の後の要求がサービスへ届いたかを確かめる（#1129）。届かなければ理由を出して false。
   * 渡さなければ確かめない（コマンドの入口と `setup` が渡す）
   */
  confirmReached?: (dir: string, sinceMs: number) => Promise<boolean>;
  nowMs?: () => number;
};
type InstallOptions = {
  yes: boolean;
};

/** 状態ディレクトリ。対応していない OS なら、理由を出して null */
function stateDirOrTell(io: Io): string | null {
  try {
    return stateDir(io.platform, io.env, io.home);
  } catch (error) {
    io.err(errorMessage(error));
    return null;
  }
}

/** 出した手順を行ってよいか。`--yes` が無ければ聞き、やめたらそう出して false */
async function proceeds(opts: { yes: boolean }, io: Io): Promise<boolean> {
  if (opts.yes || (await confirmed(io, "続けますか? [y/N] "))) return true;
  io.out("キャンセルしました。何も変更していません");
  return false;
}

/** 常駐サービスと hook に書く値を、打った時の環境と状態ディレクトリから集める */
async function installPaths(io: Io, dir: string, state: RuntimeState): Promise<InstallPaths> {
  // 同梱の Node.js があればそれを書き、PC の Node.js の場所を PATH に足さない（#1718）
  const bundledNode = await hasBundledNode(dir);
  const nodePath = bundledNode ? bundledNodePath(dir) : await stableNodePath(io, "install");
  // NDF の中継の端末では CLAUDE_CONFIG_DIR がアカウントのディレクトリを指す。写すと、NDF がどのアカウントも選べない
  const sharedConfigDir = io.env.NDF_SHARED_CONFIG_DIR ?? io.env.CLAUDE_CONFIG_DIR;
  return {
    home: io.home,
    uid: io.uid,
    nodePath,
    bundledNode,
    toolDirs: [...(await findToolDirs(io, SERVICE_TOOLS)), ...(bundledNode ? [] : [dirname(nodePath)])],
    terminalDirs: await Promise.all(pathDirs(io).map(async (dir) => ({ dir, real: await realpath(dir).catch(() => dir) }))),
    claudeConfigDir: sharedConfigDir !== undefined && isAbsolute(sharedConfigDir) ? sharedConfigDir : null,
    stateDir: dir,
    hookedSettings: await settingsWithHook(io, join(dir, RUNTIME_FILE), state.extra_config_dirs ?? []),
    bundlePath: io.scriptPath,
    bundleSha256: await sha256OfFile(io.scriptPath),
    xdgConfigHome: io.env.XDG_CONFIG_HOME !== undefined && isAbsolute(io.env.XDG_CONFIG_HOME) ? io.env.XDG_CONFIG_HOME : null,
    xdgStateHome: io.platform === "linux" && io.env.XDG_STATE_HOME?.startsWith("/") ? io.env.XDG_STATE_HOME : null,
    current: await currentStatus(io, dir),
  };
}

/**
 * 確認を受けた手順を行う。
 * 手順が失敗したか、常駐からの要求が届いたと確かめられなければ false（理由はもう出してある）
 */
async function applyInstall(dir: string, steps: readonly InstallStep[], io: Io, deps: InstallDeps): Promise<boolean> {
  // 反映のステップを行う回は、先に印を置く。途中で失敗したら印が残り、次の回で読み直しと起こし直しをやり直す
  const pendingPath = join(dir, APPLY_PENDING_FILE);
  const applies = steps.some((step) => step.kind === "exec");
  if (applies) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(pendingPath, "", 0o600);
  }
  const appliedFrom = (deps.nowMs ?? systemClock.epochMs)();
  const result = await runSteps(steps, io, deps);
  if (!result.ok) return false;
  if (!applies) return true;
  await rm(pendingPath, { force: true });
  // 起こし直した常駐から要求が届かなければ、インストールできたと言わない（画面ログインの無い常駐で署名できないときなど）
  if (deps.confirmReached !== undefined && !(await deps.confirmReached(dir, appliedFrom))) {
    io.err("常駐サービスはインストールしましたが、常駐からの要求がサービスに届いていません。上の理由を直してから、status で状態を確認してください");
    return false;
  }
  return true;
}

export async function installCommand(opts: InstallOptions, io: Io, deps: InstallDeps = {}): Promise<number> {
  const dir = stateDirOrTell(io);
  if (dir === null) return 1;
  const state = await readState(dir);
  if (!isRegistered(state)) {
    io.err("登録がまだ終わっていません。先に register を実行してください（手順は docs/operations/nd-runtime-setup.md）");
    return 1;
  }
  if (await refusesForOwnService(io, dir, "install")) return 1;

  const steps = installPlan(io.platform, await installPaths(io, dir, state));

  if (steps.length === 0) {
    io.out("nd ランタイムはすでにインストールされています。やることはありません");
    return 0;
  }

  io.out("次を行います（管理者の権限は使いません）:");
  showSteps(io, steps);
  if (!(await proceeds(opts, io))) return 1;
  if (!(await applyInstall(dir, steps, io, deps))) return 1;

  io.out("nd ランタイムをインストールしました");
  if (io.platform === "linux") {
    io.out("ログアウトした後も動かすには、`loginctl enable-linger $USER` が必要です（docs/operations/nd-runtime-setup.md）");
  }
  return 0;
}

/**
 * 常駐サービスの設定のファイルを、今の環境と状態ディレクトリから作り直した中身。同梱の Node.js へ移るときに、常駐の中から書き替えるのに使う（#1718）。
 * `bin/nd-runtime` の中身も返す（同梱の Node.js が無ければ null）
 */
export async function serviceFileOf(io: Io, dir: string): Promise<{ path: string; content: string; launcher: string | null }> {
  const paths = await installPaths(io, dir, (await readState(dir)) ?? {});
  const runtimeCopy = join(dir, RUNTIME_FILE);
  const service = io.platform === "linux" ? linuxService(paths, runtimeCopy) : darwinService(paths, runtimeCopy);
  return { ...service, launcher: paths.bundledNode ? launcherScript(dir, RUNTIME_FILE) : null };
}

/** 書き替えた常駐サービスの設定を読み直させ、起こし直す。常駐の外のプロセス（見張り）から打つ。失敗したら false */
export async function reloadService(io: Io, wait: (ms: number) => Promise<void>): Promise<boolean> {
  if (io.platform === "linux") {
    if ((await io.exec("systemctl", ["--user", "daemon-reload"])).code !== 0) return false;
    const [command, args] = restartCommand("linux", io.uid);
    return (await io.exec(command, args)).code === 0;
  }
  // launchd は、読み込んだときの設定で起こし直す。外してから読み込み直す（外れる前の bootstrap は失敗する）
  await io.exec("launchctl", ["bootout", `gui/${io.uid}/${LAUNCHD_LABEL}`]);
  await waitUnloaded(io, wait);
  return (await io.exec("launchctl", ["bootstrap", `gui/${io.uid}`, serviceFilePath(io)])).code === 0;
}

/**
 * `quit`: 常駐サービスを止め、PC の起動とログインで起きないようにする。設定のファイルは残す。失敗したら理由を出して false。
 * macOS は `bootout` だけでは次のログインで plist が読み込まれるので、`disable` も打つ
 */
export async function disableService(io: Io, wait: (ms: number) => Promise<void> = sleep): Promise<boolean> {
  if ((await readTextOrNull(serviceFilePath(io))) === null) {
    io.out("常駐サービスはインストールされていません。run を直接動かしているときは、そちらも止めてください");
    return true;
  }
  const target = `gui/${io.uid}/${LAUNCHD_LABEL}`;
  const steps: InstallStep[] =
    io.platform === "linux"
      ? [execStep("disable-service", "サービスを止めて無効にする", "systemctl", ["--user", "disable", "--now", SERVICE_NAME])]
      : [
          execStep("disable-service", "LaunchAgent を無効にする", "launchctl", ["disable", target]),
          ...((await serviceProbe(io)).loaded ? [execStep("bootout-service", "LaunchAgent をアンロードする", "launchctl", ["bootout", target]), WAIT_UNLOADED] : []),
        ];
  return (await runSteps(steps, io, { sleep: wait })).ok;
}

/** 終了した後の `start`: 常駐サービスを有効に戻して起こす。動いていれば何も変わらない。失敗したら理由を出して false */
export async function enableService(io: Io): Promise<boolean> {
  const path = serviceFilePath(io);
  if ((await readTextOrNull(path)) === null) {
    io.err("常駐サービスがインストールされていません。install を実行してから、もう一度 start を実行してください");
    return false;
  }
  const steps: InstallStep[] =
    io.platform === "linux"
      ? [execStep("enable-service", "サービスを有効にして起動する", "systemctl", ["--user", "enable", "--now", SERVICE_NAME])]
      : [
          execStep("enable-service", "LaunchAgent を有効にする", "launchctl", ["enable", `gui/${io.uid}/${LAUNCHD_LABEL}`]),
          ...((await serviceProbe(io)).loaded ? [] : [execStep("bootstrap-service", "LaunchAgent を読み込んで起動する", "launchctl", ["bootstrap", `gui/${io.uid}`, path])]),
        ];
  return (await runSteps(steps, io)).ok;
}

/**
 * `restart`: 動いているセッションを止めずに、常駐サービスだけを起こし直す（#2101）。
 * OS のコマンドを直に打つと、常駐は止める合図を OS の終了とみてセッションを止めるので、起こし直す間だけ入れ替えの印を置く
 */
export async function restartServiceCommand(io: Io): Promise<number> {
  const dir = stateDirOrTell(io);
  if (dir === null) return 1;
  const probe = await serviceProbe(io);
  if (!probe.loaded && !probe.running) {
    io.err("常駐サービスが動いていません。終了した nd-factory を戻すなら start、インストールしていなければ install を実行してください");
    return 1;
  }
  const pendingPath = join(dir, APPLY_PENDING_FILE);
  // 前の install の反映のやり残しの印なら、次の install がやり直すまで残す
  const unapplied = await pathExists(pendingPath);
  if (!unapplied) await writeFileAtomic(pendingPath, "", 0o600);
  const result = await runSteps([execStep("restart-service", "サービスを再起動する", ...restartCommand(io.platform, io.uid))], io);
  // 失敗しても消す。残すと、次の OS の終了でセッションを止めなくなる
  if (!unapplied) await rm(pendingPath, { force: true });
  if (!result.ok) return 1;
  io.out("nd ランタイムを再起動しました。動いているセッションは止めていません");
  return 0;
}

/** 打った時の PATH にあるディレクトリ。相対パスは、サービスや hook からは別の場所になるので除く */
const pathDirs = (io: Io): string[] => (io.env.PATH ?? "").split(delimiter).filter((dir) => isAbsolute(dir));

/**
 * 常駐サービスと hook に書く Node.js のパス。今の Node.js と同じ実体を指し、更新しても残るパスを PATH から探す。
 * 無ければ今のパスを返し、更新の後に打ち直しが要ることを表示する
 */
export async function stableNodePath(io: Io, command: "install" | "hook-install"): Promise<string> {
  const current = await realpath(io.execPath).catch(() => io.execPath);
  for (const dir of pathDirs(io)) {
    const candidate = join(dir, "node");
    if (!UNSTABLE_PATH.test(candidate) && (await realpath(candidate).catch(() => null)) === current) return candidate;
  }
  io.out(`Node.js のパスは ${io.execPath} を使います。Node.js を更新してこのパスが無くなったら、${command} をもう一度実行してください`);
  return io.execPath;
}

/** 実行できる `command` のあるディレクトリを、PATH の順に返す */
async function findCommandDirs(io: Io, command: string): Promise<string[]> {
  const found: string[] = [];
  for (const dir of pathDirs(io)) {
    const path = join(dir, command);
    const runnable = await access(path, constants.X_OK).then(() => stat(path)).catch(() => null);
    if (runnable?.isFile() === true) found.push(dir);
  }
  return found;
}

/** 道具ごとの場所。見つからない名前をまとめて表示し、見つかったものだけを返す */
async function findToolDirs(io: Io, names: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  const missing: string[] = [];
  for (const name of new Set(names)) {
    const dir = await findToolDir(io, name);
    if (dir === null) missing.push(name);
    else found.push(dir);
  }
  if (missing.length > 0) io.out(`PATH に見つからないツール: ${missing.join(", ")}。使うものがあれば、インストールしてから install をもう一度実行してください`);
  return found;
}

/**
 * 道具の場所。版数の入らない、端末を閉じても残るものを先に選ぶ。無ければ見つかった場所を書き、更新の後に打ち直しが要ることを表示する
 */
async function findToolDir(io: Io, name: string): Promise<string | null> {
  const dirs = await findCommandDirs(io, name);
  const stable = dirs.find((dir) => !UNSTABLE_PATH.test(join(dir, name)));
  if (stable !== undefined) return stable;
  const [first] = dirs;
  if (first === undefined) return null;
  // 端末ごとのリンク（fnm）は、端末を閉じると消えるので、指す先を書く
  const real = await realpath(first);
  io.out(`${name} の場所は ${join(real, name)} を使います。バージョンで変わる場所なので、${name} か Node.js を更新したら install をもう一度実行してください`);
  return real;
}

export async function uninstallCommand(opts: { yes: boolean; purge: boolean }, io: Io): Promise<number> {
  const dir = stateDirOrTell(io);
  if (dir === null) return 1;
  const steps = await uninstallPlan(io, dir, opts.purge);
  if (steps.length === 0) {
    io.out("nd ランタイムのサービスはインストールされていません。やることはありません");
    return 0;
  }
  io.out("次を行います:");
  showSteps(io, steps);
  if (!(await proceeds(opts, io))) return 1;
  // 常駐だけを外し、動いているセッションは止めない。印があれば、常駐は止める合図を OS の終了とみない
  const pendingPath = join(dir, APPLY_PENDING_FILE);
  if (await pathExists(dir)) await writeFileAtomic(pendingPath, "", 0o600);
  const result = await runSteps(steps, io);
  if (!result.ok) return 1;
  await rm(pendingPath, { force: true });
  io.out(opts.purge ? "nd ランタイムをアンインストールし、状態ディレクトリも削除しました" : `nd ランタイムのサービスをアンインストールしました（状態ディレクトリ ${dir} は残しています。削除するなら --purge）`);
  return 0;
}

/** `detach`: PC の hook と常駐サービスと設定のファイルを消す。セッションは止めた後なので、止める合図の印は置かない。失敗したら理由を出して false */
export async function removeService(io: Io, dir: string): Promise<boolean> {
  return (await runSteps(await uninstallPlan(io, dir, false), io)).ok;
}

/** 状態ディレクトリか。消す前に、取り違えていないかを名前で確かめる */
export const isStateDir = (dir: string): boolean => basename(dir) === "nd-runtime";

async function uninstallPlan(io: Io, dir: string, purge: boolean): Promise<InstallStep[]> {
  const runtimeCopy = join(dir, RUNTIME_FILE);
  const steps = unhookSteps(await settingsWithHook(io, runtimeCopy, (await readState(dir))?.extra_config_dirs ?? []), runtimeCopy);
  const probe = await serviceProbe(io);
  const servicePath = serviceFilePath(io);
  const serviceFileExists = (await readTextOrNull(servicePath)) !== null;

  if (io.platform === "darwin") {
    if (probe.loaded) {
      steps.push({ id: "bootout-service", kind: "exec", description: "LaunchAgent をアンロードする", command: "launchctl", args: ["bootout", `gui/${io.uid}/${LAUNCHD_LABEL}`] });
    }
  } else if (probe.loaded) {
    steps.push({ id: "disable-service", kind: "exec", description: "サービスを止めて無効にする", command: "systemctl", args: ["--user", "disable", "--now", SERVICE_NAME] });
  } else if (probe.running) {
    // 自動起動を無効にしただけ（disable）では、動いているサービスは止まらない。設定を消す前に止める
    steps.push({ id: "stop-service", kind: "exec", description: "動いているサービスを止める", command: "systemctl", args: ["--user", "stop", SERVICE_NAME] });
  }
  if (serviceFileExists) {
    steps.push({ id: "remove-service", kind: "remove", description: `常駐サービスの設定を消す: ${servicePath}`, path: servicePath });
    if (io.platform === "linux") {
      steps.push({ id: "daemon-reload", kind: "exec", description: "systemd に設定を読み直させる", command: "systemctl", args: ["--user", "daemon-reload"] });
    }
  }
  // 消す先は、このコマンドが求めた状態ディレクトリだけにする（名前の確認は取り違えの防止）
  if (purge && isStateDir(dir) && (await pathExists(dir))) {
    steps.push({ id: "purge-state", kind: "remove", description: `状態ディレクトリ（端末キーのファイル・状態・ログ）を消す: ${dir}`, path: dir, recursive: true });
  }
  return steps;
}

function isRegistered(state: RuntimeState | null): state is RuntimeState {
  return state !== null && !!state.machine_id && !!state.token;
}

async function currentStatus(io: Io, dir: string): Promise<InstallCurrent> {
  const probe = await serviceProbe(io);
  const servicePath = serviceFilePath(io);
  return {
    stateDirReady: await isPrivateDirectory(dir),
    relayDirPresent: await pathExists(join(dir, HOST_RELAY_DIR)),
    copySha256: await sha256OfFileOrNull(join(dir, RUNTIME_FILE)),
    serviceFile: await readTextOrNull(servicePath),
    serviceLoaded: probe.loaded,
    serviceRunning: probe.running,
    launcherFile: await readTextOrNull(launcherPath(dir)),
    outdatedPresent: await pathExists(join(dir, "outdated.json")),
    applyPending: await pathExists(join(dir, APPLY_PENDING_FILE)),
  };
}

async function serviceProbe(io: Io): Promise<{ loaded: boolean; running: boolean }> {
  if (io.platform === "darwin") {
    const printed = await io.exec("launchctl", ["print", `gui/${io.uid}/${LAUNCHD_LABEL}`]);
    return { loaded: printed.code === 0, running: printed.code === 0 && /state = running/.test(printed.output) };
  }
  // 有効かどうかと動いているかどうかは別に見る。disable しただけのサービスは、無効でも動き続ける
  const enabled = await io.exec("systemctl", ["--user", "is-enabled", SERVICE_NAME]);
  const active = await io.exec("systemctl", ["--user", "is-active", SERVICE_NAME]);
  return { loaded: enabled.code === 0, running: active.code === 0 };
}

function showSteps(io: Io, steps: readonly InstallStep[]): void {
  steps.forEach((step, i) => {
    io.out(`  ${i + 1}. ${step.description}`);
    if (step.kind === "exec") io.out(`       $ ${[step.command, ...step.args].join(" ")}`);
  });
}

/** ステップを順に行う。失敗したら止め、失敗した手順とコマンドの出力と、済ませた手順を出す */
async function runSteps(steps: readonly InstallStep[], io: Io, deps: InstallDeps = {}): Promise<{ ok: boolean }> {
  const done: string[] = [];
  for (const step of steps) {
    try {
      const failure = await runStep(step, io, deps);
      if (failure === null) {
        done.push(step.description);
        continue;
      }
      io.err(`手順に失敗しました: ${step.description}`);
      if (step.kind === "exec") io.err(`  $ ${[step.command, ...step.args].join(" ")}（終了コード ${failure.code}）`);
      if (failure.output.trim() !== "") io.err(failure.output.trimEnd());
    } catch (error) {
      io.err(`手順に失敗しました: ${step.description}`);
      io.err(errorMessage(error));
    }
    if (done.length > 0) io.err(`済ませた手順（残してあります）:\n${done.map((d) => `  - ${d}`).join("\n")}`);
    io.err("直してから、もう一度実行してください。完了した手順は飛ばして残りだけを行います（OS ごとの対処は docs/operations/nd-runtime-setup.md）");
    return { ok: false };
  }
  return { ok: true };
}

/** 1 つのステップを行う。コマンドが 0 以外で終わったときだけ、その結果を返す */
async function runStep(step: InstallStep, io: Io, deps: InstallDeps): Promise<ExecResult | null> {
  switch (step.kind) {
    case "mkdir":
      await mkdir(step.path, { recursive: true, mode: step.mode });
      // 作ってあったディレクトリの権限も揃える（umask に左右されない）
      await chmod(step.path, step.mode);
      return null;
    case "copy":
      await mkdir(dirname(step.to), { recursive: true, mode: 0o700 });
      await writeFileAtomic(step.to, await readFile(step.from), 0o600);
      return null;
    case "write":
      await mkdir(dirname(step.path), { recursive: true, mode: 0o755 });
      await writeFileAtomic(step.path, step.content, step.mode ?? 0o644);
      return null;
    case "remove":
      await rm(step.path, { force: true, recursive: step.recursive === true });
      return null;
    case "exec": {
      const result = await io.exec(step.command, step.args);
      return result.code === 0 ? null : result;
    }
    case "wait-unloaded":
      await waitUnloaded(io, deps.sleep ?? sleep);
      return null;
    case "unhook":
      // 確認を待つ間に変わっていてもよいよう、読み直してから外す。残った hook は何もしないので、外せなくても更新は続ける
      await removeHook(step.path, hookCalling(step.runtime), io).catch((error: unknown) => io.err(`hook をアンインストールできませんでした（続行します）: ${step.path}（${errorMessage(error)}）`));
      return null;
  }
}

/** LaunchAgent がアンロードされるまで待つ。上限を過ぎても外れなければ投げる */
async function waitUnloaded(io: Io, wait: (ms: number) => Promise<void>): Promise<void> {
  for (let waited = 0; (await serviceProbe(io)).loaded; waited += UNLOAD_POLL_MS) {
    if (waited >= UNLOAD_TIMEOUT_MS) throw new Error(`${UNLOAD_TIMEOUT_MS / 1000} 秒待っても、サービスがアンロードされませんでした`);
    await wait(UNLOAD_POLL_MS);
  }
}

async function confirmed(io: Io, question: string): Promise<boolean> {
  const answer = (await io.ask(question)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}

async function isPrivateDirectory(path: string): Promise<boolean> {
  const info = await orMissing(lstat(path), null);
  return info !== null && info.isDirectory() && (info.mode & 0o777) === 0o700;
}

async function pathExists(path: string): Promise<boolean> {
  return (await orMissing(lstat(path), null)) !== null;
}

export async function sha256OfFile(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function sha256OfFileOrNull(path: string): Promise<string | null> {
  return await orMissing(sha256OfFile(path), null);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

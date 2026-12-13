import { createHash } from "node:crypto";
import { access, chmod, constants, lstat, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import type { ExecResult, Io } from "./io.ts";
import { isErrno, readState, sleep, stateDir, writeFileAtomic, writeState, type RuntimeState } from "./state.ts";

// nd ランタイムを利用者の OS ユーザーの常駐サービスとして入れ、外す。管理者の権限（sudo）は使わない。
// 何を行うかは `installPlan` が副作用なしに並べ、`installCommand` が表示して確認を受けてから順に行う

const SERVICE_NAME = "nd-runtime.service";
const LAUNCHD_LABEL = "nd-factory.nd-runtime";
export const RUNTIME_FILE = "nd-runtime.mjs";
/** サービスへの反映（読み直し・起こし直し）が済んでいない印。反映のステップを行う前に置き、すべて済んだら消す */
const APPLY_PENDING_FILE = "apply-pending";
/** サービスの PATH の土台（OS がサービスに渡す既定の場所） */
const SERVICE_PATH_DIRS = {
  linux: ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"],
  darwin: ["/usr/bin", "/bin", "/usr/sbin", "/sbin"],
} as const;
/** Node.js・NDF の更新や端末の終了で消えるパス。版数の入ったものと、fnm が端末ごとに作るリンク */
const UNSTABLE_PATH = /\d+\.\d+\.\d+|\/fnm_multishells\//;
/** `bootout` の後、外れるのを待つ上限。launchd が終わらないサービスを強制終了するまで（既定 20 秒）より長くする */
const UNLOAD_TIMEOUT_MS = 30_000;
const UNLOAD_POLL_MS = 200;

export type InstallStep =
  | { id: string; kind: "mkdir"; description: string; path: string; mode: number }
  | { id: string; kind: "copy"; description: string; from: string; to: string }
  | { id: string; kind: "write"; description: string; path: string; content: string }
  | { id: string; kind: "remove"; description: string; path: string; recursive?: boolean }
  | { id: string; kind: "exec"; description: string; command: string; args: readonly string[] }
  | { id: string; kind: "wait-unloaded"; description: string };

/** 今の手元の状態。`installPlan` はこれを見て、済んでいるステップを飛ばす */
type InstallCurrent = {
  /** 状態ディレクトリがあり、権限が 0700 */
  stateDirReady: boolean;
  /** 共有ディレクトリがあり、権限が 0700 */
  relayDirReady: boolean;
  /** 状態ディレクトリの `nd-runtime.mjs` の SHA-256（無ければ null） */
  copySha256: string | null;
  /** 今ある常駐サービスの設定のファイルの中身（無ければ null） */
  serviceFile: string | null;
  /** 常駐サービスが OS に登録されている（systemd は enable 済み、launchd は読み込み済み） */
  serviceLoaded: boolean;
  /** 常駐サービスが動いている */
  serviceRunning: boolean;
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
  /** 打った時の PATH で `docker` が見つかったディレクトリ（無ければ null） */
  dockerDir: string | null;
  /** 打った時の PATH で `ndf` が見つかったディレクトリ（無いか、進み具合を送るリポジトリが無ければ null） */
  ndfDir: string | null;
  stateDir: string;
  /** 共有ディレクトリ（hook がセッションファイルを書く場所） */
  relayDir: string;
  /** 打った配布物 */
  bundlePath: string;
  bundleSha256: string;
  /** Linux で `XDG_STATE_HOME` を使って入れたときの値。サービスにも同じ値を渡す */
  xdgStateHome: string | null;
  /** この回に `extra_config_dirs` か `run_repos` へ足すものがある */
  configChanged: boolean;
  current: InstallCurrent;
};

/** OS ごとに作るものを、副作用なしに順に並べる。済んでいるステップは並べない */
export function installPlan(platform: NodeJS.Platform, paths: InstallPaths): readonly InstallStep[] {
  if (platform !== "linux" && platform !== "darwin") throw new Error(`対応していない OS です: ${platform}`);
  const { current } = paths;
  const runtimeCopy = join(paths.stateDir, RUNTIME_FILE);
  const steps: InstallStep[] = [];

  if (!current.stateDirReady) {
    steps.push({ id: "mkdir-state", kind: "mkdir", description: `状態ディレクトリを 0700 で作る: ${paths.stateDir}`, path: paths.stateDir, mode: 0o700 });
  }
  if (!current.relayDirReady) {
    steps.push({ id: "mkdir-relay", kind: "mkdir", description: `共有ディレクトリを 0700 で作る: ${paths.relayDir}`, path: paths.relayDir, mode: 0o700 });
  }
  const copyDiffers = current.copySha256 !== paths.bundleSha256;
  // 初めて入れる（写しが無い）回は「置き換え」ではない
  const copyReplaced = copyDiffers && current.copySha256 !== null;
  if (copyDiffers) {
    steps.push({
      id: "copy-runtime",
      kind: "copy",
      description: `${copyReplaced ? "nd-runtime.mjs の写しを新しい配布物に置き換える" : "nd-runtime.mjs を写す"}: ${runtimeCopy}`,
      from: paths.bundlePath,
      to: runtimeCopy,
    });
    if (current.outdatedPresent) {
      steps.push({
        id: "remove-outdated",
        kind: "remove",
        description: "更新の印（outdated.json）を消す",
        path: join(paths.stateDir, "outdated.json"),
      });
    }
  }

  const service = platform === "linux" ? linuxService(paths, runtimeCopy) : darwinService(paths, runtimeCopy);
  const serviceChanged = current.serviceFile !== service.content;
  if (serviceChanged) {
    steps.push({ id: "write-service", kind: "write", description: `常駐サービスの設定を書く: ${service.path}`, path: service.path, content: service.content });
  }
  const restartNeeded = copyReplaced || paths.configChanged || current.applyPending;
  const exec = (id: string, description: string, command: string, args: readonly string[]): void => {
    steps.push({ id, kind: "exec", description, command, args });
  };

  if (platform === "linux") {
    if (serviceChanged || current.applyPending) exec("daemon-reload", "systemd に設定を読み直させる", "systemctl", ["--user", "daemon-reload"]);
    if (!current.serviceLoaded) {
      exec("enable-service", "サービスを有効にして起こす", "systemctl", ["--user", "enable", "--now", SERVICE_NAME]);
      // 自動起動だけを無効にして動かし続けているサービスは、enable --now では起こし直されない
      if (current.serviceRunning && (restartNeeded || serviceChanged)) {
        exec("restart-service", "サービスを起こし直す", "systemctl", ["--user", "restart", SERVICE_NAME]);
      }
    } else if (restartNeeded || serviceChanged) {
      exec("restart-service", "サービスを起こし直す", "systemctl", ["--user", "restart", SERVICE_NAME]);
    } else if (!current.serviceRunning) {
      exec("start-service", "止まっているサービスを起こす", "systemctl", ["--user", "start", SERVICE_NAME]);
    }
  } else {
    const domain = `gui/${paths.uid}`;
    const target = `${domain}/${LAUNCHD_LABEL}`;
    if (!current.serviceLoaded) {
      exec("bootstrap-service", "LaunchAgent を読み込んで起こす", "launchctl", ["bootstrap", domain, service.path]);
    } else if (serviceChanged || current.applyPending) {
      // 前の回で plist を書いた後に止まっていれば、ファイルは揃っていても読み込まれた設定が古い。読み込み直す
      exec("bootout-service", "読み込み済みの LaunchAgent を外す", "launchctl", ["bootout", target]);
      // bootout はサービスが終わり切る前に戻ることがあり、その間の bootstrap は失敗する（Input/output error）
      steps.push({ id: "wait-unloaded", kind: "wait-unloaded", description: "LaunchAgent が外れるまで待つ" });
      exec("bootstrap-service", "LaunchAgent を読み込んで起こす", "launchctl", ["bootstrap", domain, service.path]);
    } else if (restartNeeded) {
      exec("kickstart-service", "サービスを起こし直す", "launchctl", ["kickstart", "-k", target]);
    } else if (!current.serviceRunning) {
      exec("start-service", "止まっているサービスを起こす", "launchctl", ["kickstart", target]);
    }
  }
  return steps;
}

function linuxService(paths: InstallPaths, runtimeCopy: string): { path: string; content: string } {
  const lines = [
    "[Unit]",
    "Description=nd-factory nd ランタイム（手元の会話ログをサービスへ送る）",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${systemdQuote(paths.nodePath)} ${systemdQuote(runtimeCopy)} run`,
    "Restart=on-failure",
    "RestartSec=10",
    // 終了コード 3（登録し直しが要る）と 4（更新が要る）は、起こし直しても同じ失敗になる
    "RestartPreventExitStatus=3 4",
  ];
  if (paths.xdgStateHome !== null) lines.push(`Environment=${systemdQuote(`XDG_STATE_HOME=${paths.xdgStateHome}`)}`);
  const path = servicePathValue("linux", [paths.dockerDir, paths.ndfDir]);
  if (path !== null) lines.push(`Environment=${systemdQuote(`PATH=${path}`)}`);
  lines.push("", "[Install]", "WantedBy=default.target", "");
  return { path: join(paths.home, ".config", "systemd", "user", SERVICE_NAME), content: lines.join("\n") };
}

/** サービスに持たせる PATH。足す場所が無ければ null（OS の既定のままにする） */
function servicePathValue(platform: keyof typeof SERVICE_PATH_DIRS, extra: readonly (string | null)[]): string | null {
  const found = extra.filter((dir) => dir !== null);
  return found.length === 0 ? null : [...new Set([...SERVICE_PATH_DIRS[platform], ...found])].join(delimiter);
}

/** systemd の設定の値に置けるよう二重引用符で囲み、`\`・`"`・`%`（指定子）・`$`（変数展開）を逃がす */
function systemdQuote(value: string): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$");
  return `"${escaped}"`;
}

function darwinService(paths: InstallPaths, runtimeCopy: string): { path: string; content: string } {
  const args = [paths.nodePath, runtimeCopy, "run"].map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");
  const path = servicePathValue("darwin", [paths.dockerDir, paths.ndfDir]);
  const environment =
    path === null
      ? ""
      : `  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(path)}</string>
  </dict>
`;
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
${environment}  <key>RunAtLoad</key>
  <true/>
  <!-- 0 以外で終わったときだけ起こし直す。終了コード 3・4 は nd ランタイムが印を残して 0 で終わり直す -->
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

export type InstallDeps = { sleep?: (ms: number) => Promise<void> };

export async function installCommand(opts: { yes: boolean; configDirs: readonly string[]; runRepos?: readonly string[] }, io: Io, deps: InstallDeps = {}): Promise<number> {
  let dir: string;
  try {
    dir = stateDir(io.platform, io.env, io.home);
  } catch (error) {
    io.err(errorMessage(error));
    return 1;
  }
  const state = await readState(dir);
  if (!isRegistered(state)) {
    io.err("登録がまだ終わっていません。先に register を打ってください（手順は docs/operations/nd-runtime-setup.md）");
    return 1;
  }

  const configDirs = await newDirectories(opts.configDirs, state.extra_config_dirs, "設定のディレクトリ", io);
  const runRepos = await newDirectories(opts.runRepos ?? [], state.run_repos ?? [], "リポジトリ", io);
  if (configDirs === null || runRepos === null) return 2;
  const configChanged = configDirs.length > 0 || runRepos.length > 0;

  const relayDir = join(dir, "relay");
  const paths: InstallPaths = {
    home: io.home,
    uid: io.uid,
    nodePath: await stableNodePath(io),
    dockerDir: (await findCommandDirs(io, "docker"))[0] ?? null,
    ndfDir: runRepos.length + (state.run_repos ?? []).length === 0 ? null : await findNdfDir(io),
    stateDir: dir,
    relayDir,
    bundlePath: io.scriptPath,
    bundleSha256: await sha256OfFile(io.scriptPath),
    xdgStateHome: io.platform === "linux" && io.env.XDG_STATE_HOME?.startsWith("/") ? io.env.XDG_STATE_HOME : null,
    configChanged,
    current: await currentStatus(io, dir, relayDir),
  };
  const steps = installPlan(io.platform, paths);

  if (steps.length === 0 && !configChanged) {
    io.out("nd ランタイムはすでに入っています。やることはありません");
    printHookLine(io, dir);
    return 0;
  }

  io.out("次を行います（管理者の権限は使いません）:");
  showSteps(io, steps);
  if (configDirs.length > 0) io.out(`  - 読む設定のディレクトリを足す: ${configDirs.join(", ")}`);
  if (runRepos.length > 0) io.out(`  - ndf run の進み具合を送るリポジトリを足す: ${runRepos.join(", ")}`);
  if (!opts.yes && !(await confirmed(io, "続けますか? [y/N] "))) {
    io.out("取りやめました。何も変えていません");
    return 1;
  }

  // 反映のステップを行う回は、先に印を置く。途中で失敗したら印が残り、次の回で読み直しと起こし直しをやり直す
  const pendingPath = join(dir, APPLY_PENDING_FILE);
  const applies = steps.some((step) => step.kind === "exec");
  if (applies) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(pendingPath, "", 0o600);
  }
  // 足したディレクトリは、サービスの手順が途中で失敗しても残す（反映は上の印でやり直す）
  if (configChanged) await writeState(dir, { ...state, extra_config_dirs: [...state.extra_config_dirs, ...configDirs], run_repos: [...(state.run_repos ?? []), ...runRepos] });
  const result = await runSteps(steps, io, deps);
  if (!result.ok) return 1;
  if (applies) await rm(pendingPath, { force: true });

  io.out("nd ランタイムを入れました");
  printHookLine(io, dir);
  if (io.platform === "linux") {
    io.out("ログアウトした後も動かすには、`loginctl enable-linger $USER` が要ります（docs/operations/nd-runtime-setup.md）");
  }
  return 0;
}

/** 打った時の PATH にあるディレクトリ。相対パスは、サービスや hook からは別の場所になるので除く */
const pathDirs = (io: Io): string[] => (io.env.PATH ?? "").split(delimiter).filter((dir) => isAbsolute(dir));

/**
 * 常駐サービスと hook に書く Node.js のパス。今の Node.js と同じ実体を指し、更新しても残るパスを PATH から探す。
 * 無ければ今のパスを返し、更新の後に打ち直しが要ることを表示する
 */
export async function stableNodePath(io: Io): Promise<string> {
  const current = await realpath(io.execPath).catch(() => io.execPath);
  for (const dir of pathDirs(io)) {
    const candidate = join(dir, "node");
    if (!UNSTABLE_PATH.test(candidate) && (await realpath(candidate).catch(() => null)) === current) return candidate;
  }
  io.out(`Node.js のパスは ${io.execPath} を使います。Node.js を更新してこのパスが無くなったら、install と hook-install を打ち直してください`);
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

/** `ndf` の場所。パスにもリンクの先にも版数の入らないものを先に選ぶ。無ければ、更新の後に打ち直しが要ることを表示する */
async function findNdfDir(io: Io): Promise<string | null> {
  const dirs = await findCommandDirs(io, "ndf");
  for (const dir of dirs) {
    const path = join(dir, "ndf");
    if (!UNSTABLE_PATH.test(path) && !UNSTABLE_PATH.test(await realpath(path))) return dir;
  }
  const [first] = dirs;
  if (first === undefined) {
    io.out("ndf が PATH に見つからないので、ndf run の進み具合を送れません。NDF 12.2.2 以降を入れてから、install を打ち直してください");
    return null;
  }
  io.out(`ndf の場所は ${join(first, "ndf")} を使います。版で変わる場所なので、NDF を更新したら install を打ち直してください`);
  return first;
}

/** 渡されたディレクトリの実パスのうち、まだ `known` に無いもの。見つからないものがあれば知らせて null */
async function newDirectories(given: readonly string[], known: readonly string[], label: string, io: Io): Promise<string[] | null> {
  const found = new Set<string>();
  for (const path of given) {
    const real = await resolveDirectory(path);
    if (real === null) {
      io.err(`${label}が見つかりません: ${path}`);
      return null;
    }
    if (!known.includes(real)) found.add(real);
  }
  return [...found];
}

export async function uninstallCommand(opts: { yes: boolean; purge: boolean }, io: Io): Promise<number> {
  let dir: string;
  try {
    dir = stateDir(io.platform, io.env, io.home);
  } catch (error) {
    io.err(errorMessage(error));
    return 1;
  }
  const steps = await uninstallPlan(io, dir, opts.purge);
  if (steps.length === 0) {
    io.out("nd ランタイムのサービスは入っていません。やることはありません");
    return 0;
  }
  io.out("次を行います:");
  showSteps(io, steps);
  if (!opts.yes && !(await confirmed(io, "続けますか? [y/N] "))) {
    io.out("取りやめました。何も変えていません");
    return 1;
  }
  const result = await runSteps(steps, io);
  if (!result.ok) return 1;
  io.out(opts.purge ? "nd ランタイムを外し、状態ディレクトリも消しました" : `nd ランタイムのサービスを外しました（状態ディレクトリ ${dir} は残しています。消すなら --purge）`);
  return 0;
}

async function uninstallPlan(io: Io, dir: string, purge: boolean): Promise<InstallStep[]> {
  const steps: InstallStep[] = [];
  const probe = await serviceProbe(io);
  const servicePath = serviceFilePath(io);
  const serviceFileExists = (await readTextOrNull(servicePath)) !== null;

  if (io.platform === "darwin") {
    if (probe.loaded) {
      steps.push({ id: "bootout-service", kind: "exec", description: "LaunchAgent を外す", command: "launchctl", args: ["bootout", `gui/${io.uid}/${LAUNCHD_LABEL}`] });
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
  if (purge && basename(dir) === "nd-runtime" && (await pathExists(dir))) {
    steps.push({ id: "purge-state", kind: "remove", description: `状態ディレクトリ（端末キーのファイル・状態・ログ）を消す: ${dir}`, path: dir, recursive: true });
  }
  return steps;
}

function serviceFilePath(io: Io): string {
  return io.platform === "darwin"
    ? join(io.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`)
    : join(io.home, ".config", "systemd", "user", SERVICE_NAME);
}

export function isRegistered(state: RuntimeState | null): state is RuntimeState {
  return state !== null && !!state.machine_id && !!state.token;
}

async function currentStatus(io: Io, dir: string, relayDir: string): Promise<InstallCurrent> {
  const probe = await serviceProbe(io);
  const servicePath = serviceFilePath(io);
  return {
    stateDirReady: await isPrivateDirectory(dir),
    relayDirReady: await isPrivateDirectory(relayDir),
    copySha256: await sha256OfFileOrNull(join(dir, RUNTIME_FILE)),
    serviceFile: await readTextOrNull(servicePath),
    serviceLoaded: probe.loaded,
    serviceRunning: probe.running,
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
    io.err("直してから、もう一度打ってください。済んだ手順は飛ばして残りだけを行います（OS ごとの対処は docs/operations/nd-runtime-setup.md）");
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
      await writeFileAtomic(step.path, step.content, 0o644);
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
  }
}

/** LaunchAgent が外れるまで待つ。上限を過ぎても外れなければ投げる */
async function waitUnloaded(io: Io, wait: (ms: number) => Promise<void>): Promise<void> {
  for (let waited = 0; (await serviceProbe(io)).loaded; waited += UNLOAD_POLL_MS) {
    if (waited >= UNLOAD_TIMEOUT_MS) throw new Error(`${UNLOAD_TIMEOUT_MS / 1000} 秒待っても、サービスが外れませんでした`);
    await wait(UNLOAD_POLL_MS);
  }
}

function printHookLine(io: Io, dir: string): void {
  io.out("Claude Code の会話を画面へ送るには、続けて次を打って hook を入れてください:");
  io.out(`node ${shellQuote(join(dir, RUNTIME_FILE))} hook-install`);
}

export function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

async function confirmed(io: Io, question: string): Promise<boolean> {
  const answer = (await io.ask(question)).trim().toLowerCase();
  return answer === "y" || answer === "yes";
}

async function resolveDirectory(path: string): Promise<string | null> {
  try {
    const real = await realpath(path);
    return (await stat(real)).isDirectory() ? real : null;
  } catch (error) {
    if (isErrno(error, "ENOENT") || isErrno(error, "ENOTDIR")) return null;
    throw error;
  }
}

async function isPrivateDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && (info.mode & 0o777) === 0o700;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
}

export async function readTextOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

export async function sha256OfFile(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function sha256OfFileOrNull(path: string): Promise<string | null> {
  try {
    return await sha256OfFile(path);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

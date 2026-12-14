import { createHash } from "node:crypto";
import { access, chmod, constants, lstat, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { laneReport, LANE_REPOS_MAX } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import type { ExecResult, Io } from "./io.ts";
import { createCommandRunner, type CommandRunner } from "./command.ts";
import { readNdfRuns } from "./ndf-runs.ts";
import { isErrno, readState, sleep, stateDir, updateState, writeFileAtomic, type LaneRepo, type RuntimeState } from "./state.ts";

// nd ランタイムを利用者の OS ユーザーの常駐サービスとして入れ、外す。管理者の権限（sudo）は使わない。
// 何を行うかは `installPlan` が副作用なしに並べ、`installCommand` が表示して確認を受けてから順に行う

const SERVICE_NAME = "nd-runtime.service";
const LAUNCHD_LABEL = "nd-factory.nd-runtime";
export const RUNTIME_FILE = "nd-runtime.mjs";
/** サービスへの反映（読み直し・起こし直し）が済んでいない印。反映のステップを行う前に置き、すべて済んだら消す */
const APPLY_PENDING_FILE = "apply-pending";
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
/** サービスの PATH に足す道具（`node` はサービスに書く Node.js の場所を使う）。`docker` と `claude`・`gh` などは、無ければ名前を表示して進む */
const SERVICE_TOOLS = ["docker", "tmux", "ndf", "claude", "git", "gh", "uv"] as const;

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
  /** サービスの PATH に足す、打った時の PATH で道具が見つかったディレクトリ */
  toolDirs: readonly string[];
  /** 打った時の PATH のディレクトリと、その実パス。サービスの PATH の並びだけに使う */
  terminalDirs: readonly { dir: string; real: string }[];
  /** サービスに渡す `CLAUDE_CONFIG_DIR`。共有の設定のディレクトリを指す（渡さないなら null） */
  claudeConfigDir: string | null;
  stateDir: string;
  /** 共有ディレクトリ（hook がセッションファイルを書く場所） */
  relayDir: string;
  /** 打った配布物 */
  bundlePath: string;
  bundleSha256: string;
  /** Linux で `XDG_STATE_HOME` を使って入れたときの値。サービスにも同じ値を渡す */
  xdgStateHome: string | null;
  /** この回に `state.json` の設定（`extra_config_dirs`・`run_repos`・`lane_repos`・`tools`・`session_titles`）を変える */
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
    // 既定（control-group）では、サービスを止めたときに、切り離して流している ndf run の tmux のサーバーも止まる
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
type InstallOptions = {
  yes: boolean;
  configDirs: readonly string[];
  runRepos?: readonly string[];
  /** 画面から流すことを許すリポジトリと、そのリポジトリで同時に進める課題の数（null は今の値のまま） */
  laneRepos?: readonly string[];
  concurrency?: number | null;
  tools?: readonly string[];
  /** 今の状況のタイトルを作るか。省くと今の値のまま */
  sessionTitles?: boolean | null;
};

export async function installCommand(opts: InstallOptions, io: Io, deps: InstallDeps = {}): Promise<number> {
  let dir: string;
  try {
    dir = stateDir(io.platform, io.env, io.home);
  } catch (error) {
    io.err(errorMessage(error));
    return 1;
  }
  // 無いまま更新を進めると、サービスの起こし直しで課題が止まるマシンになる。前に入れたサービスには触れずに止まる
  if ((await findCommandDirs(io, "tmux")).length === 0) {
    io.err(`tmux が PATH に見つかりません。${io.platform === "darwin" ? "brew install tmux" : "sudo apt install tmux"} などで入れてから、install をもう一度打ってください。何も変えていません`);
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
  const laneRepos = await changedLaneRepos(opts.laneRepos ?? [], opts.concurrency ?? null, state.lane_repos ?? [], io);
  if (laneRepos === null) return 2;
  const badTool = (opts.tools ?? []).find((name) => !/^[\w.+-]+$/.test(name));
  if (badTool !== undefined) {
    io.err(`--tool には、パスでなくコマンドの名前を渡してください: ${badTool}`);
    return 2;
  }
  const tools = [...new Set(opts.tools ?? [])].filter((name) => !(state.tools ?? []).includes(name));
  const sessionTitles = opts.sessionTitles ?? null;
  const titlesChanged = sessionTitles !== null && sessionTitles !== (state.session_titles ?? true);
  const configChanged = titlesChanged || [configDirs, runRepos, laneRepos, tools].some((added) => added.length > 0);

  const relayDir = join(dir, "relay");
  const nodePath = await stableNodePath(io);
  // NDF の中継の端末では CLAUDE_CONFIG_DIR がアカウントのディレクトリを指す。写すと、NDF がどのアカウントも選べない
  const sharedConfigDir = io.env.NDF_SHARED_CONFIG_DIR ?? io.env.CLAUDE_CONFIG_DIR;
  const paths: InstallPaths = {
    home: io.home,
    uid: io.uid,
    nodePath,
    toolDirs: [...(await findToolDirs(io, [...SERVICE_TOOLS, ...(state.tools ?? []), ...tools])), dirname(nodePath)],
    terminalDirs: await Promise.all(pathDirs(io).map(async (dir) => ({ dir, real: await realpath(dir).catch(() => dir) }))),
    claudeConfigDir: sharedConfigDir !== undefined && isAbsolute(sharedConfigDir) ? sharedConfigDir : null,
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
  for (const { path, repo, concurrency } of laneRepos) {
    io.out(`  - 画面から開発を流すことを許す: ${repo}（${path}、同時の数 ${concurrency ?? "NDF の設定のまま"}）。課題は自分の OS ユーザーの権限で動きます。知らない人が課題を書けるリポジトリは許さないでください`);
  }
  if (tools.length > 0) io.out(`  - サービスの PATH に入れる道具を足す: ${tools.join(", ")}`);
  if (titlesChanged) io.out(`  - 会話の今の状況のタイトルを作るのを${sessionTitles ? "始める" : "やめる"}`);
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
  // 足したものは、サービスの手順が途中で失敗しても残す（反映は上の印でやり直す）。
  // 確認を待つ間にも動いているサービスが token を差し替えるので、読み直した値に足す。古い token を書き戻すと、盗用とみなされて止まる
  if (configChanged) {
    await updateState(dir, (latest) => ({
      ...latest,
      extra_config_dirs: [...latest.extra_config_dirs, ...configDirs],
      run_repos: [...(latest.run_repos ?? []), ...runRepos],
      lane_repos: mergeLaneRepos(latest.lane_repos ?? [], laneRepos),
      tools: [...(latest.tools ?? []), ...tools],
      ...(titlesChanged ? { session_titles: sessionTitles } : {}),
    }));
  }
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
export async function findCommandDirs(io: Io, command: string): Promise<string[]> {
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
  if (missing.length > 0) io.out(`PATH に見つからない道具: ${missing.join(", ")}。使うものがあれば、入れてから install を打ち直してください`);
  return found;
}

/**
 * 道具の場所。版数の入らない、端末を閉じても残るものを先に選ぶ。無ければ見つかった場所を書き、更新の後に打ち直しが要ることを表示する。
 * `ndf` だけは、リンクの先にも版数の入らないものを先に選ぶ（プラグインの中へのリンクは、更新で古い版を指すか消える。Homebrew のリンクは更新で付け替わる）
 */
async function findToolDir(io: Io, name: string): Promise<string | null> {
  const dirs = await findCommandDirs(io, name);
  for (const dir of dirs) {
    const path = join(dir, name);
    if (!UNSTABLE_PATH.test(path) && (name !== "ndf" || !UNSTABLE_PATH.test(await realpath(path)))) return dir;
  }
  const [first] = dirs;
  if (first === undefined) return null;
  // 端末ごとのリンク（fnm）は、端末を閉じると消えるので、指す先を書く
  const real = await realpath(first);
  io.out(`${name} の場所は ${join(real, name)} を使います。版で変わる場所なので、${name} か Node.js を更新したら install を打ち直してください`);
  return real;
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

/**
 * 許すリポジトリのうち、今の `known` から変わるもの。クローンの根でないか、`origin` が GitHub のリポジトリでなければ、理由を知らせて null。
 * 同じリポジトリをもう一度渡すと、場所と同時の数を新しい値にする
 */
async function changedLaneRepos(given: readonly string[], concurrency: number | null, known: readonly LaneRepo[], io: Io): Promise<LaneRepo[] | null> {
  const changed: LaneRepo[] = [];
  for (const input of given) {
    const path = await resolveDirectory(input);
    if (path === null) {
      io.err(`リポジトリが見つかりません: ${input}`);
      return null;
    }
    const git = async (...args: string[]): Promise<string | null> => {
      const result = await io.exec("git", ["-C", path, ...args]);
      return result.code === 0 ? result.output.trim() : null;
    };
    // worktree とサブモジュールの根では、記録の場所がこの直下の .git にならない
    if ((await git("rev-parse", "--absolute-git-dir")) !== join(path, ".git")) {
      io.err(`許せません（クローンの根ではありません。worktree や下のディレクトリでなく、元のクローンの根を渡してください）: ${path}`);
      return null;
    }
    const repo = githubRepoOf((await git("remote", "get-url", "origin")) ?? "");
    if (repo === null) {
      // origin の URL には token が入りうるので出さない
      io.err(`許せません（origin が GitHub のリポジトリではありません）: ${path}`);
      return null;
    }
    const before = known.find((entry) => sameRepo(entry.repo, repo));
    const next = { path, repo, concurrency: concurrency ?? before?.concurrency ?? null };
    if (before === undefined || before.path !== next.path || before.repo !== next.repo || before.concurrency !== next.concurrency) changed.push(next);
  }
  const merged = mergeLaneRepos(known, changed);
  if (merged.length > LANE_REPOS_MAX) {
    io.err(`許せるリポジトリは ${LANE_REPOS_MAX} 個までです`);
    return null;
  }
  return mergeLaneRepos([], changed);
}

/** GitHub の名前は大文字と小文字を区別しない */
const sameRepo = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** `changed` を重ねる。同じリポジトリは後のものに替える */
function mergeLaneRepos(known: readonly LaneRepo[], changed: readonly LaneRepo[]): LaneRepo[] {
  return changed.reduce<LaneRepo[]>((all, next) => [...all.filter((entry) => !sameRepo(entry.repo, next.repo)), next], [...known]);
}

/** `origin` の URL から GitHub の `<持ち主>/<リポジトリ>`。GitHub でなければ null */
function githubRepoOf(url: string): string | null {
  const name = /^(?:https:\/\/(?:[^/@]*@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url)?.[1];
  return laneReport.shape.repos.element.shape.repo.safeParse(name).data ?? null;
}

type UninstallDeps = {
  /** `ndf` の実行器（既定は `ndf` のコマンドを打つ。テストは偽の実行器で差し替える） */
  ndf?: CommandRunner;
};

/** 流している課題の番号を出す。サービスを外しても課題は続き、画面からは見えなくなるため */
async function showRunning(io: Io, dir: string, ndf: CommandRunner): Promise<void> {
  const state = await readState(dir);
  const paths = [...new Set([...(state?.lane_repos ?? []).map((entry) => entry.path), ...(state?.run_repos ?? [])])];
  // 読める件数に上限があるので、リポジトリごとに読む
  for (const path of paths) {
    const { runs, repos } = await readNdfRuns(ndf, [path], createClock().epochMs());
    const running = runs.filter((run) => run.state === "running").map((run) => `#${run.issue}`);
    if (running.length > 0) io.out(`流している課題があります: ${path} の ${running.join(", ")}。外しても止まりませんが、画面からは見えなくなります`);
    if (repos.some((repo) => repo.rejected.length > 0)) io.out(`流している課題があるかを確かめられませんでした: ${path}`);
  }
}

export async function uninstallCommand(opts: { yes: boolean; purge: boolean }, io: Io, deps: UninstallDeps = {}): Promise<number> {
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
  await showRunning(io, dir, deps.ndf ?? createCommandRunner("ndf", "SIGTERM"));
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

import { createInterface } from "node:readline/promises";
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import type { Writable } from "node:stream";
import { parseArgs } from "node:util";
import { LANE_CONCURRENCY_MAX } from "@nd-factory/contracts/rows/local";
import { collectCommand, RELAY_ROOT } from "./collect.ts";
import { containerPlace, hookCommand, hookInstallCommand, hookUninstallCommand } from "./hook.ts";
import { installCommand, uninstallCommand } from "./install.ts";
import { initCommand } from "./keys.ts";
import { registerCommand } from "./register.ts";
import { runCommand } from "./run.ts";
import { setupCommand } from "./setup.ts";
import { stateDir } from "./state.ts";
import { pauseCommand, resumeCommand, statusCommand } from "./status.ts";
import type { ExecResult, Io } from "./io.ts";

// 終了コード: 0 正常・1 手元で直せる失敗・2 入力の形の誤り・3 登録し直しが要る・4 更新が要る
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

// esbuild の define が package.json の版を入れる（scripts/bundle.ts）。束ねない実行（テスト）では仮の値
declare const __ND_RUNTIME_VERSION__: string | undefined;
export const ND_RUNTIME_VERSION = typeof __ND_RUNTIME_VERSION__ === "string" ? __ND_RUNTIME_VERSION__ : "0.0.0-dev";

const USAGE = `使い方: node nd-runtime.mjs <コマンド>
  setup --api <URL> --code <登録コード> [--distribution-key <フィンガープリント>] [--name <名前>]
                                             画面に出たコマンド 1 つで、端末キー・登録・常駐サービス・hook までを終える
  init [--new-key [--force]]                 端末キーを OS の鍵の保管庫に作る
  register --api <URL> [--distribution-key <フィンガープリント>] [--yes]
                                             登録の token を標準入力で受け、最初のハートビートを送る
  run                                        常駐して、手元の会話を画面へ送る（常駐サービスが打つ）
  status [--json]                            登録・常駐・一時停止・セッション・収集コンテナの状態を出す
  pause                                      マシンの全体で会話を送るのを止める（ハートビートだけを送る）
  resume                                     送るのを再開する（止めていた間の会話は送らない）
  install [--yes] [--config-dir <パス>]... [--run-repo <パス>]... [--lane-repo <パス>]... [--concurrency <数>] [--tool <名前>]... [--session-titles <on|off>]
                                             常駐サービスとして入れる（--config-dir は読む設定のディレクトリを、
                                             --run-repo は ndf run の進み具合を送るリポジトリを、
                                             --lane-repo は画面から開発を流すことを許すリポジトリを、
                                             --tool はテストや commit の hook だけが使う道具を足す。
                                             --concurrency はその --lane-repo で同時に進める課題の数、
                                             --session-titles は会話の今の状況のタイトルを作るか。既定は on）
  uninstall [--yes] [--purge]                常駐サービスを外す（--purge は状態ディレクトリも消す）
  hook-install                               Claude Code の hook を入れる（これから始める会話を画面とつなぐ）
  hook-uninstall                             Claude Code の hook を外す
  hook [wait]                                会話の様子を nd ランタイムへ知らせ、画面の答えと文を受ける（Claude Code の hook が打つ）
  collect                                    収集コンテナの中で、開発コンテナの会話を集める（nd ランタイムが docker exec で打つ）
  --version                                  版を出す`;

export type MainDeps = {
  /** 本物の `Io` の代わりに使う（テスト） */
  io?: Io;
  /** 動いているユーザーの ID の代わりに使う（テスト） */
  uid?: number;
  /** `collect` と hook が使う名前つきボリュームの場所（既定 `/nd-relay`。テスト） */
  relayRoot?: string;
  /** `collect` の標準出力（既定 `process.stdout`。テスト） */
  stdout?: Writable;
};

/** コマンドを振り分け、終了コードを返す。`collect` と hook のほかは、root で動いていれば止める */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, deps: MainDeps = {}): Promise<number> {
  const io = deps.io ?? createIo(env);
  const [command, ...rest] = argv;

  if (command === "--version") {
    io.out(ND_RUNTIME_VERSION);
    return 0;
  }
  // 会話を止めないよう、引数の形も root かどうかも見ない
  if (command === "hook") {
    const startedMs = Math.floor(performance.timeOrigin);
    return await withStopSignal((signal) => hookCommand(io, deps.relayRoot, signal, { wait: rest[0] === "wait", startedMs }));
  }
  const uid = deps.uid ?? process.getuid?.();
  const isHookSetup = command === "hook-install" || command === "hook-uninstall";
  // 開発コンテナの中では、root で Claude Code を動かすことがある
  const rootAllowed = command === "collect" || (isHookSetup && (await containerPlace(io.home, deps.relayRoot ?? RELAY_ROOT)) !== null);
  if (!rootAllowed && uid === 0) {
    io.err("root（sudo）では動かしません。自分の OS ユーザーで、sudo を付けずに打ってください");
    return EXIT_USAGE;
  }

  try {
    switch (command) {
      case "collect": {
        // 収集コンテナの中で docker exec から root で呼ばれる。状態ディレクトリ・端末キー・token に触れない
        const args = parseOrNull(rest, {}, io);
        if (args === null) return EXIT_USAGE;
        const root = deps.relayRoot ?? RELAY_ROOT;
        const info = await stat(root).catch(() => null);
        if (info === null || !info.isDirectory()) {
          io.err(`名前つきボリューム nd-relay が ${root} にマウントされていません`);
          return EXIT_USAGE;
        }
        return await collectCommand(root, io.stdin, deps.stdout ?? process.stdout);
      }
      case "install": {
        const many = { type: "string", multiple: true } as const;
        const args = parseOrNull(rest, { yes: { type: "boolean" }, "config-dir": many, "run-repo": many, "lane-repo": many, concurrency: { type: "string" }, tool: many, "session-titles": { type: "string" } }, io);
        if (args === null) return EXIT_USAGE;
        const laneRepos = args["lane-repo"] ?? [];
        const concurrency = args.concurrency === undefined ? null : Number(args.concurrency);
        if (concurrency !== null && (laneRepos.length === 0 || !Number.isInteger(concurrency) || concurrency < 1 || concurrency > LANE_CONCURRENCY_MAX)) {
          io.err(`--concurrency は 1 から ${LANE_CONCURRENCY_MAX} までの整数で、--lane-repo と一緒に使います`);
          return EXIT_USAGE;
        }
        const titles = args["session-titles"];
        if (titles !== undefined && titles !== "on" && titles !== "off") {
          io.err("--session-titles は on か off です");
          return EXIT_USAGE;
        }
        return await installCommand(
          { yes: args.yes === true, configDirs: args["config-dir"] ?? [], runRepos: args["run-repo"] ?? [], laneRepos, concurrency, tools: args.tool ?? [], sessionTitles: titles === undefined ? null : titles === "on" },
          io,
        );
      }
      case "uninstall": {
        const args = parseOrNull(rest, { yes: { type: "boolean" }, purge: { type: "boolean" } }, io);
        if (args === null) return EXIT_USAGE;
        return await uninstallCommand({ yes: args.yes === true, purge: args.purge === true }, io);
      }
      case "init": {
        const args = parseOrNull(rest, { "new-key": { type: "boolean" }, force: { type: "boolean" } }, io);
        if (args === null) return EXIT_USAGE;
        if (args.force === true && args["new-key"] !== true) {
          io.err("--force は --new-key と一緒に使います");
          return EXIT_USAGE;
        }
        return await initCommand(stateDir(io.platform, io.env, io.home), { newKey: args["new-key"] === true, force: args.force === true }, io);
      }
      case "register": {
        const args = parseOrNull(rest, { api: { type: "string" }, "distribution-key": { type: "string" }, yes: { type: "boolean" } }, io);
        if (args === null) return EXIT_USAGE;
        if (args.api === undefined) {
          io.err("--api で接続先を指定してください");
          return EXIT_USAGE;
        }
        const distributionKey = args["distribution-key"];
        return await registerCommand(stateDir(io.platform, io.env, io.home), { api: args.api, yes: args.yes === true, ...(distributionKey === undefined ? {} : { distributionKey }) }, io, {
          version: ND_RUNTIME_VERSION,
        });
      }
      case "setup": {
        const args = parseOrNull(rest, { api: { type: "string" }, code: { type: "string" }, "distribution-key": { type: "string" }, name: { type: "string" } }, io);
        if (args === null) return EXIT_USAGE;
        if (args.api === undefined || args.code === undefined) {
          io.err("--api と --code を指定してください。画面のコマンドをそのまま写してください");
          return EXIT_USAGE;
        }
        const distributionKey = args["distribution-key"];
        return await setupCommand(
          stateDir(io.platform, io.env, io.home),
          { api: args.api, code: args.code, name: args.name ?? hostname(), ...(distributionKey === undefined ? {} : { distributionKey }) },
          io,
          { version: ND_RUNTIME_VERSION },
        );
      }
      case "run": {
        const args = parseOrNull(rest, {}, io);
        if (args === null) return EXIT_USAGE;
        return await withStopSignal((signal) => runCommand(stateDir(io.platform, io.env, io.home), io, { version: ND_RUNTIME_VERSION, signal }));
      }
      case "status": {
        const args = parseOrNull(rest, { json: { type: "boolean" } }, io);
        if (args === null) return EXIT_USAGE;
        return await statusCommand(stateDir(io.platform, io.env, io.home), { json: args.json === true }, io);
      }
      case "pause":
      case "resume": {
        const args = parseOrNull(rest, {}, io);
        if (args === null) return EXIT_USAGE;
        const dir = stateDir(io.platform, io.env, io.home);
        return command === "pause" ? await pauseCommand(dir, io) : await resumeCommand(dir, io);
      }
      case "hook-install":
      case "hook-uninstall": {
        const args = parseOrNull(rest, {}, io);
        if (args === null) return EXIT_USAGE;
        return command === "hook-install" ? await hookInstallCommand(io) : await hookUninstallCommand(io);
      }
      default:
        io.err(command === undefined ? "コマンドを指定してください" : `知らないコマンドです: ${command}`);
        io.err(USAGE);
        return EXIT_USAGE;
    }
  } catch (error) {
    io.err(`失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_FAILURE;
  }
}

/** SIGINT・SIGTERM で、後始末をしてから終わらせる（`run` はロックを解いて WebSocket を閉じ、hook は問いを閉じる） */
async function withStopSignal(run: (signal: AbortSignal) => Promise<number>): Promise<number> {
  const abort = new AbortController();
  const stop = (): void => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await run(abort.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

function parseOrNull<T extends Record<string, { type: "boolean" | "string"; multiple?: boolean }>>(
  args: readonly string[],
  options: T,
  io: Io,
) {
  try {
    return parseArgs({ args: [...args], options, allowPositionals: false, strict: true }).values;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    io.err(USAGE);
    return null;
  }
}

/** 本物の `Io`。標準入出力と子プロセスを使う */
function createIo(env: NodeJS.ProcessEnv): Io {
  return {
    platform: process.platform,
    env,
    home: homedir(),
    uid: process.getuid?.() ?? -1,
    stdin: process.stdin,
    interactive: process.stdin.isTTY === true,
    execPath: process.execPath,
    scriptPath: process.argv[1] ?? "",
    out: (line) => void process.stdout.write(`${line}\n`),
    err: (line) => void process.stderr.write(`${line}\n`),
    ask: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    exec: (command, args) =>
      new Promise<ExecResult>((resolve, reject) => {
        execFile(command, [...args], { encoding: "utf8" }, (error, stdout, stderr) => {
          const output = `${stdout}${stderr}`;
          if (error === null) return resolve({ code: 0, output });
          // 起動できない（コマンドが無い）ときは投げ、終了コードを持って終わったときは結果で返す
          if (typeof error.code === "number") return resolve({ code: error.code, output });
          reject(error);
        });
      }),
  };
}

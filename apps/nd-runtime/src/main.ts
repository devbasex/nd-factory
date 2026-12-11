import { createInterface } from "node:readline/promises";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { installCommand, uninstallCommand } from "./install.ts";
import type { ExecResult, Io } from "./io.ts";

// 終了コード: 0 正常・1 手元で直せる失敗・2 入力の形の誤り・3 登録し直しが要る・4 更新が要る
const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

// esbuild の define が package.json の版を入れる（scripts/bundle.ts）。束ねない実行（テスト）では仮の値
declare const __ND_RUNTIME_VERSION__: string | undefined;
export const ND_RUNTIME_VERSION = typeof __ND_RUNTIME_VERSION__ === "string" ? __ND_RUNTIME_VERSION__ : "0.0.0-dev";

const USAGE = `使い方: node nd-runtime.mjs <コマンド>
  install [--yes] [--config-dir <パス>]...   常駐サービスとして入れる（--config-dir は読む設定のディレクトリを足す）
  uninstall [--yes] [--purge]                常駐サービスを外す（--purge は状態ディレクトリも消す）
  --version                                  版を出す`;

export type MainDeps = {
  /** 本物の `Io` の代わりに使う（テスト） */
  io?: Io;
  /** 動いているユーザーの ID の代わりに使う（テスト） */
  uid?: number;
};

/** コマンドを振り分け、終了コードを返す。`collect` のほかは、root で動いていれば止める */
export async function main(argv: readonly string[], env: NodeJS.ProcessEnv, deps: MainDeps = {}): Promise<number> {
  const io = deps.io ?? createIo(env);
  const [command, ...rest] = argv;

  if (command === "--version") {
    io.out(ND_RUNTIME_VERSION);
    return 0;
  }
  const uid = deps.uid ?? process.getuid?.();
  if (command !== "collect" && uid === 0) {
    io.err("root（sudo）では動かしません。自分の OS ユーザーで、sudo を付けずに打ってください");
    return EXIT_USAGE;
  }

  try {
    switch (command) {
      case "install": {
        const args = parseOrNull(rest, { yes: { type: "boolean" }, "config-dir": { type: "string", multiple: true } }, io);
        if (args === null) return EXIT_USAGE;
        return await installCommand({ yes: args.yes === true, configDirs: args["config-dir"] ?? [] }, io);
      }
      case "uninstall": {
        const args = parseOrNull(rest, { yes: { type: "boolean" }, purge: { type: "boolean" } }, io);
        if (args === null) return EXIT_USAGE;
        return await uninstallCommand({ yes: args.yes === true, purge: args.purge === true }, io);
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

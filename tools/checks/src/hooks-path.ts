/**
 * フックの設定のスクリプト（#474。設計 issues/474/design-detail.md の「フックの設定のスクリプト」）。
 *
 *     node tools/checks/src/hooks-path.ts
 *
 * `npm ci` の `prepare` から起動し、条件に合うときだけ `core.hooksPath` を `.githooks` にする。
 * ほかのときは理由か手順を出す。どの場合も終了コードは 0 で、`npm ci` を失敗させない。
 */

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** 設定する値（リポジトリのフックのディレクトリ） */
const HOOKS_DIR = ".githooks";

/** `core.hooksPath` を `HOOKS_DIR` にするコマンド（書けなかったときの案内に埋め込む） */
const SET_HOOKS_PATH_COMMAND = `git config --local core.hooksPath ${HOOKS_DIR}`;

/** つなぐ先のフックのディレクトリを置く git の設定のキー（`.githooks/pre-commit` にも同じ文字列がある） */
const CHAIN_KEY = "leakcheck.chainedHooksPath";

/** git の 1 回の実行の結果。起動できなかったとき `status` は null */
export type GitResult = { status: number | null; stdout: string };

/** git を起動する関数。テストでは偽のものに差し替える */
export type GitRun = (cwd: string, args: readonly string[]) => GitResult;

/** `core.hooksPath` を決めるのに読んだ状態 */
export type HooksState =
  | { kind: "no-git" }
  | { kind: "not-work-tree" }
  | { kind: "configured"; hooksPath: string }
  | { kind: "unset"; existingHooks: string[] };

/** 書くかどうかと、出す行 */
export type HooksAction = { write: boolean; lines: string[] };

/** git を起動する。git が無いときも投げずに `status: null` で返す */
export function runGit(cwd: string, args: readonly string[]): GitResult {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.error) return { status: null, stdout: "" };
  return { status: result.status, stdout: result.stdout };
}

/** git があるか・作業ツリーの中か・`core.hooksPath` の有効な値・既存のフックを読む */
export function readHooksState(cwd: string, git: GitRun = runGit): HooksState {
  if (git(cwd, ["--version"]).status !== 0) return { kind: "no-git" };
  const inside = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.status !== 0 || inside.stdout.trim() !== "true") return { kind: "not-work-tree" };

  const configured = git(cwd, ["config", "--get", "core.hooksPath"]);
  const value = configured.stdout.replace(/\r?\n$/, "");
  if (configured.status === 0 && value !== "") return { kind: "configured", hooksPath: value };

  const dir = git(cwd, ["rev-parse", "--git-path", "hooks"]).stdout.trim();
  return { kind: "unset", existingHooks: listHooks(resolve(cwd, dir)) };
}

/** フックのディレクトリの、`.sample` で終わらない項目の名前を昇順で返す。ディレクトリが無ければ空 */
function listHooks(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => !name.endsWith(".sample"))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw error;
  }
}

/**
 * 案内のコマンドに埋め込む値を、POSIX のシェルで 1 つの引数になるようにクォートする。
 * 安全な文字だけならそのまま返し、ほかは単一引用符で囲む（中の `'` は `'\''` にする）
 */
export function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** 状態から、書くかどうかと出す行を決める。子プロセスもファイルも触らない */
export function decideHooksAction(state: HooksState): HooksAction {
  const setCommand = `git config --local core.hooksPath ${HOOKS_DIR}`;
  switch (state.kind) {
    case "no-git":
      return { write: false, lines: ["hooks-path: git が無いので、手元の検査を設定しなかった"] };
    case "not-work-tree":
      return { write: false, lines: ["hooks-path: git の作業ツリーでないので、手元の検査を設定しなかった"] };
    case "configured":
      if (state.hooksPath === HOOKS_DIR) return { write: false, lines: [] };
      return {
        write: false,
        lines: [
          `hooks-path: core.hooksPath がすでに ${state.hooksPath} なので上書きしなかった。手元の検査が動かない`,
          "hooks-path: 手元の検査を動かすには、次の 2 つを打つ",
          `hooks-path:   git config --local ${CHAIN_KEY} ${shellQuote(state.hooksPath)}`,
          `hooks-path:   ${setCommand}`,
          `hooks-path: ${state.hooksPath} の pre-commit は起点が先に起動する。ほかのフックは動かなくなる`,
        ],
      };
    case "unset":
      if (state.existingHooks.length === 0) {
        return {
          write: true,
          lines: [`hooks-path: core.hooksPath を ${HOOKS_DIR} にした。commit のたびに漏れの検査が動く`],
        };
      }
      return {
        write: false,
        lines: [
          `hooks-path: 既存のフック（${state.existingHooks.join("、")}）があるので設定しなかった。手元の検査が動かない`,
          `hooks-path: 既存のフックを元の場所に置いたまま、次を打つと手元の検査が動く: ${setCommand}`,
          "hooks-path: 既存の pre-commit は起点が先に起動する。ほかのフックは動かなくなる",
        ],
      };
  }
}

/** 書くと決めたときだけ `git config --local core.hooksPath .githooks` を打ち、出す行を返す */
export function applyHooksAction(cwd: string, action: HooksAction, git: GitRun = runGit): string[] {
  if (!action.write) return action.lines;
  const result = git(cwd, ["config", "--local", "core.hooksPath", HOOKS_DIR]);
  if (result.status === 0) return action.lines;
  return [`hooks-path: core.hooksPath を書けなかったので、手元の検査は動かない。${SET_HOOKS_PATH_COMMAND} を打つ`];
}

/** 3 つの関数を順に呼び、行を出す。想定外の例外も捕まえて 0 を返す */
export function mainHooksPath(
  cwd: string,
  git: GitRun = runGit,
  out: (line: string) => void = (line) => console.log(line),
): 0 {
  try {
    const lines = applyHooksAction(cwd, decideHooksAction(readHooksState(cwd, git)), git);
    for (const line of lines) out(line);
  } catch (error) {
    out(`hooks-path: 手元の検査を設定できなかった（${error instanceof Error ? error.message : String(error)}）`);
  }
  return 0;
}

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = mainHooksPath(process.cwd());
}

import { readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { CommandRunner } from "./command.ts";

// `git commit` を打つ前に、コミットに入る中身を集める部分（settings-hooks.ts が秘密の値を探す）。
// `git add -A && git commit` のように 1 回で打つと、その時点ではまだステージされていないので、前にある `git add` の対象も作業ツリーから読む

/** コミットに入る 1 つのファイルの、足す行 */
export type CommitContent = { readonly path: string; readonly text: string };

const GIT_TIMEOUT_MS = 4000;
/** これより大きい未追跡のファイルは読まない。hook の時間に収める */
const FILE_MAX_BYTES = 1024 * 1024;
/** リポジトリの全体 */
const WHOLE = ":/";

/** ヒアドキュメント。中身に引用符やコマンドに見える文があっても、コマンドの区切りを読み違えないよう除く */
const HEREDOC = /<<-?[ \t]*(['"]?)(\w+)\1([^\n]*)\n(?:[\s\S]*?\n)?[ \t]*\2(?=\s|\)|$)/g;
const SEPARATORS = new Set(["\n", ";", "&", "|", "(", ")"]);

/** シェルの 1 行を、コマンドごとの語の並びに分ける。変数とコマンドの展開はしない */
function commandsOf(line: string): string[][] {
  const text = line.replace(HEREDOC, "$3");
  const commands: string[][] = [[]];
  let word: string | null = null;
  let quote = "";
  const endWord = (): void => {
    if (word !== null) commands.at(-1)?.push(word);
    word = null;
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (char === quote) quote = "";
    else if (char === "\\" && quote !== "'") {
      i += 1;
      if (text.charAt(i) !== "\n") word = (word ?? "") + text.charAt(i);
    } else if (quote !== "") word = (word ?? "") + char;
    else if (char === "'" || char === '"') {
      quote = char;
      word ??= "";
    } else if (SEPARATORS.has(char)) {
      endWord();
      commands.push([]);
    } else if (/\s/.test(char)) endWord();
    else word = (word ?? "") + char;
  }
  endWord();
  return commands;
}

type GitCall = { readonly dir: string; readonly name: string; readonly args: readonly string[] };

/** 語の並びの中の git の呼び出し。`timeout 30 git …` のように、前にほかの語があってもよい。無ければ null */
function gitCallOf(words: readonly string[], cwd: string): GitCall | null {
  const at = words.findIndex((word) => basename(word) === "git");
  if (at < 0) return null;
  let dir = cwd;
  for (let i = at + 1; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (word === "-C") dir = resolve(dir, words[(i += 1)] ?? "");
    else if (word === "-c") i += 1;
    else if (!word.startsWith("-")) return { dir, name: word, args: words.slice(i + 1) };
  }
  return null;
}

/** 次の語を値に取る `git commit` の引数 */
const TAKES_VALUE = new Set(["-m", "-F", "-C", "-c", "-t", "--message", "--file", "--author", "--date", "--template", "--reuse-message", "--reedit-message", "--fixup", "--squash", "--trailer", "--cleanup"]);

const hasOption = (args: readonly string[], short: string, long: string): boolean => args.some((arg) => arg === long || new RegExp(`^-[a-zA-Z]*${short}`).test(arg));

/** 引数のうちのパス。変数を含むパスは、この時点では分からないので全体とみなす */
function pathsOf(args: readonly string[]): readonly string[] {
  const paths = args.filter((arg, i) => !arg.startsWith("-") && !TAKES_VALUE.has(args[i - 1] ?? ""));
  return paths.some((path) => /[$`]/.test(path)) ? [WHOLE] : paths;
}

/** まだステージされていないもののうち、コミットに入るもの。`untracked` は未追跡のファイルも入るか、`ignored` は無視の設定のものも入るか */
type Unstaged = { readonly dir: string; readonly paths: readonly string[]; readonly untracked: boolean; readonly ignored: boolean };
type Plan = { readonly dirs: readonly string[]; readonly unstaged: readonly Unstaged[] };

/** コマンドが作るコミットに何が入るか。`git commit` を打たないコマンドなら null */
function planOf(command: string, cwd: string): Plan | null {
  const dirs: string[] = [];
  const unstaged: Unstaged[] = [];
  let dir = cwd;
  for (const words of commandsOf(command)) {
    if (words[0] === "cd" && words[1] !== undefined) dir = resolve(dir, words[1]);
    const call = gitCallOf(words, dir);
    if (call?.name === "add" || call?.name === "stage") {
      const paths = pathsOf(call.args);
      unstaged.push({ dir: call.dir, paths: paths.length === 0 ? [WHOLE] : paths, untracked: !hasOption(call.args, "u", "--update"), ignored: hasOption(call.args, "f", "--force") });
    } else if (call?.name === "commit") {
      dirs.push(call.dir);
      const paths = hasOption(call.args, "a", "--all") ? [WHOLE] : pathsOf(call.args);
      if (paths.length > 0) unstaged.push({ dir: call.dir, paths, untracked: false, ignored: false });
    }
  }
  return dirs.length === 0 ? null : { dirs, unstaged };
}

/** 差分の、ファイルごとの足した行 */
function addedOf(diff: string): CommitContent[] {
  return diff.split(/^diff --git .*\n/m).slice(1).flatMap((part) => {
    const body = part.search(/^@@ /m);
    if (body < 0) return [];
    const path = /^\+\+\+ (.*)$/m.exec(part.slice(0, body))?.[1]?.trim() ?? "";
    const lines = part.slice(body).split("\n").filter((line) => line.startsWith("+")).map((line) => line.slice(1));
    return lines.length === 0 ? [] : [{ path, text: lines.join("\n") }];
  });
}

/** コマンドが作るコミットに入る中身。`git commit` を打たないコマンドなら null。Git のリポジトリでない所は空にする */
export async function commitContents(command: string, cwd: string, git: CommandRunner): Promise<readonly CommitContent[] | null> {
  const plan = planOf(command, cwd);
  if (plan === null) return null;
  const read = async (dir: string, args: readonly string[]): Promise<string> => {
    const { code, stdout } = await git(["--no-optional-locks", "-C", dir, ...args], { timeoutMs: GIT_TIMEOUT_MS });
    return code === 0 ? stdout : "";
  };
  const diff = async (dir: string, args: readonly string[]): Promise<CommitContent[]> => addedOf(await read(dir, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-prefix", "--unified=0", ...args]));
  const staged = async (dir: string): Promise<CommitContent[]> => {
    const added = await diff(dir, ["--cached"]);
    // マージのコミットでは、取り込む側に既にある行は、新しく書くものではない
    if ((await read(dir, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"])) === "") return added;
    const fresh = new Map((await diff(dir, ["--cached", "MERGE_HEAD"])).map(({ path, text }) => [path, new Set(text.split("\n"))]));
    return added.map(({ path, text }) => ({ path, text: text.split("\n").filter((line) => fresh.get(path)?.has(line) === true).join("\n") }));
  };
  const untracked = async ({ dir, paths, ignored }: Unstaged): Promise<CommitContent[]> => {
    const names = (await read(dir, ["ls-files", "-z", "--others", ...(ignored ? [] : ["--exclude-standard"]), "--", ...paths])).split("\0").filter((name) => name !== "");
    const contents: CommitContent[] = [];
    for (const path of names) {
      const file = join(dir, path);
      const info = await stat(file).catch(() => null);
      if (info?.isFile() === true && info.size <= FILE_MAX_BYTES) contents.push({ path, text: await readFile(file, "utf8") });
    }
    return contents;
  };
  const found = await Promise.all([
    ...[...new Set(plan.dirs)].map(staged),
    ...plan.unstaged.map(async ({ dir, paths }) => await diff(dir, ["--", ...paths])),
    ...plan.unstaged.filter((one) => one.untracked).map(untracked),
  ]);
  return found.flat();
}

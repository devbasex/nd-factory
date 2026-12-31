import { createHash } from "node:crypto";
import { type Dirent, type Stats, unwatchFile, watchFile } from "node:fs";
import { link, lstat, readdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { EDITOR_FILE_LIMITS, type EditorFileEntry, type EditorFileError, type EditorFileEvent, type EditorFileMatch, type EditorFileReply, type EditorFileRequest, editorFileRequest, editorPathOf, type EditorRepository, isSecretFile, renamedEditorPath, splitEditorPath } from "@nd-factory/core/editor-files";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import { clonePathOf, readSessionProject } from "./session-project.ts";

// セッションのエディターのファイルの操作の、コンテナの中の側（docs/nd-factory/detail/session-editor-files.md）。
// nd ランタイムがエディターの接続ごとに docker exec -i で 1 本だけ打ち（session.sh の editor-files）、標準入出力で 1 行 1 つの JSON をやり取りする。
// 要求は `{"id":<番号>, ...EditorFileRequest}`、答えは `{"id":<番号>, ...EditorFileReply}`、変わった知らせは `{...EditorFileEvent}`（id なし）。
// 届く範囲は、パスの実体（リンクをたどった先）が、主リポジトリか、clone のあるサブリポジトリの作業場所（メインと .worktrees/）の中にあるものだけで、
// `.git` の中は出さない。リポジトリをまたぐリンクも、外を指すものとして断る。
// 中身はどこにも書き残さない（標準エラーにも出さない）

class Refused extends Error {
  readonly code: EditorFileError;
  constructor(code: EditorFileError) {
    super(code);
    this.code = code;
  }
}

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
const isTaken = (error: unknown): boolean => (error as NodeJS.ErrnoException | null)?.code === "EEXIST";
const hasGit = (path: string): boolean => path.split(sep).includes(".git");
const TEXT = new TextDecoder("utf-8", { fatal: true });

/** 文字のファイルなら中身を返す。NUL を含むか UTF-8 として読めなければ binary で断る */
function textOf(data: Uint8Array): string {
  if (data.includes(0)) throw new Refused("binary");
  try {
    return TEXT.decode(data);
  } catch {
    throw new Refused("binary");
  }
}

/** プロジェクトのリポジトリ 1 つ。root は clone の場所で、まだ無いことがある */
type RepositoryClone = { readonly repo: string; readonly root: string };

/** 作業場所 1 つ。repo は主リポジトリなら null、base は作業場所の根の実体 */
type Workspace = { readonly repo: string | null; readonly base: string };

/** 主リポジトリのほかのリポジトリ。base は作業場所の根の実体で、clone が無ければ null */
type Others = readonly { readonly repo: string; readonly base: string | null }[];
const pathIn = (repo: string | null, path: string): string => (repo === null ? path : editorPathOf(repo, path));

/** 実体が作業場所の中にあり、`.git` の中でないか */
const inside = (base: string, real: string): boolean => real === base || (real.startsWith(base + sep) && !hasGit(relative(base, real)));

export type EditorFilesDeps = {
  /** 作業場所の根で git を打つ */
  readonly git?: CommandRunner;
  /** 開いているファイルが変わった知らせ */
  readonly emit: (event: EditorFileEvent) => void;
  /** 名前を 1 つ消す。既定は unlink */
  readonly remove?: (path: string) => Promise<void>;
  /** 変わったかを見る間隔（ミリ秒） */
  readonly watchMs?: number;
  /** プロジェクトのリポジトリと、clone の場所。主リポジトリを含んでよい。設定が変わっても合うよう、要求ごとに読む */
  readonly repositories?: () => Promise<readonly RepositoryClone[]>;
};

export type EditorFiles = { handle(request: EditorFileRequest): Promise<EditorFileReply>; close(): void };

/** 要求 1 つが届く作業場所。main は主リポジトリ、others はほかのリポジトリ */
type Reach = { readonly main: Workspace; readonly others: Others };

/** 主リポジトリのほかのリポジトリの、今の clone。clone の場所がリンクなら、外を指しうるので clone とみなさない */
async function readOthers(root: string, repositories: readonly RepositoryClone[]): Promise<Others> {
  return await Promise.all(
    repositories
      .filter((one) => one.root !== root)
      .map(async ({ repo, root: place }) => {
        const [folder, dotGit] = await Promise.all([lstat(place).catch(() => null), lstat(join(place, ".git")).catch(() => null)]);
        return { repo, base: folder?.isDirectory() === true && dotGit !== null ? await realpath(place).catch(() => null) : null };
      }),
  );
}

const clonedOf = ({ main, others }: Reach): Workspace[] => [main, ...others.flatMap(({ repo, base }) => (base === null ? [] : [{ repo, base }]))];

/** path の作業場所と、その中の相対の path。プロジェクトに無いか、clone の無いリポジトリは断る */
function locate(path: string, reach: Reach): { readonly workspace: Workspace; readonly inner: string } {
  const { repo, path: inner } = splitEditorPath(path);
  const workspace = clonedOf(reach).find((one) => one.repo === repo);
  if (workspace === undefined) throw new Refused("outside");
  return { workspace, inner };
}

/** まだ無い target の実体。置くフォルダーの実体で確かめる。mayBeNew でなければ、無いものとして断る */
async function missingPath(target: string, mayBeNew: boolean): Promise<string> {
  // 壊れたリンクは、たどった先が分からないので開かない
  const found = await lstat(target).catch(() => null);
  if (!mayBeNew || found !== null) throw new Refused(found === null ? "not_found" : "outside");
  const folder = await realpath(dirname(target)).catch(() => {
    throw new Refused("not_found");
  });
  return join(folder, target.slice(dirname(target).length + 1));
}

/** 実体が作業場所の中にあるか確かめ、その実体を返す。無いファイルは、置くフォルダーの実体で確かめる */
async function resolvePath(path: string, reach: Reach, mayBeNew = false): Promise<string> {
  const { workspace, inner } = locate(path, reach);
  const target = join(workspace.base, inner);
  if (hasGit(inner)) throw new Refused("outside");
  const real = await realpath(target).catch(async (error: unknown) => {
    if (!isMissing(error)) throw error;
    return await missingPath(target, mayBeNew);
  });
  if (!inside(workspace.base, real)) throw new Refused("outside");
  return real;
}

/** 今の中身の要約値。無ければ null */
async function currentSha(real: string): Promise<string | null> {
  try {
    return sha256(await readFile(real));
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** 見張るファイル 1 つ。real は実体、sha は知らせ済みの要約値 */
type Watched = { readonly real: string; sha: string | null; readonly listener: (now: Stats, before: Stats) => void };

/** 開いているファイルの見張り。鍵は要求の path */
type FileWatch = {
  readonly watched: ReadonlyMap<string, Watched>;
  /** path の実体 real を見張る。sha は知らせ済みの要約値。返す関数は、今の中身を 1 回確かめる */
  watch(path: string, real: string, sha: string | null): () => void;
  unwatch(path: string): void;
};

function createFileWatch(emit: EditorFilesDeps["emit"], interval: number): FileWatch {
  const watched = new Map<string, Watched>();
  return {
    watched,
    watch(path, real, sha) {
      const check = (): void => {
        void currentSha(real).then(
          (now) => {
            if (now === one.sha || watched.get(path) !== one) return;
            one.sha = now;
            emit({ event: "changed", path, sha256: now });
          },
          () => undefined,
        );
      };
      const one: Watched = { real, sha, listener: check };
      watched.set(path, one);
      watchFile(real, { interval, persistent: false }, check);
      return check;
    },
    unwatch(path) {
      const one = watched.get(path);
      if (one === undefined) return;
      unwatchFile(one.real, one.listener);
      watched.delete(path);
    },
  };
}

const kindOf = (info: Pick<Stats, "isDirectory" | "isFile">): EditorFileEntry["kind"] => (info.isDirectory() ? "directory" : info.isFile() ? "file" : "other");

/** 一覧の 1 行。リンクは、指す先の種類で出す */
async function entryOf(top: string, folder: string, found: Dirent): Promise<EditorFileEntry> {
  const { name } = found;
  if (!found.isSymbolicLink()) return { name, kind: kindOf(found) };
  try {
    const real = await realpath(join(folder, name));
    return { name, kind: inside(top, real) ? kindOf(await stat(real)) : "outside" };
  } catch {
    return { name, kind: "other" };
  }
}

/** 1 つの作業場所の、名前の検索 */
async function findIn(git: CommandRunner, { repo, base }: Workspace, query: string): Promise<string[]> {
  const result = await git(["-C", base, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], { timeoutMs: 30_000 });
  if (result.code !== 0) throw new Refused("failed");
  const needle = query.toLowerCase();
  const paths = result.stdout.split("\0").filter((one) => one !== "" && one.toLowerCase().includes(needle));
  return paths.slice(0, EDITOR_FILE_LIMITS.maxResults).map((path) => pathIn(repo, path));
}

/** `git grep -z -n` の 1 行（`パス\0行番号\0行の文字`）の、行の文字を上限の字数で切る。行の文字がまだ届いていなければ、そのまま返す */
function clipGrepLine(line: string): string {
  const textAt = line.indexOf("\0", line.indexOf("\0") + 1);
  return textAt < 0 ? line : line.slice(0, textAt + 1 + EDITOR_FILE_LIMITS.maxLineChars);
}

/** 1 つの作業場所の、中身の検索。よく出る語では一致のほとんどを捨てることになるので、出力を溜めず、返す件数がそろったら git を止める */
async function grepIn(git: CommandRunner, { repo, base }: Workspace, query: string, signal: AbortSignal): Promise<EditorFileMatch[]> {
  const matches: EditorFileMatch[] = [];
  const addMatch = (line: string): void => {
    const [path, number, ...text] = line.split("\0");
    if (path === undefined || number === undefined || text.length === 0 || isSecretFile(path)) return;
    matches.push({ path: pathIn(repo, path), line: Number(number), text: text.join("\0") });
  };
  const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
  // まだ改行の来ていない行。かたまりをまたぐ長い行も、上限を超えた分はその場で捨てる
  let rest = "";
  const takeStdout = (chunk: Buffer): boolean => {
    const [first = "", ...others] = decoder.decode(chunk, { stream: true }).split("\n");
    rest = clipGrepLine(rest + first);
    for (const next of others) {
      addMatch(rest);
      if (matches.length >= EDITOR_FILE_LIMITS.maxResults) return false;
      rest = clipGrepLine(next);
    }
    return true;
  };
  // -F で語のまま探し、-I で文字でないファイルを飛ばす。--untracked で、まだ追っていないファイルも .gitignore に従って探す
  const result = await git(["-C", base, "grep", "--untracked", "-z", "-n", "-I", "-i", "-F", "--no-color", "-e", query, "--", "."], { timeoutMs: 30_000, signal, takeStdout });
  if (result.code === 1) return [];
  if (result.code !== 0) throw new Refused("failed");
  return matches;
}

type RequestOf<K extends EditorFileRequest["op"]> = Extract<EditorFileRequest, { op: K }>;

async function listFolder({ path }: RequestOf<"list">, reach: Reach): Promise<EditorFileReply> {
  const { base: top } = locate(path, reach).workspace;
  const folder = await resolvePath(path, reach);
  const found = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
    throw isMissing(error) ? new Refused("not_found") : new Refused("invalid");
  });
  const entries = await Promise.all(found.filter((one) => one.name !== ".git").map((one) => entryOf(top, folder, one)));
  return { ok: true, entries: entries.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
}

async function readText({ path }: RequestOf<"read">, reach: Reach): Promise<EditorFileReply> {
  const real = await resolvePath(path, reach);
  const info = await stat(real);
  if (!info.isFile()) throw new Refused("invalid");
  if (info.size > EDITOR_FILE_LIMITS.maxFileBytes) throw new Refused("too_large");
  const data = await readFile(real);
  return { ok: true, content: textOf(data), sha256: sha256(data) };
}

async function writeText({ path, content, base: expected }: RequestOf<"write">, reach: Reach, { watched }: FileWatch): Promise<EditorFileReply> {
  const data = new TextEncoder().encode(content);
  if (data.length > EDITOR_FILE_LIMITS.maxFileBytes) throw new Refused("too_large");
  const real = await resolvePath(path, reach, true);
  // 読んだときの中身と今の中身が合うときだけ書く。大きさが同じ書き換えも、要約値で見逃さない
  const now = await currentSha(real);
  if (now !== expected) return { ok: false, error: "conflict", sha256: now };
  await writeFile(real, data);
  const sha = sha256(data);
  const one = watched.get(path);
  if (one !== undefined) one.sha = sha;
  return { ok: true, sha256: sha };
}

/** 名前を変えるものの、置くフォルダーの実体と今の名前。ファイルでなければ断る */
async function renameSource(path: string, reach: Reach): Promise<{ readonly folder: string; readonly from: string }> {
  const real = await resolvePath(path, reach);
  if (!(await stat(real)).isFile()) throw new Refused("not_found");
  // 変えるのは path の名前そのもの（リンクなら、指す先でなくリンク）なので、それを置くフォルダーの実体も作業場所の中か確かめる
  const { workspace, inner } = locate(path, reach);
  const folder = await realpath(dirname(join(workspace.base, inner)));
  if (!inside(workspace.base, folder)) throw new Refused("outside");
  return { folder, from: join(folder, basename(inner)) };
}

async function renameFile({ path, name }: RequestOf<"rename">, reach: Reach, { watched, watch, unwatch }: FileWatch, remove: (path: string) => Promise<void>): Promise<EditorFileReply> {
  const renamed = renamedEditorPath(path, name);
  if (renamed === null) throw new Refused("invalid");
  const { folder, from } = await renameSource(path, reach);
  const to = join(folder, name);
  // rename は行き先を黙って上書きする。link は、行き先があれば必ず失敗する。Linux の link はリンクをたどらない
  await link(from, to).catch((error: unknown) => {
    throw isTaken(error) ? new Refused("exists") : error;
  });
  // 元の名前が消えたことを知らせないよう、消す前に見張りを外す
  const before = watched.get(path);
  unwatch(path);
  try {
    await remove(from);
  } catch {
    await remove(to).catch(() => undefined);
    if (before !== undefined) watch(path, before.real, before.sha)();
    throw new Refused("failed");
  }
  if (before !== undefined) {
    unwatch(renamed);
    // 見張りを外していた間の書き換えも知らせるよう、すぐに 1 回確かめる
    watch(renamed, before.real === from ? to : before.real, before.sha)();
  }
  return { ok: true };
}

/** 見張るファイルを paths にそろえる。開けないものは見張らない */
async function watchFiles({ paths }: RequestOf<"watch">, reach: Reach, { watched, watch, unwatch }: FileWatch): Promise<EditorFileReply> {
  const next = new Set(paths);
  for (const path of [...watched.keys()]) if (!next.has(path)) unwatch(path);
  for (const path of next) {
    if (watched.has(path)) continue;
    const real = await resolvePath(path, reach).catch(() => null);
    if (real === null) continue;
    watch(path, real, await currentSha(real));
  }
  return { ok: true };
}

/** root は主リポジトリの作業場所（メインの作業場所で、`.worktrees/` を中に含む） */
export async function createEditorFiles(root: string, deps: EditorFilesDeps): Promise<EditorFiles> {
  const main: Workspace = { repo: null, base: await realpath(root) };
  const git = deps.git ?? createCommandRunner("git");
  const remove = deps.remove ?? unlink;
  const watching = createFileWatch(deps.emit, deps.watchMs ?? 1_000);

  // 今の中身の検索。フロントは最後の検索の答えだけを使うので、次の検索が来たら止める
  let grepping: AbortController | null = null;
  const nextGrep = (): AbortController => {
    grepping?.abort();
    grepping = new AbortController();
    return grepping;
  };

  const ops: { [K in EditorFileRequest["op"]]: (request: RequestOf<K>, reach: Reach, signal: AbortSignal) => Promise<EditorFileReply> } = {
    list: listFolder,
    read: readText,
    write: (request, reach) => writeText(request, reach, watching),
    rename: (request, reach) => renameFile(request, reach, watching, remove),
    find: async ({ query }, reach) => ({ ok: true, paths: (await Promise.all(clonedOf(reach).map((workspace) => findIn(git, workspace, query)))).flat() }),
    grep: async ({ query }, reach, signal) => ({ ok: true, matches: (await Promise.all(clonedOf(reach).map((workspace) => grepIn(git, workspace, query, signal)))).flat() }),
    watch: (request, reach) => watchFiles(request, reach, watching),
  };

  return {
    async handle(request) {
      // 届いた順に替えるよう、何も待たないうちに前の検索を止める。止めた検索は failed で答える
      const { signal } = request.op === "grep" ? nextGrep() : new AbortController();
      try {
        const others = await readOthers(root, (await deps.repositories?.()) ?? []);
        const reply = await (ops[request.op] as (one: EditorFileRequest, reach: Reach, signal: AbortSignal) => Promise<EditorFileReply>)(request, { main, others }, signal);
        return reply.ok && others.length > 0 ? { ...reply, others: others.map(({ repo, base }): EditorRepository => ({ repo, cloned: base !== null })) } : reply;
      } catch (error) {
        return { ok: false, error: error instanceof Refused ? error.code : isMissing(error) ? "not_found" : "failed" };
      }
    },
    close() {
      for (const path of [...watching.watched.keys()]) watching.unwatch(path);
    },
  };
}

/** セッションのプロジェクトのリポジトリ。相談のセッションはサブリポジトリを clone しないので、出さない */
async function sessionRepositories(): Promise<readonly RepositoryClone[]> {
  const project = await readSessionProject();
  return project === null || project.consultation ? [] : project.repositories.map(({ github_repo }) => ({ repo: github_repo, root: clonePathOf(github_repo) }));
}

/** `editor-files <主リポジトリの作業場所>`。標準入力が閉じるまで要求を受け、答えと知らせを標準出力に 1 行ずつ書く */
export async function editorFilesCommand(root: string, input: Readable, output: Writable, repositories = sessionRepositories): Promise<number> {
  const write = (value: object): void => void output.write(`${JSON.stringify(value)}\n`);
  const files = await createEditorFiles(root, { emit: write, repositories });
  const pending = new Set<Promise<void>>();
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (line === "") continue;
    let id: unknown = null;
    let request: EditorFileRequest | null;
    try {
      const value: unknown = JSON.parse(line);
      id = (value as { id?: unknown }).id;
      request = editorFileRequest(value);
    } catch {
      request = null;
    }
    if (typeof id !== "number" || !Number.isInteger(id) || id < 1) continue;
    const answered = id;
    if (request === null) write({ id: answered, ok: false, error: "invalid" });
    else {
      const done = files.handle(request).then((reply) => write({ id: answered, ...reply }));
      pending.add(done);
      void done.finally(() => pending.delete(done));
    }
  }
  await Promise.all([...pending]);
  files.close();
  return 0;
}

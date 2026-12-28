import { createHash } from "node:crypto";
import { type Stats, unwatchFile, watchFile } from "node:fs";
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

/** root は主リポジトリの作業場所（メインの作業場所で、`.worktrees/` を中に含む） */
export async function createEditorFiles(root: string, deps: EditorFilesDeps): Promise<EditorFiles> {
  const base = await realpath(root);
  const git = deps.git ?? createCommandRunner("git");
  const remove = deps.remove ?? unlink;
  const watchMs = deps.watchMs ?? 1_000;
  const main: Workspace = { repo: null, base };
  /** 主リポジトリのほかのリポジトリの、今の clone。clone の場所がリンクなら、外を指しうるので clone とみなさない */
  const readOthers = async (): Promise<Others> => {
    const clones = ((await deps.repositories?.()) ?? []).filter((one) => one.root !== root);
    return await Promise.all(
      clones.map(async ({ repo, root: place }) => {
        const [folder, dotGit] = await Promise.all([lstat(place).catch(() => null), lstat(join(place, ".git")).catch(() => null)]);
        return { repo, base: folder?.isDirectory() === true && dotGit !== null ? await realpath(place).catch(() => null) : null };
      }),
    );
  };
  const clonedOf = (others: Others): Workspace[] => [main, ...others.flatMap(({ repo, base: place }) => (place === null ? [] : [{ repo, base: place }]))];
  /** path の作業場所と、その中の相対の path。プロジェクトに無いか、clone の無いリポジトリは断る */
  const locate = (path: string, others: Others): { readonly workspace: Workspace; readonly inner: string } => {
    const { repo, path: inner } = splitEditorPath(path);
    const workspace = clonedOf(others).find((one) => one.repo === repo);
    if (workspace === undefined) throw new Refused("outside");
    return { workspace, inner };
  };
  /** 実体が作業場所の中にあるか確かめ、その実体を返す。無いファイルは、置くフォルダーの実体で確かめる */
  const resolve = async (path: string, others: Others, mayBeNew = false): Promise<string> => {
    const { workspace, inner } = locate(path, others);
    const target = join(workspace.base, inner);
    if (hasGit(inner)) throw new Refused("outside");
    let real: string;
    try {
      real = await realpath(target);
    } catch (error) {
      if (!isMissing(error)) throw error;
      // 壊れたリンクは、たどった先が分からないので開かない
      const link = await lstat(target).catch(() => null);
      if (!mayBeNew || link !== null) throw new Refused(link === null ? "not_found" : "outside");
      const folder = await realpath(dirname(target)).catch(() => {
        throw new Refused("not_found");
      });
      real = join(folder, target.slice(dirname(target).length + 1));
    }
    if (!inside(workspace.base, real)) throw new Refused("outside");
    return real;
  };
  /** 今の中身の要約値。無ければ null */
  const currentSha = async (real: string): Promise<string | null> => {
    try {
      return sha256(await readFile(real));
    } catch (error) {
      if (isMissing(error)) return null;
      throw error;
    }
  };

  const watched = new Map<string, { readonly real: string; sha: string | null; readonly listener: (now: Stats, before: Stats) => void }>();
  const unwatch = (path: string): void => {
    const one = watched.get(path);
    if (one === undefined) return;
    unwatchFile(one.real, one.listener);
    watched.delete(path);
  };
  /** path の実体 real を見張る。sha は知らせ済みの要約値。返す関数は、今の中身を 1 回確かめる */
  const watch = (path: string, real: string, sha: string | null): (() => void) => {
    const one = {
      real,
      sha,
      listener: () => {
        void currentSha(real).then(
          (now) => {
            if (now === one.sha || watched.get(path) !== one) return;
            one.sha = now;
            deps.emit({ event: "changed", path, sha256: now });
          },
          () => undefined,
        );
      },
    };
    watched.set(path, one);
    watchFile(real, { interval: watchMs, persistent: false }, one.listener);
    return one.listener;
  };

  const entryOf = async (top: string, folder: string, name: string, isLink: boolean, isDir: boolean, isFile: boolean): Promise<EditorFileEntry> => {
    if (!isLink) return { name, kind: isDir ? "directory" : isFile ? "file" : "other" };
    try {
      const real = await realpath(join(folder, name));
      if (!inside(top, real)) return { name, kind: "outside" };
      const info = await stat(real);
      return { name, kind: info.isDirectory() ? "directory" : info.isFile() ? "file" : "other" };
    } catch {
      return { name, kind: "other" };
    }
  };

  /** 1 つの作業場所の、名前の検索 */
  const findIn = async ({ repo, base: at }: Workspace, query: string): Promise<string[]> => {
    const result = await git(["-C", at, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], { timeoutMs: 30_000 });
    if (result.code !== 0) throw new Refused("failed");
    const needle = query.toLowerCase();
    const paths = result.stdout.split("\0").filter((one) => one !== "" && one.toLowerCase().includes(needle));
    return paths.slice(0, EDITOR_FILE_LIMITS.maxResults).map((path) => pathIn(repo, path));
  };
  /** 1 つの作業場所の、中身の検索 */
  const grepIn = async ({ repo, base: at }: Workspace, query: string): Promise<EditorFileMatch[]> => {
    // -F で語のまま探し、-I で文字でないファイルを飛ばす。--untracked で、まだ追っていないファイルも .gitignore に従って探す
    const result = await git(["-C", at, "grep", "--untracked", "-z", "-n", "-I", "-i", "-F", "--no-color", "-e", query, "--", "."], { timeoutMs: 30_000 });
    if (result.code === 1) return [];
    if (result.code !== 0) throw new Refused("failed");
    const matches: EditorFileMatch[] = [];
    for (const line of result.stdout.split("\n")) {
      const [path, number, ...text] = line.split("\0");
      if (path === undefined || number === undefined || text.length === 0 || isSecretFile(path)) continue;
      matches.push({ path: pathIn(repo, path), line: Number(number), text: text.join("\0").slice(0, EDITOR_FILE_LIMITS.maxLineChars) });
      if (matches.length >= EDITOR_FILE_LIMITS.maxResults) break;
    }
    return matches;
  };

  const ops: { [K in EditorFileRequest["op"]]: (request: Extract<EditorFileRequest, { op: K }>, others: Others) => Promise<EditorFileReply> } = {
    async list({ path }, others) {
      const { base: top } = locate(path, others).workspace;
      const folder = await resolve(path, others);
      const found = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
        throw isMissing(error) ? new Refused("not_found") : new Refused("invalid");
      });
      const entries = await Promise.all(found.filter((one) => one.name !== ".git").map((one) => entryOf(top, folder, one.name, one.isSymbolicLink(), one.isDirectory(), one.isFile())));
      return { ok: true, entries: entries.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
    },
    async read({ path }, others) {
      const real = await resolve(path, others);
      const info = await stat(real);
      if (!info.isFile()) throw new Refused("invalid");
      if (info.size > EDITOR_FILE_LIMITS.maxFileBytes) throw new Refused("too_large");
      const data = await readFile(real);
      return { ok: true, content: textOf(data), sha256: sha256(data) };
    },
    async write({ path, content, base: expected }, others) {
      const data = new TextEncoder().encode(content);
      if (data.length > EDITOR_FILE_LIMITS.maxFileBytes) throw new Refused("too_large");
      const real = await resolve(path, others, true);
      // 読んだときの中身と今の中身が合うときだけ書く。大きさが同じ書き換えも、要約値で見逃さない
      const now = await currentSha(real);
      if (now !== expected) return { ok: false, error: "conflict", sha256: now };
      await writeFile(real, data);
      const sha = sha256(data);
      const one = watched.get(path);
      if (one !== undefined) one.sha = sha;
      return { ok: true, sha256: sha };
    },
    async rename({ path, name }, others) {
      const renamed = renamedEditorPath(path, name);
      if (renamed === null) throw new Refused("invalid");
      const real = await resolve(path, others);
      if (!(await stat(real)).isFile()) throw new Refused("not_found");
      // 変えるのは path の名前そのもの（リンクなら、指す先でなくリンク）なので、それを置くフォルダーの実体も作業場所の中か確かめる
      const { workspace, inner } = locate(path, others);
      const folder = await realpath(dirname(join(workspace.base, inner)));
      if (!inside(workspace.base, folder)) throw new Refused("outside");
      const from = join(folder, basename(inner));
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
    },
    async find({ query }, others) {
      const found = await Promise.all(clonedOf(others).map((workspace) => findIn(workspace, query)));
      return { ok: true, paths: found.flat() };
    },
    async grep({ query }, others) {
      const found = await Promise.all(clonedOf(others).map((workspace) => grepIn(workspace, query)));
      return { ok: true, matches: found.flat() };
    },
    async watch({ paths }, others) {
      const next = new Set(paths);
      for (const path of [...watched.keys()]) if (!next.has(path)) unwatch(path);
      for (const path of next) {
        if (watched.has(path)) continue;
        const real = await resolve(path, others).catch(() => null);
        if (real === null) continue;
        watch(path, real, await currentSha(real));
      }
      return { ok: true };
    },
  };

  return {
    async handle(request) {
      try {
        const others = await readOthers();
        const reply = await (ops[request.op] as (one: EditorFileRequest, others: Others) => Promise<EditorFileReply>)(request, others);
        return reply.ok && others.length > 0 ? { ...reply, others: others.map(({ repo, base: at }): EditorRepository => ({ repo, cloned: at !== null })) } : reply;
      } catch (error) {
        return { ok: false, error: error instanceof Refused ? error.code : isMissing(error) ? "not_found" : "failed" };
      }
    },
    close() {
      for (const path of [...watched.keys()]) unwatch(path);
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

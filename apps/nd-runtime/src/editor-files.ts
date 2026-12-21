import { createHash } from "node:crypto";
import { type Stats, unwatchFile, watchFile } from "node:fs";
import { lstat, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { EDITOR_FILE_LIMITS, type EditorFileEntry, type EditorFileError, type EditorFileEvent, type EditorFileReply, type EditorFileRequest, editorFileRequest, isSecretFile } from "@nd-factory/core/editor-files";
import { type CommandRunner, createCommandRunner } from "./command.ts";

// セッションのエディターのファイルの操作の、コンテナの中の側（docs/nd-factory/detail/session-editor.md の「軽いエディターに替える」の「決めたこと」）。
// nd ランタイムがエディターの接続ごとに docker exec -i で 1 本だけ打ち（session.sh の editor-files）、標準入出力で 1 行 1 つの JSON をやり取りする。
// 要求は `{"id":<番号>, ...EditorFileRequest}`、答えは `{"id":<番号>, ...EditorFileReply}`、変わった知らせは `{...EditorFileEvent}`（id なし）。
// 届く範囲は、パスの実体（リンクをたどった先）がリポジトリの作業場所（メインと .worktrees/）の中にあるものだけで、`.git` の中は出さない。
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

export type EditorFilesDeps = {
  /** 作業場所の根で git を打つ */
  readonly git?: CommandRunner;
  /** 開いているファイルが変わった知らせ */
  readonly emit: (event: EditorFileEvent) => void;
  /** 変わったかを見る間隔（ミリ秒） */
  readonly watchMs?: number;
};

export type EditorFiles = { handle(request: EditorFileRequest): Promise<EditorFileReply>; close(): void };

/** root はリポジトリの作業場所（メインの作業場所で、`.worktrees/` を中に含む） */
export async function createEditorFiles(root: string, deps: EditorFilesDeps): Promise<EditorFiles> {
  const base = await realpath(root);
  const git = deps.git ?? createCommandRunner("git");
  const watchMs = deps.watchMs ?? 1_000;
  const inside = (real: string): boolean => real === base || (real.startsWith(base + sep) && !hasGit(relative(base, real)));
  /** 実体が作業場所の中にあるか確かめ、その実体を返す。無いファイルは、置くフォルダーの実体で確かめる */
  const resolve = async (path: string, mayBeNew = false): Promise<string> => {
    const target = join(base, path);
    if (hasGit(path)) throw new Refused("outside");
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
    if (!inside(real)) throw new Refused("outside");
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

  const entryOf = async (folder: string, name: string, isLink: boolean, isDir: boolean, isFile: boolean): Promise<EditorFileEntry> => {
    if (!isLink) return { name, kind: isDir ? "directory" : isFile ? "file" : "other" };
    try {
      const real = await realpath(join(folder, name));
      if (!inside(real)) return { name, kind: "outside" };
      const info = await stat(real);
      return { name, kind: info.isDirectory() ? "directory" : info.isFile() ? "file" : "other" };
    } catch {
      return { name, kind: "other" };
    }
  };

  const ops: { [K in EditorFileRequest["op"]]: (request: Extract<EditorFileRequest, { op: K }>) => Promise<EditorFileReply> } = {
    async list({ path }) {
      const folder = path === "" ? base : await resolve(path);
      const found = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
        throw isMissing(error) ? new Refused("not_found") : new Refused("invalid");
      });
      const entries = await Promise.all(found.filter((one) => one.name !== ".git").map((one) => entryOf(folder, one.name, one.isSymbolicLink(), one.isDirectory(), one.isFile())));
      return { ok: true, entries: entries.sort((a, b) => Number(b.kind === "directory") - Number(a.kind === "directory") || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) };
    },
    async read({ path }) {
      const real = await resolve(path);
      const info = await stat(real);
      if (!info.isFile()) throw new Refused("invalid");
      if (info.size > EDITOR_FILE_LIMITS.maxFileBytes) throw new Refused("too_large");
      const data = await readFile(real);
      return { ok: true, content: textOf(data), sha256: sha256(data) };
    },
    async write({ path, content, base: expected }) {
      const data = new TextEncoder().encode(content);
      if (data.length > EDITOR_FILE_LIMITS.maxFileBytes) throw new Refused("too_large");
      const real = await resolve(path, true);
      // 読んだときの中身と今の中身が合うときだけ書く。大きさが同じ書き換えも、要約値で見逃さない
      const now = await currentSha(real);
      if (now !== expected) return { ok: false, error: "conflict", sha256: now };
      await writeFile(real, data);
      const sha = sha256(data);
      const one = watched.get(path);
      if (one !== undefined) one.sha = sha;
      return { ok: true, sha256: sha };
    },
    async find({ query }) {
      const result = await git(["-C", base, "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--deduplicate"], { timeoutMs: 30_000 });
      if (result.code !== 0) throw new Refused("failed");
      const needle = query.toLowerCase();
      const paths = result.stdout.split("\0").filter((one) => one !== "" && one.toLowerCase().includes(needle));
      return { ok: true, paths: paths.slice(0, EDITOR_FILE_LIMITS.maxResults) };
    },
    async grep({ query }) {
      // -F で語のまま探し、-I で文字でないファイルを飛ばす。--untracked で、まだ追っていないファイルも .gitignore に従って探す
      const result = await git(["-C", base, "grep", "--untracked", "-z", "-n", "-I", "-i", "-F", "--no-color", "-e", query, "--", "."], { timeoutMs: 30_000 });
      if (result.code === 1) return { ok: true, matches: [] };
      if (result.code !== 0) throw new Refused("failed");
      const matches = [];
      for (const line of result.stdout.split("\n")) {
        const [path, number, ...text] = line.split("\0");
        if (path === undefined || number === undefined || text.length === 0 || isSecretFile(path)) continue;
        matches.push({ path, line: Number(number), text: text.join("\0").slice(0, EDITOR_FILE_LIMITS.maxLineChars) });
        if (matches.length >= EDITOR_FILE_LIMITS.maxResults) break;
      }
      return { ok: true, matches };
    },
    async watch({ paths }) {
      const next = new Set(paths);
      for (const path of [...watched.keys()]) if (!next.has(path)) unwatch(path);
      for (const path of next) {
        if (watched.has(path)) continue;
        const real = await resolve(path).catch(() => null);
        if (real === null) continue;
        const one = {
          real,
          sha: await currentSha(real),
          listener: () => {
            void currentSha(real).then(
              (sha) => {
                if (sha === one.sha || !watched.has(path)) return;
                one.sha = sha;
                deps.emit({ event: "changed", path, sha256: sha });
              },
              () => undefined,
            );
          },
        };
        watched.set(path, one);
        watchFile(real, { interval: watchMs, persistent: false }, one.listener);
      }
      return { ok: true };
    },
  };

  return {
    async handle(request) {
      try {
        return await (ops[request.op] as (one: EditorFileRequest) => Promise<EditorFileReply>)(request);
      } catch (error) {
        return { ok: false, error: error instanceof Refused ? error.code : isMissing(error) ? "not_found" : "failed" };
      }
    },
    close() {
      for (const path of [...watched.keys()]) unwatch(path);
    },
  };
}

/** `editor-files <作業場所>`。標準入力が閉じるまで要求を受け、答えと知らせを標準出力に 1 行ずつ書く */
export async function editorFilesCommand(root: string, input: Readable, output: Writable): Promise<number> {
  const write = (value: object): void => void output.write(`${JSON.stringify(value)}\n`);
  const files = await createEditorFiles(root, { emit: write });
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

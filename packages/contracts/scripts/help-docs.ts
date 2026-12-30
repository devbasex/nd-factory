import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HELP_PAGE_PATH, HELP_PATH, type HelpCatalog, helpCatalog, helpKey, type HelpPage, helpPage } from "../src/help.ts";

// ヘルプの目次と本文を読む部品（docs/nd-factory/help.md の「文書の出し方」）。フロントの組み立てと CI の検査が使う

export type HelpData = { catalog: HelpCatalog; page: HelpPage };
/** `bodies` は、文書の id から本文の Markdown を引く */
export type HelpContents = HelpData & { bodies: Record<string, string> };

/** 固定したコミットの中身。`files` はすべてのファイルのパス、`read` は 1 つの本文、`bytes` は画像などの 1 つのファイル。`prefetch` は、まだ無い中身を 1 回の通信でまとめて取る */
export type PinnedRepository = { prefetch: (paths: string[]) => void; files: () => string[]; read: (path: string) => string; bytes: (path: string) => Buffer };

/** 取ったものを使い回す置き場（リポジトリの根からの相対） */
export const HELP_CACHE = "node_modules/.cache/nd-help";

export function readHelpData(root: string): HelpData {
  const json = (path: string): unknown => JSON.parse(readFileSync(join(root, path), "utf8"));
  return { catalog: helpCatalog.parse(json(HELP_PATH)), page: helpPage.parse(json(HELP_PAGE_PATH)) };
}

/**
 * 固定したコミットを `root` の node_modules/.cache に取り、使い回す。初めはファイルの一覧だけを取り、本文は読むときに Git が取る。
 * 取れなければ投げる
 */
export function pinnedRepository(root: string, { repository, commit }: HelpPage["source"], url = `https://github.com/${repository}`): PinnedRepository {
  const runWith = (dir: string, input: string, ...args: string[]): Buffer => {
    try {
      return execFileSync("git", ["--git-dir", dir, "-c", "gc.auto=0", ...args], {
        maxBuffer: 64 * 1024 * 1024,
        input,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
    } catch (cause) {
      throw new Error(`ヘルプに載せる ${repository} の文書を取れない（${commit}、git ${args[0]}）`, { cause });
    }
  };
  const run = (dir: string, ...args: string[]): Buffer => runWith(dir, "", ...args);
  const git = (dir: string, ...args: string[]): string => run(dir, ...args).toString("utf8");
  const cache = join(root, HELP_CACHE);
  const kept = join(cache, commit);
  if (!existsSync(kept)) {
    mkdirSync(cache, { recursive: true });
    // 途中で止まった取得と、並んで動くほかの組み立ての取りかけを使わないよう、取り終えてから名前を変える
    const work = mkdtempSync(join(cache, "fetch-"));
    try {
      git(work, "init", "-q", "--bare");
      git(work, "remote", "add", "origin", url);
      git(work, "fetch", "-q", "--depth", "1", "--no-tags", "--filter=blob:none", "origin", commit);
      try {
        renameSync(work, kept);
      } catch (error) {
        // 並んで動くほかの組み立てが先に置いた
        if (!existsSync(kept)) throw error;
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return {
    // 1 本ずつ読むと、Git が本数の分だけ通信する
    prefetch: (paths) => {
      if (paths.length === 0) return;
      const missing = new Set(git(kept, "rev-list", "--objects", "--missing=print", commit).split("\n").filter((line) => line.startsWith("?")).map((line) => line.slice(1)));
      const wanted = git(kept, "ls-tree", "-r", "-z", "--format=%(objectname)", commit, "--", ...paths).split("\0").filter((id) => missing.has(id));
      if (wanted.length > 0) runWith(kept, `${wanted.join("\n")}\n`, "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--filter=blob:none", "--stdin", "origin");
    },
    files: () => git(kept, "ls-tree", "-r", "-z", "--name-only", commit).split("\0").filter((path) => path !== ""),
    read: (path) => git(kept, "show", `${commit}:${path}`),
    bytes: (path) => run(kept, "show", `${commit}:${path}`),
  };
}

/** 目次と、目次にある文書の本文。1 本でも読めなければ投げ、欠けたものを返さない */
export function readHelp(root: string, url?: string): HelpContents {
  const { catalog, page } = readHelpData(root);
  const ids = new Map(page.documents.map((document) => [helpKey(document), document.id]));
  const pinned = pinnedRepository(root, page.source, url);
  pinned.prefetch(catalog.documents.flatMap((document) => ("external" in document || document.repository !== page.source.repository ? [] : [document.path])));
  const bodies = catalog.documents.flatMap((document) => {
    if ("external" in document) return [];
    const id = ids.get(helpKey(document));
    if (id === undefined) throw new Error(`${HELP_PAGE_PATH} に ${document.path} の値が無い`);
    if (document.repository !== undefined && document.repository !== page.source.repository) throw new Error(`${document.repository} の版が ${HELP_PAGE_PATH} に無い`);
    return [[id, document.repository === undefined ? readFileSync(join(root, document.path), "utf8") : pinned.read(document.path)] as const];
  });
  return { catalog, page, bodies: Object.fromEntries(bodies) };
}

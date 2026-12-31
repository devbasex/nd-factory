import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { type DocumentTarget, documentTargetOf, documentUrl } from "@nd-factory/contracts/relay-rules";
import { ASK_URL_MAX, type RelayEvidence } from "@nd-factory/contracts/rows/decisions";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import { type CommitPlace, commitPlaceReader, type FilePlace, filePlacesReader } from "./relay-absent-files.ts";
import { type Content, contentReader, type Git, UNAVAILABLE } from "./relay-contents.ts";
import type { Io } from "./io.ts";
import { clonePathOf, readSessionProject } from "./session-project.ts";
import { trackerOfProject } from "./session-queues.ts";
import { sharedMockRef } from "./shared-documents.ts";

// 取り次ぎの資料の読む資料を、GitHub で開くリンクにする（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#1488）。中身は relay-contents.ts が実物から取る（#1506）。
// URL は ref から作る。ファイルとコミットは、セッションのコンテナの中のクローンで実在を確かめ、確かめたコミットの SHA で指す。
// 既定のブランチに無いファイル（組み立てて作るファイルなど）は、人が開いても読めないので断る

/** 書かれた読む資料 1 件 */
export type DocumentInput = { readonly kind: string; readonly ref: string; readonly title: string; readonly note: string };

/** 読む資料の指す先を確かめるもの */
export type DocumentResolver = {
  /** owner/name を省いた ref が指すメインリポジトリ。分からなければ null */
  readonly primary: string | null;
  /** ファイルかコミットが、そのリポジトリのクローンにあるか。あれば指すコミットの 40 桁の SHA、無ければ直し方の文 */
  readonly commitOf: (repo: string, target: Exclude<DocumentTarget, { kind: "issue" }>) => Promise<{ readonly sha: string } | { readonly problem: string }>;
  /** 指す先の中身。sha は commitOf が確かめたコミット（Issue と PR は null）。取れなければ unavailable、見せる中身が無ければ直し方の文。管理先が Redmine のリポジトリの、PR と確かめられない番号は null（GitHub へリンクしない） */
  readonly contentOf: (repo: string, target: DocumentTarget, sha: string | null) => Promise<Content | { readonly problem: string } | null>;
  /** 元の依頼のファイル（paths）が今どこにあるか。cited は、書き直しが指すそのリポジトリの PR かもしれない番号（#3905） */
  readonly placesOf: (repo: string, paths: readonly string[], cited: readonly number[]) => Promise<ReadonlyMap<string, FilePlace>>;
  /** 元の依頼のコミットが、読む資料として指せるか（#3919） */
  readonly commitPlaceOf: (repo: string, sha: string) => Promise<CommitPlace>;
  /** モックの共有文書の URL が指すもの（`<プロジェクトの ID>/<文書の ID>`）。指せなければ直し方の文（#1698） */
  readonly mockOf: (url: string) => Promise<{ readonly ref: string } | { readonly problem: string }>;
};

const REF_FORMS: Readonly<Record<string, string>> = {
  issue: "owner/name#番号[:節の見出し] か #番号[:節の見出し]",
  commit: "owner/name@<SHA> か <SHA>",
  file: "owner/name:<パス>[:行[-行]] か <パス>[:行[-行]]",
};

const SHA_LINE = /^[0-9a-f]{40}$/;

const gitOf =
  (run: CommandRunner): Git =>
  async (dir, args) => {
    const result = await run(["-C", dir, ...args], { timeoutMs: 10_000 }).catch(() => null);
    return result?.code === 0 ? result.stdout : null;
  };

/** コミットの 40 桁の SHA。無ければ null */
const shaOf = async (git: Git, dir: string, rev: string): Promise<string | null> => {
  const sha = (await git(dir, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]))?.trim();
  return sha !== undefined && SHA_LINE.test(sha) ? sha : null;
};

/**
 * セッションのリポジトリのクローンで確かめるもの。cloneOf はリポジトリのクローンの場所（既定は /work/<名前>）。
 * セッションに無いリポジトリのファイルとコミットは、確かめられないので断る
 */
export function documentResolver(repositories: readonly { readonly github_repo: string; readonly primary: boolean }[], mockOf: DocumentResolver["mockOf"], deps: { cloneOf?: (repo: string) => string; gh?: CommandRunner; clock?: Clock } = {}): DocumentResolver {
  const git = gitOf(createCommandRunner("git"));
  const cloneOf = deps.cloneOf ?? clonePathOf;
  const known = (repo: string): string | undefined => repositories.find((r) => r.github_repo.toLowerCase() === repo.toLowerCase())?.github_repo;
  // 設定の読み方は、セッションのキューと同じ。セッションに無いリポジトリはクローンが無く、GitHub とみなす。写しが無く、リポジトリの一覧が分からないときは、書かれた名前のクローンを見る
  const isRedmine = async (repo: string): Promise<boolean> => {
    const own = repositories.length === 0 ? repo : known(repo);
    if (own === undefined) return false;
    return trackerOfProject(await readFile(join(cloneOf(own), ".ndf", "project.json"), "utf8").catch(() => "")) !== null;
  };
  const gh = deps.gh ?? createCommandRunner("gh");
  const placesOf = filePlacesReader({ git: createCommandRunner("git"), gh });
  const commitPlaceOf = commitPlaceReader(createCommandRunner("git"));
  return {
    mockOf,
    // 一覧に無いリポジトリはクローンが無く、確かめようがない。一覧そのものを読めていなければ、登録していないとは言い切らず、確かめられないとする（#3912）
    placesOf: async (repo, paths, cited) => {
      if (known(repo) !== undefined) return await placesOf(cloneOf(repo), repo, paths, cited);
      return new Map(repositories.length === 0 ? [] : paths.map((path) => [path, { kind: "unregistered" }]));
    },
    commitPlaceOf: async (repo, sha) => {
      if (known(repo) !== undefined) return await commitPlaceOf(cloneOf(repo), sha);
      return repositories.length === 0 ? "unknown" : "unregistered";
    },
    primary: repositories.find((r) => r.primary)?.github_repo ?? null,
    contentOf: contentReader({ git, gh, clock: deps.clock ?? createClock(), cloneOf, isRedmine }),
    commitOf: async (repo, target) => {
      if (known(repo) === undefined) {
        const removal = repositories.length > 0 ? "。元の依頼の資料なら、evidence から外してください（確かめられなかったことは仕組みが書き足します）" : "";
        return { problem: `${repo} はこのセッションのリポジトリでないので、あるかを確かめられません。このセッションのリポジトリを指すか、Issue か PR を指してください${removal}` };
      }
      const dir = cloneOf(repo);
      if (target.kind === "commit") {
        const sha = await shaOf(git, dir, target.sha);
        return sha === null ? { problem: `コミット ${target.sha} は ${repo} にありません。push 済みのコミットを指してください。元の依頼の資料なら、evidence から外してください（見つからなかったことは仕組みが書き足します）` } : { sha };
      }
      const head = (await shaOf(git, dir, "origin/HEAD")) ?? (await shaOf(git, dir, "HEAD"));
      if (head === null) return { problem: `${repo} のクローン（${dir}）のコミットを読めません` };
      const found = await git(dir, ["cat-file", "-e", `${head}:${target.path}`]);
      return found === null ? { problem: `${target.path} は ${repo} の既定のブランチ（${head.slice(0, 7)}）にありません。実在するファイルを指すか、そのファイルを持つ PR を指してください。元の依頼の資料で、開いている PR のどれにも無ければ、evidence から外してください（指せなかったことは仕組みが書き足します）` } : { sha: head };
    },
  };
}

/** コンテナに置かれたプロジェクトの設定の写しから、確かめるものを作る。写しが無ければ、リポジトリを知らないもの */
export async function sessionDocumentResolver(io: Io): Promise<DocumentResolver> {
  return documentResolver((await readSessionProject())?.repositories ?? [], async (url) => await sharedMockRef(url, io));
}

/** 読む資料 1 件を、リンクと中身を持つ形にする。できなければ、場所と直し方の 1 行 */
async function documentOf(e: DocumentInput, index: number, resolver: DocumentResolver): Promise<RelayEvidence | string> {
  const where = `evidence[${String(index)}].ref`;
  if (e.kind === "mock") {
    const mock = await resolver.mockOf(e.ref);
    return "problem" in mock ? `${where}: ${mock.problem}` : { kind: "mock", ref: mock.ref, title: e.title, command: null, note: e.note, url: null, excerpt: "", clipped: false, redacted: false };
  }
  const target = documentTargetOf(e.kind, e.ref);
  if (target === null) return `${where}: ${e.ref} を読めません。${e.kind} は ${REF_FORMS[e.kind] ?? "決まった形"} で書いてください`;
  const repo = target.repo ?? resolver.primary;
  if (repo === null) return `${where}: メインリポジトリが分からないので、owner/name を付けてください`;
  let sha: string | null = null;
  if (target.kind !== "issue") {
    const found = await resolver.commitOf(repo, target);
    if ("problem" in found) return `${where}: ${found.problem}`;
    sha = found.sha;
  }
  const url = documentUrl(target, repo, sha);
  const content = await resolver.contentOf(repo, target, sha);
  // 上限を超えるリンクは、切ると別の所を指すので載せない。断ると、長いパスのファイルは指しても外しても断られる（#3919）
  if (content !== null && "problem" in content) return `${where}: ${content.problem}`;
  return { kind: target.kind, ref: e.ref, title: e.title, command: null, note: e.note, url: content === null || url.length > ASK_URL_MAX ? null : url, ...(content ?? UNAVAILABLE) };
}

/** 読む資料を、書かれた順のまま、リンクと中身を持つ形にする。どれかができなければ、できないものごとの 1 行 */
export async function documentsOf(evidence: readonly DocumentInput[], resolver: DocumentResolver): Promise<{ readonly documents: RelayEvidence[] } | { readonly problems: string[] }> {
  const done = await Promise.all(evidence.map((e, i) => documentOf(e, i, resolver)));
  const problems = done.filter((d): d is string => typeof d === "string");
  return problems.length === 0 ? { documents: done.filter((d): d is RelayEvidence => typeof d !== "string") } : { problems };
}

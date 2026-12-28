import type { LocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { createContext } from "react";
import { type Redmine, type RefPart, refParts, type RefRepo } from "../../ui/github-ref.tsx";
import { sameRepository } from "./session-place.ts";

// 会話の文の中の番号と `ファイル名:行` を、GitHub へのリンクにする（#624・#1969）。番号の見つけ方と行き先は github-ref.tsx が決め、ここはファイルだけを見つける。
// 番号はセッションの主リポジトリを、ファイルは Claude が今いるリポジトリ（セッションの状態）のそのコミットを指す。
// コミットが分からなければ、ファイルをリンクにしない。URL は Markdown の解析が見つけ、行き先の決まり（resolveLink）が https: だけを通す

/** redmine は、リポジトリの管理先が Redmine のときの値。GitHub と、管理先を送らない前の nd ランタイムでは null */
export type SessionRepo = { repository: string; commit: string | null; redmine: Redmine | null };

// 持ち主の付いた名前だけを受ける。名前だけ（`web`）では、どの持ち主のリポジトリかが決まらない
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const COMMIT = /^[0-9a-f]{7,40}$/;

/** セッションの状態から、リンクに使うリポジトリとコミットを取る。持ち主の付いた名前が無ければ null */
export function sessionRepoOf(status: LocalSessionStatus | null | undefined): SessionRepo | null {
  const repository = status?.workspace?.repository;
  if (repository === undefined || !REPOSITORY.test(repository) || repository.endsWith("/.") || repository.endsWith("/..")) return null;
  const commit = status?.workspace?.commit;
  return { repository, commit: commit !== undefined && COMMIT.test(commit) ? commit : null, redmine: status?.workspace?.tracker ?? null };
}

/**
 * 会話の裸の `#番号` が指す、セッションの主リポジトリ。main はセッションのコンテナの主リポジトリで、コンテナが無ければ null。
 * セッションの状態は Claude の今のフォルダーのリポジトリなので、主リポジトリと違う間は、先に見た主リポジトリの値（before）を使い、それも無ければ
 * 管理先が分からないので null にする
 */
export function mainRepoOf(status: LocalSessionStatus | null | undefined, main: string | null, before: SessionRepo | null): SessionRepo | null {
  const now = sessionRepoOf(status);
  if (main === null || sameRepository(now?.repository, main)) return now;
  return sameRepository(before?.repository, main) ? before : null;
}

// 会話のページが渡す、Claude が今いるリポジトリ。`ファイル名:行` の行き先に使う。読むだけの所と、分からないときは null
export const SessionRepoContext = createContext<SessionRepo | null>(null);

// `ファイル名:行`：拡張子のあるパス。前がパスやスキームの字でない（URL の一部を外す）。行の範囲（`:3-5`）も受ける
const FILE_PATTERN = /(?<![\w./:@-])((?:[\w.-]+\/)*[\w.-]*\w\.[A-Za-z0-9]{1,10}):(\d{1,7})(?:-(\d{1,7}))?(?![\w:])/g;

const pathUrl = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/** ファイルのリンクの 1 つ。file は、エディターのパネルで開くファイルと行 */
export type FileLinkPart = { text: string; url: string; file: { path: string; line: number } };

function fileOf(match: RegExpExecArray, repo: SessionRepo): FileLinkPart | null {
  const [text, path, line, end] = match;
  if (path === undefined || line === undefined || repo.commit === null) return null;
  // 上の階層を指すパスは、リポジトリの中のファイルと決まらない
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  const url = `https://github.com/${repo.repository}/blob/${repo.commit}/${pathUrl(path)}#L${line}${end === undefined ? "" : `-L${end}`}`;
  return { text, url, file: { path, line: Number(line) } };
}

/** 文を、ただの文字と、番号の参照（refs の決まり）と、`ファイル名:行` のリンク（files のリポジトリ。null なら見つけない）の並びに分ける */
export function linkParts(text: string, refs: RefRepo, files: SessionRepo | null): (RefPart | FileLinkPart)[] {
  const parts = refParts(text, refs.repo, refs.redmine, refs.repositories);
  return files === null ? parts : parts.flatMap<RefPart | FileLinkPart>((part) => (typeof part === "string" ? fileLinks(part, files) : [part]));
}

function fileLinks(text: string, repo: SessionRepo): (string | FileLinkPart)[] {
  const parts: (string | FileLinkPart)[] = [];
  let last = 0;
  for (const match of text.matchAll(FILE_PATTERN)) {
    const part = fileOf(match, repo);
    if (part === null) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(part);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

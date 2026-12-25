import type { LocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { createContext } from "react";
import type { AutoLinkPart } from "../../ui/document-body.tsx";
import { type Redmine, refParts, refUrl } from "../../ui/github-ref.tsx";

// 質問のカードと直前の本文の中の `#番号` と `ファイル名:行` を、セッションのリポジトリの GitHub へのリンクにする（#624）。
// `#番号` はそのリポジトリの Issue、ファイルはそのコミットを指す。リポジトリが分からなければ、どちらもリンクにしない。
// チケットの管理先が Redmine なら、裸の `#番号` はリンクにせず、`#R番号` などと `owner/name#番号` を github-ref.tsx と同じ決まりでリンクにする（#2359）。
// コミットが分からなければ、ファイルだけをリンクにしない。URL は Markdown の解析が見つけ、行き先の決まり（resolveLink）が https: だけを通す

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

// 会話のページが渡す、そのセッションのリポジトリ。読むだけの所と、分からないときは null
export const SessionRepoContext = createContext<SessionRepo | null>(null);

// `#番号`：前が語の字・`&`・`#`・`/` でなく、後ろが語の字でない（`C#`・`&#123;`・`#12a`・`a/#1` を外す）
// `ファイル名:行`：拡張子のあるパス。前がパスやスキームの字でない（URL の一部を外す）。行の範囲（`:3-5`）も受ける
const PATTERN = /(?<![\w&#/])#(\d{1,9})(?!\w)|(?<![\w./:@-])((?:[\w.-]+\/)*[\w.-]*\w\.[A-Za-z0-9]{1,10}):(\d{1,7})(?:-(\d{1,7}))?(?![\w:])/g;

const pathUrl = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

/** リンクの 1 つ。ファイルのリンクは、エディターのパネルで開くファイルと行（file）も持つ */
export type SessionLinkPart = Exclude<AutoLinkPart, string> & { file?: { path: string; line: number } };

function partOf(match: RegExpExecArray, repo: SessionRepo): SessionLinkPart | null {
  const [text, issue, path, line, end] = match;
  const base = `https://github.com/${repo.repository}`;
  if (issue !== undefined) return Number(issue) > 0 && repo.redmine === null ? { text, url: `${base}/issues/${issue}` } : null;
  if (path === undefined || line === undefined || repo.commit === null) return null;
  // 上の階層を指すパスは、リポジトリの中のファイルと決まらない
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  return { text, url: `${base}/blob/${repo.commit}/${pathUrl(path)}#L${line}${end === undefined ? "" : `-L${end}`}`, file: { path, line: Number(line) } };
}

/** 文を、ただの文字とリンクの並びに分ける。リポジトリが分からなければ、文をそのまま 1 つで返す */
export function linkParts(text: string, repo: SessionRepo | null): (string | SessionLinkPart)[] {
  if (repo === null) return [text];
  if (repo.redmine === null) return ownLinks(text, repo);
  return refParts(text, repo.repository, repo.redmine).flatMap((part) => {
    if (typeof part === "string") return ownLinks(part, repo);
    const url = refUrl(part);
    return [url === null ? part.text : { text: part.text, url }];
  });
}

/** 文の `#番号`（管理先が GitHub のときだけ）と `ファイル名:行` を、セッションのリポジトリへのリンクにする */
function ownLinks(text: string, repo: SessionRepo): (string | SessionLinkPart)[] {
  const parts: (string | SessionLinkPart)[] = [];
  let last = 0;
  for (const match of text.matchAll(PATTERN)) {
    const part = partOf(match, repo);
    if (part === null) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(part);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

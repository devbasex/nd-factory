import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { type HandoverTexts, MVV_ISSUE_REF, MVV_PREREQUISITE } from "@nd-factory/contracts/rows/local";
import { secretShapeIn } from "./redact.ts";

// 既存のプロジェクトへ渡す前の検査（docs/nd-factory/mission-work.md の「渡す前に人が読む」）。フロントと API の両方が使うので node: の組み込みを読まない。
// 機械で見つけられるのは形だけである。見つけたものは、渡せないもの（blocked）と、並べて見せて人が決めるもの（review）に分ける

/** 仕事のリポジトリについて、渡す文に書いてはいけないもの。paths はテーマの theme.md・フォルダ・文書のパス（フロントだけが知る。API は空で呼ぶ） */
export type HandoverContext = { readonly workRepository: string; readonly paths: readonly string[] };

/** 見つけたもの。text は見つけた所の文字（秘密の形では空にし、値を出さない）。at は何件目の文か（-1 は方針の見直しの Issue） */
export type HandoverFinding = {
  readonly kind: "work_repository" | "work_url" | "theme_id" | "path" | "secret" | "repository_name" | "amount" | "ratio" | "email" | "honorific";
  readonly at: number;
  readonly text: string;
};

export type HandoverFindings = { readonly blocked: readonly HandoverFinding[]; readonly review: readonly HandoverFinding[] };

/** 正規表現の中で、文字どおりに当てる形 */
export const escapeRegExp = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 人が決めるものの形。渡す文書の検査（development/document-check.ts）も使う。金額は通貨の記号か単位が付いた数、割合は % と割、敬称は名前の後ろの語（日本語）と前の語（英語）
export const REVIEW: readonly { readonly kind: HandoverFinding["kind"]; readonly pattern: RegExp }[] = [
  { kind: "amount", pattern: /(?:[¥￥$€£]\s?\d[\d,.]*(?:\s?[kKmMbB万億千])?|\d[\d,.]*\s?(?:[万億千]?円|ドル|ユーロ|USD|JPY|EUR))/gu },
  { kind: "ratio", pattern: /\d+(?:\.\d+)?\s?(?:%|％|パーセント|割)/gu },
  { kind: "email", pattern: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gu },
  { kind: "honorific", pattern: /(?:[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}A-Za-z]{1,12}(?:さん|様|さま|氏|くん|君|ちゃん|先生|殿|部長|課長|社長|係長|主任)|\b(?:Mr|Mrs|Ms|Dr)\.?\s+[A-Z][a-z]+)/gu },
];

/** 敬称と同じ字を含む、名前でない語 */
const NOT_HONORIFIC = /仕様|同様|多様|模様|一様|様々|様子|様式|様相|様態|氏名|お客様|お客さん|皆様|皆さん|たくさん|ちゃんと/gu;

/** 敬称の付いた名前を探す文。名前でない語を空白に替える。渡す文書の検査も使う */
export const honorificTextOf = (text: string): string => text.replace(NOT_HONORIFIC, " ");

const matches = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map((m) => m[0]);

const textsOf = ({ issues, mvv }: HandoverTexts): { readonly at: number; readonly text: string }[] => [
  ...(mvv === null ? [] : [{ at: -1, text: `${mvv.title}\n${mvv.body}` }]),
  ...issues.map(({ title, body }, at) => ({ at, text: `${title}\n${body}` })),
];

/** 渡す文の中の、仕事のリポジトリとテーマの手掛かり・秘密の形・人が決めるもの */
export function handoverFindings(texts: HandoverTexts, { workRepository, paths }: HandoverContext): HandoverFindings {
  const [owner = "", name = ""] = workRepository.split("/");
  const full = new RegExp(`(?<![\\w.-])${escapeRegExp(owner)}/${escapeRegExp(name)}(?![\\w.-])`, "giu");
  const url = new RegExp(`github\\.com[/:]${escapeRegExp(owner)}/${escapeRegExp(name)}(?![\\w.-])`, "giu");
  const bare = new RegExp(`(?<![\\w.-])${escapeRegExp(name)}(?![\\w.-])`, "giu");
  const theme = /thm_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
  // 1 段だけのフォルダの名前はふつうの語と重なるので、区切りの付いた形（support/）だけを探す
  const shownPaths = [...new Set(paths.filter((p) => p !== "" && p !== ".").flatMap((p) => (p.includes("/") ? [p] : [`${p}/`])))];
  const blocked: HandoverFinding[] = [];
  const review: HandoverFinding[] = [];
  for (const { at, text } of textsOf(texts)) {
    const urls = matches(text, url);
    blocked.push(...urls.map((m) => ({ kind: "work_url" as const, at, text: m })));
    const withoutUrls = text.replace(url, "");
    blocked.push(...matches(withoutUrls, full).map((m) => ({ kind: "work_repository" as const, at, text: m })));
    blocked.push(...matches(text, theme).map((m) => ({ kind: "theme_id" as const, at, text: m })));
    blocked.push(...shownPaths.filter((p) => text.includes(p)).map((p) => ({ kind: "path" as const, at, text: p })));
    if (secretShapeIn(text) !== null) blocked.push({ kind: "secret", at, text: "" });
    // リポジトリの名前だけ（owner の無い形）は、ふつうの語と重なりうるので人が決める
    if (name !== "") review.push(...matches(withoutUrls.replace(full, ""), bare).map((m) => ({ kind: "repository_name" as const, at, text: m })));
    for (const { kind, pattern } of REVIEW) review.push(...matches(kind === "honorific" ? honorificTextOf(text) : text, pattern).map((m) => ({ kind, at, text: m })));
  }
  return { blocked, review };
}

/** 方針の見直しを頼むなら、ほかの Issue の本文が前提の行で終わる。頼まないなら、どの本文にも番号の置き場が無い */
export function hasMvvPrerequisite({ issues, mvv }: HandoverTexts): boolean {
  const refs = (body: string): number => body.split(MVV_ISSUE_REF).length - 1;
  if (mvv !== null) return refs(mvv.body) === 0 && issues.every((issue) => issue.body.endsWith(MVV_PREREQUISITE) && refs(issue.body) === 1);
  return issues.every((issue) => refs(issue.body) === 0);
}

/** 人が「読みました」に印を付けたときの、送信先・公開の範囲・文の要約値（SHA-256 の 16 進）。1 文字でも違えば違う値になる */
export function handoverDigest(read: { readonly repository: string; readonly private: boolean; readonly texts: HandoverTexts }): string {
  const { issues, mvv } = read.texts;
  const canonical = JSON.stringify([read.repository.toLowerCase(), read.private, mvv === null ? null : [mvv.title, mvv.body], issues.map((i) => [i.title, i.body])]);
  return bytesToHex(sha256(utf8ToBytes(canonical)));
}

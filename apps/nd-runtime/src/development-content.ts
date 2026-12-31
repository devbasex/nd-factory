import { type DevelopmentConfirmationCard, developmentConfirmationCard } from "@nd-factory/contracts/development/confirmation";
import { DEVELOPMENTS_FOLDER } from "@nd-factory/contracts/development/record";
import { REDACTED } from "@nd-factory/contracts/secret-shapes";
import { contentDigest, type HandedFile } from "@nd-factory/core/development/content-digest";
import { checkDevelopmentDocuments, type DocumentCheckContext } from "@nd-factory/core/development/document-check";
import type { FolderFile } from "./development-records.ts";

// 移行の記録のフォルダにある、渡すものの読み方と、本人に見せる前の検査（docs/nd-factory/detail/development-start.md の「渡す文書の検査」）。
// 読むのは ndf-home の既定のブランチのコミットだけで、作業場所のファイルと会話の文は読まない

const DOCUMENTS = "files/docs/";
const ISSUE = /^issues\/([1-9]\d*)\.md$/;
const MESSAGE = "message.md";
const WITHHELD = "withheld.md";
/** 順のある別々の作業が決まっているときに分けてよい Issue の数 */
const ISSUES_MAX = 5;
/** 始めの依頼に足す文の長さ。決まった文と合わせて、最初の文の上限（4,000 文字）に収める */
const MESSAGE_MAX = 3_000;
/** Issue の文の中で、先に要る Issue を指す書き方。作るときに番号に替える */
const ISSUE_REFERENCE = /(?<![\w/])issues\/([1-9]\d*)\.md\b/gu;

const numberOf = (path: string): number => Number(ISSUE.exec(path)?.[1]);
const textOf = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

export type Handed = {
  /** 渡すものの全部。パスは移行の記録のフォルダからの相対 */
  readonly files: readonly HandedFile[];
  readonly digest: string;
  /** 新しいリポジトリに入れる文書。パスは文書を入れるフォルダからの相対 */
  readonly documents: readonly HandedFile[];
  /** Issue の文のパス。作る順 */
  readonly issues: readonly string[];
  readonly message: string | null;
  /** 渡すものでも記録でもないか、ふつうのファイルでないもの */
  readonly strays: readonly string[];
  readonly hasWithheld: boolean;
};

export function handedOf(folder: readonly FolderFile[]): Handed {
  const isHanded = (path: string): boolean => path.startsWith(DOCUMENTS) || ISSUE.test(path) || path === MESSAGE;
  const files = folder.flatMap(({ path, bytes }) => (bytes !== null && isHanded(path) ? [{ path, bytes }] : []));
  const message = files.find(({ path }) => path === MESSAGE);
  return {
    files,
    digest: contentDigest(files),
    documents: files.flatMap(({ path, bytes }) => (path.startsWith(DOCUMENTS) ? [{ path: path.slice(DOCUMENTS.length), bytes }] : [])),
    issues: files.map(({ path }) => path).filter((path) => ISSUE.test(path)).sort((a, b) => numberOf(a) - numberOf(b)),
    message: message === undefined ? null : textOf(message.bytes).trim() || null,
    strays: folder.filter(({ path, bytes }) => bytes === null || !(isHanded(path) || path === WITHHELD)).map(({ path }) => path),
    hasWithheld: folder.some(({ path, bytes }) => path === WITHHELD && bytes !== null),
  };
}

const fileText = ({ files }: Handed, wanted: string): string => {
  const found = files.find(({ path }) => path === wanted);
  return found === undefined ? "" : textOf(found.bytes);
};
export const requirementsOf = (handed: Handed): string => fileText(handed, `${DOCUMENTS}requirements.md`);

/** Issue の題（最初の見出し）と本文。形が違えば null */
function issueParts(handed: Handed, path: string): { readonly title: string; readonly body: string } | null {
  const [, title = "", body = ""] = /^\s*#[ \t]+([^\r\n]+)(?:\r?\n([\s\S]*))?$/u.exec(fileText(handed, path)) ?? [];
  return title.trim() === "" || body.trim() === "" ? null : { title: title.trim(), body: body.trim() };
}

/** 文の中の、ほかの Issue の文のパスを、作った Issue の番号に替える */
export function issueOf(handed: Handed, path: string, numbers: ReadonlyMap<string, number>): { readonly title: string; readonly body: string } {
  const parts = issueParts(handed, path);
  if (parts === null) throw new Error(`${path} の形が違う`);
  const numbered = (text: string): string => text.replace(ISSUE_REFERENCE, (written) => (numbers.has(written) ? `#${numbers.get(written)}` : written));
  return { title: numbered(parts.title), body: numbered(parts.body) };
}

/** 渡せない所。path は移行の記録のフォルダからの相対 */
type Problem = { readonly kind: string; readonly path: string; readonly line: number | null; readonly heading?: string };
export type Checked = { readonly blocked: readonly Problem[]; readonly findings: DevelopmentConfirmationCard["findings"] };

const at = (kind: string, path: string): Problem => ({ kind, path, line: null });

function issueProblems(handed: Handed): Problem[] {
  const { issues } = handed;
  if (issues.length === 0) return [at("issue_missing", "issues/1.md")];
  if (issues.length > ISSUES_MAX) return [at("too_many_issues", issues[ISSUES_MAX]!)];
  return issues.flatMap((path, i) => {
    if (issueParts(handed, path) === null) return [at("issue_form", path)];
    const wanted = [...fileText(handed, path).matchAll(ISSUE_REFERENCE)].map(([written]) => written);
    const before = issues.slice(0, i);
    // 分けてよいのは順のある作業だけなので、2 件目からは、先に要る Issue を必ず書く
    return wanted.some((written) => !before.includes(written)) || (i > 0 && wanted.length === 0) ? [at("issue_order", path)] : [];
  });
}

/** 渡すものの全部を検査する。文書のほかの文も、同じ文字の決まりで見る */
export function checkHanded(handed: Handed, context: DocumentCheckContext): Checked {
  // 文書のパスは、文書を入れるフォルダからの相対で渡す。ほかの文は、そのフォルダの外にあるとする
  const outside = "../";
  const given = [...handed.documents, ...handed.files.filter(({ path }) => !path.startsWith(DOCUMENTS)).map(({ path, bytes }) => ({ path: `${outside}${path}`, bytes }))];
  const found = checkDevelopmentDocuments(given, context);
  const placed = <T extends { readonly path: string }>(place: T): T => ({ ...place, path: place.path.startsWith(outside) ? place.path.slice(outside.length) : place.path === REDACTED ? REDACTED : `${DOCUMENTS}${place.path}` });
  const review = found.review.map(placed);
  const secrets = context.secrets.map((value) => value.trim()).filter((value) => value !== "");
  const shown = (path: string): string => (secrets.some((value) => path.includes(value)) ? REDACTED : path);
  return {
    blocked: [
      ...handed.strays.map((path) => at("unexpected_file", shown(path))),
      ...(handed.hasWithheld ? [] : [at("withheld_missing", WITHHELD)]),
      ...issueProblems(handed),
      ...((handed.message?.length ?? 0) > MESSAGE_MAX ? [at("message_too_long", MESSAGE)] : []),
      ...found.blocked.map(placed),
      // 名前にシークレットの値の一部があるファイルは、場所を伏せずには示せないので、名前を変えてもらう
      ...review.filter(({ path }) => path === REDACTED),
    ],
    findings: review.filter(({ path }) => path !== REDACTED).map(({ path, line }) => ({ path, line })),
  };
}

/** 確認のカード。形が合わなければ投げる */
export const cardOf = (handed: Handed, source: DevelopmentConfirmationCard["source"], destination: DevelopmentConfirmationCard["destination"], findings: Checked["findings"]): DevelopmentConfirmationCard =>
  developmentConfirmationCard.parse({
    card: "development_confirmation",
    source: { ...source, folder: `${DEVELOPMENTS_FOLDER}/${source.folder}` },
    destination,
    files: handed.files.map(({ path }) => path),
    findings,
  });

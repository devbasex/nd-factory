import { DEVELOPMENT_DOCUMENTS, type DocumentHeading, DRAFT_STATUS } from "@nd-factory/contracts/development/documents";
import { DOCUMENT_MAX_BYTES } from "@nd-factory/contracts/document-outline";
import { imageTypeOf } from "@nd-factory/contracts/image-type";
import { isSameRepository } from "@nd-factory/contracts/ndf-home";
import { IMAGE_MAX_BYTES } from "@nd-factory/contracts/operations";
import { shortSessionId } from "@nd-factory/contracts/rows/local";
import { REDACTED } from "@nd-factory/contracts/secret-shapes";
import { CONVERSATION_LANGUAGES, type ConversationLanguage } from "@nd-factory/contracts/values";
import { decodeEntities, formatOf, frontMatterOf, sectionOf } from "../document-title.ts";
import { escapeRegExp, REVIEW } from "../handover-check.ts";
import { secretShapeIn } from "../redact.ts";

// 渡す文書を本人に見せる前の検査（issues/3476/design.md の「渡し方の 3 つの分け方」）。
// 渡せないもの（blocked）と、場所を並べて本人が決めるもの（review）に分ける。見つけた文字は返さず、種類と場所だけを返す。
// 機械で見つけられるのは形だけなので、本人の確認を省く根拠にはしない

/** path は、文書を入れるフォルダからの相対（DEVELOPMENT_DOCUMENTS と同じ） */
export type DocumentFile = { readonly path: string; readonly bytes: Uint8Array };

export type DocumentCheckContext = {
  /** 登録済みのシークレットの値 */
  readonly secrets: readonly string[];
  /** ndf-home のリポジトリ（owner/name） */
  readonly home: string;
  /** ndf-home の中の、テーマと移行のフォルダと、その中のファイル。README.md のように、どのリポジトリにもある名前は入れない */
  readonly homePaths: readonly string[];
  /** ミッションのセッションの番号（S12 の 12） */
  readonly missionSessions: readonly number[];
  /** ミッションのセッションとテーマの題。作るものの名前と同じことがあるので、止めずに本人が決める */
  readonly missionTitles: readonly string[];
  /** 渡す先のプロジェクトのリポジトリ（owner/name） */
  readonly projectRepositories: readonly string[];
};

type FormKind = "document_missing" | "status_missing" | "heading_missing" | "unsupported_format" | "too_large";
type BlockedTextKind = "secret_shape" | "registered_secret" | "ndf_home" | "home_path" | "theme_id" | "mission_session";
type ReviewKind = "email" | "phone" | "amount" | "honorific" | "repository" | "link" | "short_secret" | "mission_title";

/** 場所。line は 1 から数え、ファイルの名前か全体のことなら null */
type Place = { readonly path: string; readonly line: number | null };
/** heading は、heading_missing のときの欠けた見出し */
export type BlockedDocument = Place & { readonly kind: FormKind | BlockedTextKind; readonly heading?: DocumentHeading };
export type ReviewedDocument = Place & { readonly kind: ReviewKind };
export type DocumentCheck = { readonly blocked: readonly BlockedDocument[]; readonly review: readonly ReviewedDocument[] };

type Rule<K> = { readonly kind: K; readonly isIn: (text: string) => boolean };

const has = (text: string, pattern: RegExp): boolean => text.search(pattern) !== -1;

// ---- 渡せないもの ----

/** 複数行の値のうち、これより短い 1 行だけが当たっても、ふつうの語や数とぶつかるので、止めずに本人が決める */
const SECRET_LINE_MIN_LENGTH = 8;

const linesOf = (text: string): string[] => text.split(/\r\n|\r|\n/u);

type SecretForms = {
  /** 1 行に含まれれば渡せない文字。1 行の値の全体と、複数行の値の長い行 */
  readonly blocked: readonly string[];
  /** 複数行の値の全体。1 行ずつに分けたもの */
  readonly blocks: readonly (readonly string[])[];
  /** 複数行の値の短い行 */
  readonly short: readonly string[];
};

/** シークレットの値を探す形に分ける。文書では字下げが変わりうるので、行ごとに前後の空白を除く */
function secretFormsOf(secrets: readonly string[]): SecretForms {
  const values = secrets.map((value) => linesOf(value.trim()).map((line) => line.trim())).filter(([first]) => first !== "");
  const blocks = values.filter((lines) => lines.length > 1);
  const lines = blocks.flat().filter((line) => line !== "");
  const blocked = new Set([...values.filter((value) => value.length === 1).flat(), ...lines.filter((line) => line.length >= SECRET_LINE_MIN_LENGTH)]);
  return { blocked: [...blocked], blocks, short: [...new Set(lines)].filter((line) => line.length < SECRET_LINE_MIN_LENGTH && !blocked.has(line)) };
}

/** 複数行の値の全体が始まる行（0 から数える）。値の前後に、同じ行の別の文があってもよい */
const blockStartsIn = (lines: readonly string[], block: readonly string[]): number[] =>
  lines.flatMap((_, start) =>
    block.every((part, i) => {
      const line = lines[start + i];
      if (line === undefined) return false;
      if (i === 0) return line.endsWith(part);
      return i === block.length - 1 ? line.startsWith(part) : line === part;
    })
      ? [start]
      : [],
  );

/** 英数字の語の途中には当てない */
const wordForm = (text: string): RegExp => new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(text)}(?![A-Za-z0-9])`, "u");

function blockedRules({ home, homePaths, missionSessions }: DocumentCheckContext): Rule<BlockedTextKind>[] {
  const homeName = escapeRegExp(home.slice(home.indexOf("/") + 1));
  // 名前を変えた ndf-home。owner/name と URL も、名前を含むので当たる
  const renamed = new RegExp(`(?<![A-Za-z0-9-])${homeName}(?:\\.git)?(?![A-Za-z0-9-]|\\.\\w)`, "iu");
  const named = /(?<![A-Za-z0-9-])ndf-home(?:-[1-9]\d*)?(?![A-Za-z0-9-])/iu;
  // 1 段だけのフォルダの名前はふつうの語と重なるので、区切りの付いた形（support/）だけを探す
  const paths = homePaths.filter((path) => path !== "" && path !== ".").map((path) => new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp((path.includes("/") ? path : `${path}/`).normalize("NFKC"))}`, "u"));
  // S3 は AWS のサービスの名前でもある。「Amazon S3」「AWS S3」「s3://」と書けば当てない
  const sessions = missionSessions.map((n) => new RegExp(`(?<![A-Za-z0-9])(?<!(?:Amazon|AWS)\\s?)${shortSessionId(n)}(?![A-Za-z0-9]|://)`, "iu"));
  return [
    { kind: "ndf_home", isIn: (text) => has(text, named) || has(text, renamed) },
    { kind: "home_path", isIn: (text) => paths.some((path) => has(text, path)) },
    { kind: "theme_id", isIn: (text) => has(text, /thm_[0-9a-f]{8}-[0-9a-f-]{27}/iu) },
    { kind: "mission_session", isIn: (text) => has(text, /ses_[0-9a-f]{8}-[0-9a-f-]{27}/iu) || sessions.some((session) => has(text, session)) },
  ];
}

// ---- 本人が決めるもの ----

const PHONES: readonly RegExp[] = [
  // 国番号から書いたもの
  /\+\d{1,3}(?:[\s.()-]{0,2}\d){6,13}/u,
  // 0 から始まる 10 桁か 11 桁
  /(?<![\w.-])\(?0(?:[\s.()-]{0,2}\d){9,10}(?![\w-])/u,
  // 北米の 3-3-4 桁と、中国の携帯の 11 桁
  /(?<![\w.-])\(?\d{3}\)?[\s.-]\s?\d{3}[\s.-]\d{4}(?![\w-])/u,
  /(?<![\w.-])1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?![\w-])/u,
];
// handoverFindings の形（REVIEW）に無い、数の後ろの記号と、ほかの通貨
const MORE_AMOUNTS = /\d\s?[€£¥₩]|₩\s?\d|\b(?:USD|EUR|GBP|JPY|CNY|KRW|TWD)\s?\d|\d\s?(?:元|원|(?:GBP|CNY|KRW|TWD|dollars?|euros?|yen)\b)/iu;
// 同じく、日本語と英語のほかの敬称
const MORE_HONORIFICS = /\b(?:Sra?|Srta|Mme|Mlle|Herrn?|Frau|Señora?)\.?\s+\p{Lu}\p{Ll}+|\p{Script=Han}{1,4}(?:先生|女士|小姐)|\p{Script=Hangul}{2,4}\s?(?:씨|님)/u;
/** 敬称と同じ字を含む、名前でない語 */
const NOT_HONORIFIC = /仕様|同様|多様|模様|一様|様々|様子|様式|様相|様態|氏名|お客様|お客さん|皆様|皆さん|たくさん|ちゃんと/gu;

const URLS = /\b[a-z][a-z\d+.-]*:\/\/[^\s"'<>)\]]*|(?<=["'(=])\/\/[\w-]+\.[^\s"'<>)\]]*|(?<![\w/.@-])www\.[\w-]+\.[^\s"'<>)\]]*/giu;
/** 外へつながらない URL。自分の PC と、SVG・HTML の名前空間 */
const NOT_OUTSIDE = /^(?:[a-z]+:\/\/(?:localhost|127\.0\.0\.1)(?![\w.-])|http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/x(?:html|link)|XML\/1998\/namespace)$)/iu;
const GITHUB_REPOSITORY = /(?:github\.com(?::|\/(?:repos\/)?)|raw\.githubusercontent\.com\/)([\w-]+\/[\w.-]+)/giu;
const GITHUB_PAGE = /^https?:\/\/(?:www\.)?github\.com\/([\w-]+\/[\w.-]+)/iu;
/** URL の外の owner/name。パスの一部には当てない */
const OWNER_NAME = /(?<![\w./@-])((?:[A-Za-z0-9]+-)*[A-Za-z0-9]+)\/([\w.-]*\w)(?![\w/-])/gu;
/** owner/name と同じ形の、リポジトリでないもの。フォルダとファイル・種類の名前・単位・略語の組・対の語 */
const NOT_REPOSITORY: readonly RegExp[] = [
  /^(?:docs|mock|src|tests?|lib|apps?|packages|public|assets|application|text|image|audio|video|font)\//iu,
  /\.(?:md|markdown|html?|css|json|ya?ml|png|jpe?g|gif|webp|svg)$/iu,
  /^\d+[a-z]{0,3}\//iu,
  /^[A-Z]{1,5}\/[A-Z]{1,5}$/u,
  /^(?:and\/or|n\/a|w\/o|km\/h|yes\/no|true\/false|on\/off|he\/she|input\/output|read\/write)$/iu,
];
/** HTML に埋め込んだ画像。base64 の文字が、名前や番号の形に当たりうる */
const EMBEDDED = /data:[\w/+.-]+;base64,[\w+/=]*/giu;

const repositoryIn = (written: string): string => written.replace(/\.+$/u, "").replace(/\.git$/iu, "");

function reviewRules({ projectRepositories, missionTitles }: DocumentCheckContext): Rule<ReviewKind>[] {
  const isProject = (written: string): boolean => projectRepositories.some((repository) => isSameRepository(repositoryIn(written), repository));
  const isOutside = (url: string): boolean => {
    const repository = GITHUB_PAGE.exec(url)?.[1];
    return !NOT_OUTSIDE.test(url) && !(repository !== undefined && isProject(repository));
  };
  const repositoriesIn = (text: string): string[] => [
    ...[...text.matchAll(GITHUB_REPOSITORY)].map((found) => found[1]!),
    ...[...text.replace(URLS, " ").matchAll(OWNER_NAME)].map((found) => found[0]).filter((name) => !NOT_REPOSITORY.some((pattern) => pattern.test(name))),
  ];
  const titles = missionTitles.map((title) => title.normalize("NFKC").trim()).filter((title) => title !== "");
  const isShared = (kind: ReviewKind, text: string): boolean => REVIEW.some((shape) => shape.kind === kind && has(text, shape.pattern));
  return [
    { kind: "email", isIn: (text) => isShared("email", text) },
    { kind: "phone", isIn: (text) => PHONES.some((phone) => has(text, phone)) },
    { kind: "amount", isIn: (text) => isShared("amount", text) || has(text, MORE_AMOUNTS) },
    {
      kind: "honorific",
      isIn: (text) => {
        const names = text.replace(NOT_HONORIFIC, " ");
        return isShared("honorific", names) || has(names, MORE_HONORIFICS);
      },
    },
    { kind: "repository", isIn: (text) => repositoriesIn(text).some((name) => !isProject(name)) },
    { kind: "mission_title", isIn: (text) => titles.some((title) => text.includes(title)) },
    { kind: "link", isIn: (text) => (text.match(URLS) ?? []).some(isOutside) },
  ];
}

// ---- 形 ----

/** 文字として読めなければ null。UTF-16 は NUL が混ざり、文字を探しても当たらないので読まない */
function textOf(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** 先頭の行。題（#）が先にあれば、その次の行も先頭とみなす */
function firstLinesOf(text: string): string[] {
  const [first = "", second = ""] = frontMatterOf(text).body.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return /^#\s/u.test(first) ? [first, second] : [first];
}

const headingForm = (heading: string): string => heading.normalize("NFKC").toLowerCase();

/** 足りない先頭の文と見出し。文書の言語は、足りないものが最も少ない言語とみなす */
function missingIn(path: string, text: string): BlockedDocument[] {
  const form = DEVELOPMENT_DOCUMENTS.find((document) => document.path === path);
  if (form === undefined) return [];
  const firstLines = firstLinesOf(text);
  const written = new Set(sectionOf(text, "").headings.map(headingForm));
  const headings = Object.entries(form.headings) as [DocumentHeading, Readonly<Record<ConversationLanguage, string>>][];
  const missing = CONVERSATION_LANGUAGES.map((language): BlockedDocument[] => [
    ...(firstLines.includes(DRAFT_STATUS[language]) ? [] : [{ kind: "status_missing" as const, path, line: null }]),
    ...headings.filter(([, names]) => !written.has(headingForm(names[language]))).map(([heading]) => ({ kind: "heading_missing" as const, path, line: null, heading })),
  ]);
  return missing.reduce((least, found) => (found.length < least.length ? found : least));
}

// ---- 検査 ----

/** 渡す文書の組を検査する。同じ種類は 1 行に 1 つ */
export function checkDevelopmentDocuments(files: readonly DocumentFile[], context: DocumentCheckContext): DocumentCheck {
  const secrets = secretFormsOf(context.secrets);
  const shortSecrets = secrets.short.map(wordForm);
  const secretRules: Rule<BlockedTextKind>[] = [
    { kind: "secret_shape", isIn: (text) => secretShapeIn(text) !== null },
    { kind: "registered_secret", isIn: (text) => secrets.blocked.some((secret) => text.includes(secret)) },
  ];
  const shortSecret: Rule<ReviewKind> = { kind: "short_secret", isIn: (text) => shortSecrets.some((secret) => has(text, secret)) };
  const blockedText = blockedRules(context);
  const reviewText = reviewRules(context);
  const blocked: BlockedDocument[] = [];
  const review: ReviewedDocument[] = [];

  for (const { path: given, bytes } of files) {
    // ファイルの名前に値があれば、場所にも値を出さない
    const path = [...secretRules, shortSecret].some(({ isIn }) => isIn(given)) ? REDACTED : given;
    const search = (line: number | null, raw: string): void => {
      // HTML では、値の中の & などが文字の参照で書かれる
      const decoded = decodeEntities(raw);
      const text = decoded.replace(EMBEDDED, " ").normalize("NFKC");
      blocked.push(...secretRules.filter(({ isIn }) => isIn(raw) || isIn(decoded)).map(({ kind }) => ({ kind, path, line })));
      blocked.push(...blockedText.filter(({ isIn }) => isIn(text)).map(({ kind }) => ({ kind, path, line })));
      review.push(...reviewText.filter(({ isIn }) => isIn(text)).map(({ kind }) => ({ kind, path, line })));
      if (shortSecret.isIn(text)) review.push({ kind: shortSecret.kind, path, line });
    };
    search(null, given);
    const isImage = imageTypeOf(given) !== null;
    if (!isImage && formatOf(given) === null) {
      blocked.push({ kind: "unsupported_format", path, line: null });
      continue;
    }
    if (bytes.length > (isImage ? IMAGE_MAX_BYTES : DOCUMENT_MAX_BYTES)) {
      blocked.push({ kind: "too_large", path, line: null });
      continue;
    }
    if (isImage) continue;
    const text = textOf(bytes);
    if (text === null) {
      blocked.push({ kind: "unsupported_format", path, line: null });
      continue;
    }
    blocked.push(...missingIn(given, text));
    const lines = linesOf(text);
    for (const [index, line] of lines.entries()) search(index + 1, line);
    const starts = [lines, lines.map(decodeEntities)].flatMap((read) => secrets.blocks.flatMap((block) => blockStartsIn(read.map((line) => line.trim()), block)));
    const found = new Set(blocked.filter((place) => place.kind === "registered_secret" && place.path === path).map(({ line }) => line));
    blocked.push(...[...new Set(starts)].filter((start) => !found.has(start + 1)).map((start) => ({ kind: "registered_secret" as const, path, line: start + 1 })));
  }

  const given = new Set(files.map(({ path }) => path));
  blocked.push(...DEVELOPMENT_DOCUMENTS.filter(({ path, required }) => required && !given.has(path)).map(({ path }) => ({ kind: "document_missing" as const, path, line: null })));
  return { blocked, review };
}

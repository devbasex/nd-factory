import { createContext, type ReactNode, useContext } from "react";

// PR と Issue の参照（`#番号`・`owner/name#番号`・GitHub の URL）を、どのページでも同じ形の GitHub へのリンクにする部品（#1153。
// docs/nd-factory/detail/web-panels.md の「会話から開くパネル」）。Issue と PR の行き先は `/issues/<番号>` にそろえる（GitHub が PR へ転送する）。
// チケットの管理先が Redmine のリポジトリでは、チケットの番号を `#R番号` と出して Redmine へリンクする（#2357）。PR は GitHub のまま。
// 新しいタブで開き、押しても親の行の押し先（実行の詳細を開くなど）を起こさない。リポジトリが分からなければ、文字だけで出す

// GitHub の owner/name（packages/contracts の githubRepo と同じ形）
const REPO = "[A-Za-z0-9-]{1,39}\\/[A-Za-z0-9._-]{1,100}";
const REPO_ONLY = new RegExp(`^${REPO}$`);

/** owner/name の形か。持ち主の無い短い名前（`web`）は偽 */
const isGithubRepo = (repo: string): boolean => REPO_ONLY.test(repo) && !repo.endsWith("/.") && !repo.endsWith("/..");

/** Issue か PR の GitHub の URL */
const githubIssueUrl = (repo: string, number: number): string => `https://github.com/${repo}/issues/${number}`;

type GithubRefProps = {
  /** owner/name。分からなければ null で、リンクにしない */
  repo: string | null;
  number: number;
  /** 見せる文。無ければ `#番号` */
  children?: ReactNode;
};

/** PR か Issue 1 つへのリンク */
export function GithubRef({ repo, number, children }: GithubRefProps) {
  const text = children ?? `#${number}`;
  if (repo === null || !isGithubRepo(repo)) return <>{text}</>;
  return (
    <a
      className="nd-inline"
      href={githubIssueUrl(repo, number)}
      target="_blank"
      rel="noopener noreferrer"
      data-github-ref={`${repo}#${number}`}
      // 行の中に置いても、行の押し先へ伝えない
      onClick={(event) => event.stopPropagation()}
    >
      {text}
    </a>
  );
}

/** チケットの管理先の Redmine。url が null なら（設定に無いか形が外れている）、リンクにせず番号だけを出す */
export type Redmine = { url: string | null };

/** Issue の番号の書き方。Redmine のチケットは、GitHub の同じ番号と見分けられるよう `#R番号` にする */
export const issueRefText = (number: number, redmine: Redmine | null): string => `${redmine === null ? "#" : "#R"}${number}`;

/** Redmine のチケットの URL。管理先の URL が無いか、`https:` か `http:` でなければ null */
const ticketUrl = (number: number, { url }: Redmine): string | null => (url === null || !/^https?:\/\//.test(url) ? null : `${url}/issues/${number}`);

/** リポジトリの Issue の URL。行き先は管理先で決め、決められなければ null */
export const issueUrl = (repo: string | null, number: number, redmine: Redmine | null): string | null =>
  redmine !== null ? ticketUrl(number, redmine) : repo === null || !isGithubRepo(repo) ? null : githubIssueUrl(repo, number);

type IssueRefProps = GithubRefProps & {
  /** 管理先が Redmine ならその値。null なら GitHub */
  redmine: Redmine | null;
};

/** Issue 1 つへのリンク。行き先はリポジトリの管理先で決める */
export function IssueRef({ repo, redmine, number, children }: IssueRefProps) {
  if (redmine === null) {
    return (
      <GithubRef repo={repo} number={number}>
        {children}
      </GithubRef>
    );
  }
  const text = children ?? issueRefText(number, redmine);
  const href = ticketUrl(number, redmine);
  if (href === null) return <>{text}</>;
  return (
    <a className="nd-inline" href={href} target="_blank" rel="noopener noreferrer" data-redmine-ref={number} onClick={(event) => event.stopPropagation()}>
      {text}
    </a>
  );
}

/** 文の 1 片。参照なら、見せる文と番号と、行き先（GitHub のリポジトリか Redmine） */
export type RefPart = string | { text: string; repo: string; number: number } | { text: string; redmine: Redmine; number: number };

// GitHub の Issue か PR の URL・`owner/name#番号`・`#番号`・`name#番号` の順に当てる。`#番号` は前が語の字・`&`・`#`・`/` でなく、後ろが語の字でないもの
// （`C#`・`&#123;`・`#12a`・`a/#1` を外す）。番号を見つける決まりは、ここだけに置く（#1969）
const URL_AND_REPO = [`https:\\/\\/github\\.com\\/(?<urlRepo>${REPO})\\/(?:issues|pull)\\/(?<urlNumber>\\d{1,9})(?![\\w/])`, `(?<![\\w./-])(?<refRepo>${REPO})#(?<refNumber>\\d{1,9})(?!\\w)`];
const BARE = "(?<![\\w&#/])#(?<bare>\\d{1,9})(?!\\w)";
const TICKET = "(?<![\\w&#/])(?:#R|redmine#|R#)(?<ticket>\\d{1,9})(?!\\w)";
const SHORT = "(?<![\\w&#./-])(?<name>[\\w.-]{0,99}\\w)#(?<nameNumber>\\d{1,9})(?!\\w)";
const PATTERN = new RegExp([...URL_AND_REPO, BARE, SHORT].join("|"), "g");
/** Redmine の URL の文字を、正規表現の中でそのままの字として当てる */
const literal = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");
/** 管理先が Redmine の文に当てる形。`#R番号`・`redmine#番号`・`R#番号` と、Redmine の URL を足す */
const redminePattern = ({ url }: Redmine): RegExp =>
  new RegExp([...URL_AND_REPO, BARE, TICKET, ...(url === null ? [] : [`${literal(url)}\\/issues\\/(?<ticketUrl>\\d{1,9})(?![\\w/])`]), SHORT].join("|"), "g");

/** 持ち主を省いた名前のリポジトリ。同じ名前のものが 1 つだけでなければ、どれか決まらないので null */
function repoNamed(name: string, repositories: readonly string[]): string | null {
  const found = repositories.filter((repo) => isGithubRepo(repo) && repo.split("/")[1]?.toLowerCase() === name.toLowerCase());
  return new Set(found.map((repo) => repo.toLowerCase())).size === 1 ? (found[0] ?? null) : null;
}

type RefPlace = { readonly repo: string | null; readonly redmine: Redmine | null; readonly repositories: readonly string[] };

type RefGroups = Readonly<Record<string, string | undefined>>;

/** 当てた 1 つの番号。番号を持つ名前は、当てた形ごとに 1 つだけ入る */
const numberIn = ({ urlNumber, refNumber, bare, ticket, ticketUrl, nameNumber }: RefGroups): number => Number(urlNumber ?? refNumber ?? bare ?? ticket ?? ticketUrl ?? nameNumber);

/** 当てた 1 つが指す参照。行き先が決まらなければ null（文字のまま残す） */
function refOf(text: string, groups: RefGroups, { repo, redmine, repositories }: RefPlace): Exclude<RefPart, string> | null {
  const { urlRepo, refRepo, ticket, ticketUrl, name } = groups;
  const number = numberIn(groups);
  if (number < 1) return null;
  if (redmine !== null && ticket !== undefined) return { text: issueRefText(number, redmine), redmine, number };
  if (redmine !== null && ticketUrl !== undefined) return { text, redmine, number };
  const bareRepo = redmine === null ? repo : null;
  const target = urlRepo ?? refRepo ?? (name === undefined ? bareRepo : repoNamed(name, repositories));
  return target === null || !isGithubRepo(target) ? null : { text, repo: target, number };
}

/** 文を、ただの文字と、pattern に当たった所から partOf が作る片の並びに分ける。partOf が null を返した所は、文字のまま残す */
export function splitMatches<P>(text: string, pattern: RegExp, partOf: (match: RegExpExecArray) => P | null): (string | P)[] {
  const parts: (string | P)[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const part = partOf(match);
    if (part === null) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push(part);
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/**
 * 文を、ただの文字と参照の並びに分ける。`#番号` は repo（その文のリポジトリ）を指し、repo が null なら文字のまま。
 * `name#番号` は repositories（プロジェクトに登録したリポジトリ）に同じ名前が 1 つだけあるときだけ参照にする。
 * 管理先が Redmine なら、`#番号` は PR かチケットかが決まらないので文字のまま残し、チケットの参照は `#R番号` にそろえる（URL は書かれたまま）
 */
export function refParts(text: string, repo: string | null, redmine: Redmine | null = null, repositories: readonly string[] = []): RefPart[] {
  return splitMatches(text, redmine === null ? PATTERN : redminePattern(redmine), (match) => refOf(match[0], match.groups ?? {}, { repo, redmine, repositories }));
}

/** 文の片の参照の行き先。決められなければ null */
export const refUrl = (part: Exclude<RefPart, string>): string | null => ("redmine" in part ? issueUrl(null, part.number, part.redmine) : issueUrl(part.repo, part.number, null));

/** 文の中の番号が指すリポジトリ（owner/name）と、その管理先が Redmine のときの値。repositories は、持ち主を省いた名前を引くリポジトリ */
export type RefRepo = { repo: string | null; redmine: Redmine | null; repositories?: readonly string[] };
/** 承認資料と判断資料が、承認の PR か課題のリポジトリと、その管理先を渡す。会話は、セッションの主リポジトリと、プロジェクトに登録したリポジトリを渡す */
export const RefRepoContext = createContext<RefRepo>({ repo: null, redmine: null });

/** 文の片の参照 1 つへのリンク */
export function RefLink({ part }: { part: Exclude<RefPart, string> }) {
  return (
    <IssueRef repo={"repo" in part ? part.repo : null} redmine={"redmine" in part ? part.redmine : null} number={part.number}>
      {part.text}
    </IssueRef>
  );
}

/** 自由な文。中の参照だけをリンクにする。repo を渡さなければ、リポジトリも管理先も RefRepoContext のもの。redmine は、repo の管理先が Redmine のときの値 */
export function RefText({ text, repo, redmine = null }: { text: string; repo?: string | null; redmine?: Redmine | null }) {
  const around = useContext(RefRepoContext);
  const place: RefRepo = repo === undefined ? around : { repo, redmine };
  return (
    <>
      {refParts(text, place.repo, place.redmine, place.repositories).map((part, index) => (typeof part === "string" ? part : <RefLink key={index} part={part} />))}
    </>
  );
}

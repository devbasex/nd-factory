import { createContext, type ReactNode, useContext } from "react";

// PR と Issue の参照（`#番号`・`owner/name#番号`・GitHub の URL）を、どのページでも同じ形の GitHub へのリンクにする部品（#1153。
// docs/nd-factory/detail/web-screens.md の「補助パネル」）。Issue と PR の行き先は `/issues/<番号>` にそろえる（GitHub が PR へ転送する）。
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

/** 文の 1 片。参照なら、見せる文と行き先のリポジトリと番号 */
export type RefPart = string | { text: string; repo: string; number: number };

// GitHub の Issue か PR の URL・`owner/name#番号`・`#番号` の順に当てる。`#番号` は前が語の字・`&`・`#`・`/` でなく、後ろが語の字でないもの（session-links.ts と同じ）
const PATTERN = new RegExp(
  [`https:\\/\\/github\\.com\\/(${REPO})\\/(?:issues|pull)\\/(\\d{1,9})(?![\\w/])`, `(?<![\\w./-])(${REPO})#(\\d{1,9})(?!\\w)`, `(?<![\\w&#/])#(\\d{1,9})(?!\\w)`].join("|"),
  "g",
);

/**
 * 文を、ただの文字と参照の並びに分ける。`#番号` は repo（その文のリポジトリ）を指し、repo が null なら文字のまま
 * @internal
 */
export function refParts(text: string, repo: string | null): RefPart[] {
  const parts: RefPart[] = [];
  let last = 0;
  for (const match of text.matchAll(PATTERN)) {
    const [whole, urlRepo, urlNumber, refRepo, refNumber, bare] = match;
    const target = urlRepo ?? refRepo ?? repo;
    const number = Number(urlNumber ?? refNumber ?? bare);
    if (target === null || !isGithubRepo(target) || number < 1) continue;
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push({ text: whole, repo: target, number });
    last = match.index + whole.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/** 文の `#番号` が指すリポジトリ（owner/name）。承認資料と判断資料が、承認の PR か課題のリポジトリを渡す */
export const GithubRepoContext = createContext<string | null>(null);

/** 自由な文。中の参照だけを GithubRef にする。repo を渡さなければ GithubRepoContext のリポジトリ */
export function RefText({ text, repo }: { text: string; repo?: string | null }) {
  const around = useContext(GithubRepoContext);
  return (
    <>
      {refParts(text, repo === undefined ? around : repo).map((part, index) =>
        typeof part === "string" ? (
          part
        ) : (
          <GithubRef key={index} repo={part.repo} number={part.number}>
            {part.text}
          </GithubRef>
        ),
      )}
    </>
  );
}

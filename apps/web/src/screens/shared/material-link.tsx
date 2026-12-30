import type { ReactNode } from "react";
import { Link } from "react-router";
import { isHiddenUrl, resolveLink } from "../../ui/document-body.tsx";
import { type Redmine, refParts, refUrl } from "../../ui/github-ref.tsx";

// 承認と問い合わせの資料の開き方（docs/nd-factory/detail/decisions.md の「資料の開き方」、#3491）。
// GitHub とほかのサイトの資料は新しいタブで、共有文書はフロントの共有文書のページで開く

/**
 * url の無い根拠か読む資料のうち、Issue と PR の ref を、文の中の参照と同じ決まりで URL にする。リポジトリは ref に無ければ repo。
 * ファイルとコミットは、GitHub にあるかが分からず、開くと 404 になりうるので null（#3491）
 */
export function refHref(
  kind: string,
  ref: string,
  repo: string | null,
  redmine: Redmine | null = null,
): string | null {
  if (kind !== "issue") return null;
  const [part] = refParts(ref, repo, redmine);
  return part === undefined || typeof part === "string" ? null : refUrl(part);
}

/** 資料が持つ URL のうち、開けるもの。伏せた印の入ったものは null */
export const openableUrl = (url: string | null): string | null => (url === null || isHiddenUrl(url) ? null : url);

/** 資料の URL が指す、フロントの中の行き先（共有文書のページなど）。フロントの外の URL なら null */
export function appPathOf(url: string): string | null {
  const target = resolveLink(url, "app-or-web-confirm", window.location.origin);
  return target?.kind === "app" ? target.to : null;
}

export function MaterialLink({ url, className, children }: { url: string; className?: string; children: ReactNode }) {
  const to = appPathOf(url);
  return to === null ? (
    <a className={className} href={url} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ) : (
    <Link className={className} to={to}>
      {children}
    </Link>
  );
}

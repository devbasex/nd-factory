import { type HelpCatalog, helpKey, type HelpPage } from "@nd-factory/contracts/help";
import type { Locale } from "../../i18n/locales.ts";
import { helpPath } from "../../routes/route-table.ts";
import { type DocumentLink, githubFileUrl, resolveDocumentLink } from "../documents/links.ts";
import { decoded, isAbsolute, relativeTarget } from "../documents/repo-path.ts";

// ヘルプの目次の行と、文書の中のリンクの行き先（docs/nd-factory/help.md の「目次」「描き方」）

const ND_FACTORY = "devbasex/nd-factory";
/** docs/nd-factory/ の文書の文書サイト。ログインしていない人も読める */
const SITE = "https://devbasex.github.io/nd-factory/";
const SITE_ROOT = "docs/nd-factory/";

export type HelpEntry = Pick<HelpPage["documents"][number], "id" | "audience" | "repository" | "path"> & { first: boolean; title: string; summary: string };
type HelpExternal = { url: string; title: string; summary: string };
export type HelpSection = { id: string; name: string; entries: readonly HelpEntry[]; external: readonly HelpExternal[] };

/** 目次を、分類の順に並べる。題と説明は、日本語を help.json、ほかの言語を help-page.json から引く */
export function helpSections({ catalog, page }: { catalog: HelpCatalog; page: HelpPage }, locale: Locale): readonly HelpSection[] {
  const documents = new Map(page.documents.map((row) => [helpKey(row), row]));
  const externals = new Map(page.external.map((row) => [row.url, row]));
  return page.sections.map(({ section, id, en }) => {
    const rows = catalog.documents.filter((row) => row.section === section);
    const textOf = (row: { title: string; summary: string }, english: { title: string; summary: string }) => {
      const { title, summary } = locale === "ja" ? row : english;
      return { title, summary };
    };
    return {
      id,
      name: locale === "ja" ? section : en,
      entries: rows.flatMap((row): HelpEntry[] => {
        const values = "external" in row ? undefined : documents.get(helpKey(row));
        if (values === undefined) return [];
        return [{ id: values.id, audience: values.audience, repository: values.repository, path: values.path, first: values.first === true, ...textOf(row, values.en) }];
      }),
      external: rows.flatMap((row): HelpExternal[] => {
        const values = "external" in row ? externals.get(row.url) : undefined;
        return "external" in row && values !== undefined ? [{ url: row.url, ...textOf(row, values.en) }] : [];
      }),
    };
  });
}

// GitHub のファイルの URL の、リポジトリとパスと見出し
const GITHUB_FILE = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:blob|tree)\/[^/]+\/([^?#]+)(?:\?[^#]*)?(?:#(.*))?$/;

/** 文書 `from` の中のリンクの行き先を決める関数を作る。commit は、文書のあるリポジトリの版 */
export function helpLinks(from: HelpEntry, entries: readonly HelpEntry[], commit: string, origin: string): (href: string) => DocumentLink | null {
  const byKey = new Map(entries.map((entry) => [helpKey(entry), entry.id]));
  const inHelp = (repository: string | undefined, path: string, hash: string): DocumentLink | null => {
    const id = byKey.get(helpKey({ repository, path }));
    return id === undefined ? null : { kind: "app", to: helpPath(id, hash) };
  };
  const repository = from.repository ?? ND_FACTORY;
  const open = { repository, commit, path: from.path, paths: new Set<string>() };
  return (href) => {
    if (href.startsWith("#")) return resolveDocumentLink(href, open, origin);
    if (isAbsolute(href)) {
      const [, name = "", path = "", hash = ""] = GITHUB_FILE.exec(href) ?? [];
      return inHelp(name === ND_FACTORY ? undefined : name, decoded(path), decoded(hash)) ?? resolveDocumentLink(href, open, origin);
    }
    const target = relativeTarget(from.path, href);
    if (target === null) return null;
    const { path, hash } = target;
    const anchor = hash === "" ? "" : `#${encodeURIComponent(hash)}`;
    const linked = inHelp(from.repository, path, hash);
    if (linked !== null) return linked;
    if (from.repository === undefined && path.startsWith(SITE_ROOT) && path.endsWith(".md")) {
      const page = path.slice(SITE_ROOT.length).replace(/(?:^|(?<=\/))README\.md$/, "").replace(/\.md$/, ".html");
      return { kind: "external", href: `${SITE}${encodeURI(page)}${anchor}` };
    }
    return { kind: "external", href: `${githubFileUrl(open, path)}${anchor}` };
  };
}

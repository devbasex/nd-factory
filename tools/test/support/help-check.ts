import { matchesGlob } from "node:path";
import { type HelpCatalog, helpKey, type HelpPage } from "@nd-factory/contracts/help";
import { brokenLinks, type LinkPlace } from "./docs-text.ts";

// ヘルプの目次の検査（docs/nd-factory/help.md の「CI の検査」）

/** 目次の文書があるリポジトリの中身。`files` は追跡しているファイルのパス */
export type HelpRepository = LinkPlace & { files: readonly string[] };

const repeated = (values: readonly string[]): string[] => [...new Set(values.filter((value, i) => values.indexOf(value) !== i))];

/** `left` の値のうち `right` に無いもの */
const lacking = (left: readonly string[], right: readonly string[]): string[] => left.filter((value) => !right.includes(value));

/** 2 つのデータの行の対と、id と first の誤り */
function dataFindings(catalog: HelpCatalog, page: HelpPage): string[] {
  const documents = catalog.documents.flatMap((row) => ("external" in row ? [] : [helpKey(row)]));
  const external = catalog.documents.flatMap((row) => ("external" in row ? [row.url] : []));
  const excluded = catalog.include.flatMap(({ repository, exclude = [] }) => exclude.map((path) => helpKey({ repository, path })));
  const pairs: [string, string[], string[]][] = [
    ["文書", documents, page.documents.map(helpKey)],
    ["外部の資料", external, page.external.map(({ url }) => url)],
    ["分類", [...new Set(catalog.documents.map(({ section }) => section))], page.sections.map(({ section }) => section)],
    ["載せない文書", excluded, page.excluded.map(helpKey)],
  ];
  const first = page.documents.filter((document) => document.first).length;
  return [
    ...pairs.flatMap(([kind, inCatalog, inPage]) => [
      ...lacking(inCatalog, inPage).map((key) => `${kind} ${key}: help-page.json に値が無い`),
      ...lacking(inPage, inCatalog).map((key) => `${kind} ${key}: help.json に行が無い`),
      ...[...repeated(inPage), ...repeated(kind === "載せない文書" ? [] : inCatalog)].map((key) => `${kind} ${key}: 2 度ある`),
    ]),
    ...[page.documents, page.sections].flatMap((rows) => repeated(rows.map(({ id }) => id))).map((id) => `id ${id}: 重なっている`),
    ...(first === 1 ? [] : [`first: ${String(first)} つある（1 つにする）`]),
  ];
}

/** 1 つのリポジトリの分の、無い文書・目次に無い文書・何にも当たらない covers・切れたリンク */
function repositoryFindings(catalog: HelpCatalog, repository: string | undefined, { files, ...place }: HelpRepository): string[] {
  const documents = catalog.documents.flatMap((row) => ("external" in row || row.repository !== repository ? [] : [row]));
  const listed = documents.map(({ path }) => path);
  const unlisted = catalog.include
    .filter((range) => range.repository === repository)
    .flatMap(({ paths, exclude = [] }) => files.filter((file) => paths.some((glob) => matchesGlob(file, glob)) && !exclude.includes(file) && !listed.includes(file)));
  const present = listed.filter((path) => files.includes(path));
  return [
    ...lacking(listed, present).map((path) => `${path}: 目次にあるのに無い`),
    ...unlisted.map((path) => `${path}: 載せる範囲にあるのに、目次にも載せない文書にも無い`),
    ...documents.flatMap(({ path, covers }) => covers.filter((glob) => !files.some((file) => matchesGlob(file, glob))).map((glob) => `${path}: covers の ${glob} に当たるファイルが無い`)),
    ...present.flatMap((path) => brokenLinks(path, place)).map((link) => `${link} が切れている`),
  ];
}

/** 目次の誤り。`pinned` は固定したコミットの ai-plugins で、null なら見ない（取得の要る検査を分けるとき） */
export function helpFindings({ catalog, page }: { catalog: HelpCatalog; page: HelpPage }, here: HelpRepository, pinned: HelpRepository | null): string[] {
  const source = page.source.repository;
  const repositories = [...catalog.include, ...catalog.documents.filter((row) => !("external" in row))].flatMap((row) => ("repository" in row && row.repository !== undefined ? [row.repository] : []));
  return [
    ...dataFindings(catalog, page),
    ...[...new Set(repositories)].filter((name) => name !== source).map((name) => `${name}: 取り込む版が help-page.json に無い`),
    ...repositoryFindings(catalog, undefined, here),
    ...(pinned === null ? [] : repositoryFindings(catalog, source, pinned)),
  ];
}

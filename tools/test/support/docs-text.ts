import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fragmentsOf as readFragments } from "@nd-factory/contracts/docs-fragments";

// 文書の本文・見出しのアンカー・リンクの部品。文書の検査（nd-factory-docs.test.ts）と、ヘルプの目次の検査（help-check.ts）が使う

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const DOCS = join(ROOT, "docs", "nd-factory");

/** 用語集の文書。もとのデータから作り、Git で追わないので、無くても文書の一式にある */
export const GLOSSARY = "glossary.md";

/** 引数 1 つの読み込みを、引数ごとに 1 度だけにする。テストごとに同じ文書を読み直すと、混んだ機械で時間の上限を超える */
function once<T>(read: (key: string) => T): (key: string) => T {
  const cache = new Map<string, { value: T }>();
  return (key) => {
    const kept = cache.get(key) ?? { value: read(key) };
    cache.set(key, kept);
    return kept.value;
  };
}

/** 文書（DOCS からの相対。拡張子なし）の断片 */
export const fragmentsOf = once((document) => readFragments(DOCS, document));

/** 文書の本文。断片から組み立てる文書は Git に無いので、断片を読む。用語集の文書は見出しを数えない */
export const textOf = once((path) => {
  if (path === join(DOCS, GLOSSARY)) return "";
  const fragments = fragmentsOf(relative(DOCS, path).replace(/\.md$/, ""));
  return fragments.length === 0 ? readFileSync(path, "utf8") : fragments.map(({ text }) => text).join("\n");
});

/** コードの囲みを除いた本文 */
const proseOf = (text: string): string => text.replace(/^```[\s\S]*?^```$/gm, "");

/** GitHub が見出しに付けるアンカー */
function anchorsOf(text: string): Set<string> {
  const anchors = new Set<string>();
  for (const [, heading = ""] of proseOf(text).matchAll(/^#{1,6} +(.+)$/gm)) {
    const base = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, "")
      .replace(/ /g, "-");
    let slug = base;
    for (let n = 1; anchors.has(slug); n += 1) slug = `${base}-${n}`;
    anchors.add(slug);
  }
  return anchors;
}

/** リンクの先を引く置き場。パスはリポジトリの根からの相対 */
export type LinkPlace = { exists: (path: string) => boolean; text: (path: string) => string; anchors: (path: string) => ReadonlySet<string> };

const linkPlace = ({ exists, text }: Omit<LinkPlace, "anchors">): LinkPlace => ({ exists, text, anchors: once((path) => anchorsOf(text(path))) });

/** 断片か用語集のもとのデータから作る文書か。手元に無くても、公開した文書にはある */
const built = (path: string): boolean => path === join(DOCS, GLOSSARY) || fragmentsOf(relative(DOCS, path).replace(/\.md$/, "")).length > 0;

/** 今の作業の木 */
export const WORKTREE = linkPlace({ exists: (path) => existsSync(join(ROOT, path)) || built(join(ROOT, path)), text: (path) => textOf(join(ROOT, path)) });

/** 固定したコミットのように、ファイルの一覧と本文の読み方だけがある置き場。ディレクトリへのリンクも、あるものに数える */
export function listedPlace(files: readonly string[], text: (path: string) => string): LinkPlace {
  const places = new Set(["."]);
  for (const file of files) for (let path = file; !places.has(path); path = posix.dirname(path)) places.add(path);
  return linkPlace({ exists: (path) => places.has(path), text });
}

/** 文書 `from` の中の、あるファイルと見出しを指さない相対リンク（画像を含む） */
export function brokenLinks(from: string, place: LinkPlace): string[] {
  return [...proseOf(place.text(from)).matchAll(/\]\(([^)\s]+)\)/g)].flatMap(([, link = ""]) => {
    if (/^[a-z]+:/i.test(link)) return [];
    const [path = "", anchor] = decodeURIComponent(link).split("#");
    const to = path === "" ? from : posix.join(posix.dirname(from), path).replace(/\/$/, "");
    const ok = !to.startsWith("..") && place.exists(to) && (anchor === undefined || place.anchors(to).has(anchor));
    return ok ? [] : [`${from}: ${link}`];
  });
}

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// 断片から組み立てる文書を、まとめのファイルでなく断片から読む部品（#1825）。まとめのファイルは次の組み立てまで古いことがある。
// apps の生成とテストも読むので、apps から import できない tools でなくここに置く

/** 断片 1 つ。`name` はファイルの名前 */
export type Fragment = { name: string; text: string };

/** 文書（`docs` からの相対。拡張子なし）の断片を、組み立てる順（順番の数・名前）で読む。断片の無い文書は空 */
export function fragmentsOf(docs: string, document: string): Fragment[] {
  const dir = join(docs, "fragments", document);
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((name) => name.endsWith(".md"));
  return names
    .toSorted((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10) || (a < b ? -1 : 1))
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
}

/** 断片をつないだ文書の全体。表の行が続く所は詰め、ほかは空行で分ける（続く表が 1 つの表に読める） */
export function documentOf(docs: string, document: string): string {
  return fragmentsOf(docs, document).reduce((text, fragment) => {
    const row = /(^|\n)\|[^\n]*\n*$/.test(text) && fragment.text.startsWith("|");
    return text === "" ? fragment.text : `${text.trimEnd()}${row ? "\n" : "\n\n"}${fragment.text}`;
  }, "");
}

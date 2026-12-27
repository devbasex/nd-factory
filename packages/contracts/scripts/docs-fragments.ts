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

/** 箇条書きの項目の始まり。番号の箇条書きは、番号を 1 つ目のかっこに取る */
const LIST_ITEM = /^(?:[-*+]|(\d+)\.) /;
/** 表の見出しの区切りの行（`| --- | :-: |`） */
const TABLE_RULE = /^\|(?:\s*:?-+:?\s*\|)+\s*$/;

/** `next` が `prev` と同じ表・同じ箇条書きの続きか（空行を挟まない）。見出しの 2 行で始まる表と、番号の有無が違う箇条書きは別のもの */
function continues(prev: string, next: string): boolean {
  const [first = "", second = ""] = next.split("\n");
  if (first.startsWith("|") && prev.slice(prev.lastIndexOf("\n") + 1).startsWith("|")) return !TABLE_RULE.test(second);
  const [before, after] = [LIST_ITEM.exec(prev), LIST_ITEM.exec(first)];
  return before !== null && after !== null && (before[1] === undefined) === (after[1] === undefined);
}

/** 断片をつないだ文書の全体。NDF の `ndf records docs build` が組み立てる文書と同じになる（tools/test/assembled-docs.integration.test.ts が確かめる） */
export function documentOf(docs: string, document: string): string {
  const parts = fragmentsOf(docs, document)
    .map(({ text }) => text.replace(/^\n+|\n+$/g, ""))
    .filter((text) => text !== "");
  return parts.map((text, i) => `${i === 0 ? "" : continues(parts[i - 1] ?? "", text) ? "\n" : "\n\n"}${text}`).join("") + (parts.length === 0 ? "" : "\n");
}

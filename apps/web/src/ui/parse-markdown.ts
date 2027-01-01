import type { Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

// React の部品を読まずに使えるよう、解析だけを分ける（ヘルプの組み立て scripts/help-plugin.ts も使う）

/** Markdown を構文木にする。解析が投げたら null */
export function parseMarkdown(markdown: string): Root | null {
  try {
    return fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  } catch {
    return null;
  }
}

import { helpKey } from "@nd-factory/contracts/help";
import { HELP_CACHE, type HelpContents, pinnedRepository, readHelp } from "@nd-factory/contracts/help-docs";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";
import { isAbsolute, relativeTarget } from "../src/screens/documents/repo-path.ts";
import { helpTexts } from "../src/screens/help/texts.ts";

// ヘルプの目次と本文と画像を virtual:nd-help としてフロントに渡す。本文は、文書ごとの塊に分けて渡す（docs/nd-factory/help.md の「文書の出し方」）

const ID = "virtual:nd-help";
/** 1 本の本文のモジュール。後ろに文書の id が付く */
const BODY = `${ID}/`;
const IMAGE = /\.(?:png|jpe?g|gif|webp|svg)$/i;

/** 文書が出す画像の行き先（Markdown の画像と、HTML の img） */
function imageSources(node: Nodes): string[] {
  if (node.type === "image" || node.type === "definition") return [node.url];
  if (node.type === "html") return [...node.value.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi)].map(([, src = ""]) => src);
  return "children" in node ? node.children.flatMap(imageSources) : [];
}

/** 文書が出す、同じリポジトリの画像。鍵（helpKey）から、組み立てに渡すファイルの絶対パスを引く。外の URL の画像は入れない */
function imageFiles(root: string, { page, bodies }: HelpContents, url?: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const { repository, path: from, id } of page.documents) {
    for (const src of imageSources(fromMarkdown(bodies[id] ?? ""))) {
      const path = isAbsolute(src) ? undefined : relativeTarget(from, src)?.path;
      if (path === undefined || !IMAGE.test(path) || files.has(helpKey({ repository, path }))) continue;
      let file = join(root, path);
      if (repository !== undefined) {
        file = join(root, HELP_CACHE, `images-${page.source.commit}`, path);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, pinnedRepository(root, page.source, url).bytes(path));
      }
      files.set(helpKey({ repository, path }), file);
    }
  }
  return files;
}

/** `root` はリポジトリの根、`url` は NDF の文書を取る先（省くと GitHub） */
export function helpPlugin(root = join(import.meta.dirname, "../../.."), url?: string): Plugin {
  let help: { contents: HelpContents; images: Map<string, string> } | undefined;
  const read = () => {
    if (help === undefined) {
      const contents = readHelp(root, url);
      help = { contents, images: imageFiles(root, contents, url) };
    }
    return help;
  };
  let building = false;
  return {
    name: "nd-help",
    configResolved({ command }) {
      building = command === "build";
    },
    // 組み立てでは、読むコードがあるかによらず先に読み、文書を取れなければ何も出さずに失敗させる
    buildStart() {
      if (building) read();
    },
    resolveId: (id) => (id === ID || id.startsWith(BODY) ? `\0${id}` : null),
    load(id) {
      if (id.startsWith(`\0${BODY}`)) {
        const body = read().contents.bodies[id.slice(BODY.length + 1)] ?? "";
        // 検索で見る文字もここで作る。ブラウザーで全部の文書を解析すると、数秒のあいだ入力が止まる
        return `export default ${JSON.stringify(body)};\nexport const texts = ${JSON.stringify(helpTexts(body))};`;
      }
      if (id !== `\0${ID}`) return null;
      const { contents, images } = read();
      const { bodies, ...data } = contents;
      const files = [...images];
      return [
        ...files.map(([, file], at) => `import image${at} from ${JSON.stringify(`${file}?url&no-inline`)};`),
        ...Object.entries(data).map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`),
        `export const bodies = {${Object.keys(bodies).map((body) => `${JSON.stringify(body)}: () => import(${JSON.stringify(`${BODY}${body}`)})`).join(", ")}};`,
        `export const images = {${files.map(([key], at) => `${JSON.stringify(key)}: image${at}`).join(", ")}};`,
      ].join("\n");
    },
  };
}

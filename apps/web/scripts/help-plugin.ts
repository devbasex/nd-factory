import { type HelpContents, readHelp } from "@nd-factory/contracts/help-docs";
import { join } from "node:path";
import type { Plugin } from "vite";

// ヘルプの目次と本文を virtual:nd-help としてフロントに渡す（docs/nd-factory/help.md の「文書の出し方」）

const ID = "virtual:nd-help";

/** `root` はリポジトリの根、`url` は NDF の文書を取る先（省くと GitHub） */
export function helpPlugin(root = join(import.meta.dirname, "../../.."), url?: string): Plugin {
  let help: HelpContents | undefined;
  const read = () => (help ??= readHelp(root, url));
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
    resolveId: (id) => (id === ID ? `\0${ID}` : null),
    load: (id) =>
      id === `\0${ID}`
        ? Object.entries(read())
            .map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`)
            .join("\n")
        : null,
  };
}

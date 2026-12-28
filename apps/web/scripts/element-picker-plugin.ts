import { dirname, resolve } from "node:path";
import { build, type Plugin, type Rollup } from "vite";

// 共有文書の枠の中で動く、要素を選ぶ部品（src/screens/documents/element-picker.ts）を 1 つの文字列に束ね、
// virtual:nd-element-picker としてフロントに渡す。枠は外の資源を読めないので、srcdoc の中に入れる（docs/nd-factory/element-pick.md）

const ID = "virtual:nd-element-picker";
const SOURCE = resolve(import.meta.dirname, "../src/screens/documents/element-picker.ts");

async function pickerCode(): Promise<string> {
  const result = (await build({
    configFile: false,
    root: dirname(SOURCE),
    logLevel: "warn",
    publicDir: false,
    build: { write: false, lib: { entry: SOURCE, formats: ["iife"], name: "ndElementPicker", fileName: () => "element-picker.js" } },
  })) as Rollup.RollupOutput[];
  return result.flatMap((r) => r.output.map((o) => (o.type === "chunk" ? o.code : ""))).join("");
}

export function elementPickerPlugin(): Plugin {
  return {
    name: "nd-element-picker",
    resolveId: (id) => (id === ID ? `\0${ID}` : null),
    async load(id) {
      if (id !== `\0${ID}`) return null;
      this.addWatchFile(SOURCE);
      return `export default ${JSON.stringify(await pickerCode())};`;
    },
  };
}

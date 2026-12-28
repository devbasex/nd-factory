import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// 手元の会話のモジュールの領域（src/modules/local/parts/<領域>.ts）を集めた生成物を作る。
// 生成物が衝突で壊れていても作り直せるよう、src の値を読み込まない

const LOCAL_DIR = fileURLToPath(new URL("../src/modules/local", import.meta.url));

// 領域のファイルが書き出せる名前。どれも、無い領域があってよい（中身の決まりは src/modules/local/index.ts）
const EXPORTS = ["machineRoutes", "handlers", "TARGETLESS_OPERATIONS"];

export async function buildLocalParts(mode: "write" | "check", dir = LOCAL_DIR): Promise<void> {
  const parts = await Promise.all(
    (await readdir(join(dir, "parts"))).sort().map(async (file) => {
      const area = /^([a-z][a-z0-9-]*)\.ts$/.exec(file)?.[1];
      if (area === undefined) throw new Error(`置き場に合わない名前のファイル: ${file}`);
      const text = await readFile(join(dir, "parts", file), "utf8");
      const exported = [...text.matchAll(/^export (?:(?:async function|function|const|type) (\w+))?/gm)].map((match) => match[1] ?? match[0]);
      const unknown = exported.filter((name) => !EXPORTS.includes(name));
      if (exported.length === 0 || unknown.length > 0) throw new Error(`領域のファイルが書き出せるのは ${EXPORTS.join("・")} だけ: ${file}（${unknown.join("・") || "書き出しが無い"}）`);
      return { area, name: area.replace(/-([a-z0-9])/g, (_, head: string) => head.toUpperCase()), exported };
    }),
  );
  const having = (name: string) => parts.filter(({ exported }) => exported.includes(name));
  const text = [
    "// src/modules/local/parts/ から scripts/build-local-parts.ts が作る。手で直さない",
    "",
    `import type { Handler } from "@nd-factory/core/dispatch";`,
    `import type { LocalDeps } from "./deps.ts";`,
    ...parts.map(({ area, name }) => `import * as ${name} from "./parts/${area}.ts";`),
    "",
    "export const machineRoutes = (deps: LocalDeps) => ({",
    ...having("machineRoutes").map(({ name }) => `  ...${name}.machineRoutes(deps),`),
    "});",
    "",
    "export const handlers = (deps: LocalDeps): Readonly<Record<string, Handler>> => ({",
    ...having("handlers").map(({ name }) => `  ...${name}.handlers(deps),`),
    "});",
    "",
    "export const TARGETLESS_OPERATIONS: readonly string[] = [",
    ...having("TARGETLESS_OPERATIONS").map(({ name }) => `  ...${name}.TARGETLESS_OPERATIONS,`),
    "];",
    "",
  ].join("\n");
  const output = join(dir, "parts.generated.ts");
  if (mode === "write") await writeFile(output, text);
  else if ((await readFile(output, "utf8").catch(() => "")) !== text) throw new Error(`生成物が古い: ${output}（npm run generate で直す）`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await buildLocalParts(process.argv[2] === "check" ? "check" : "write");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

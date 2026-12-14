import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { readSessionFiles } from "../src/session-image.ts";

// `src/main.ts` を Node.js 24 の ESM の 1 ファイル（`dist/nd-runtime.mjs`）に束ねる。
// package.json の版を定数として入れる（ヘッダ `ND-Runtime-Version` と `--version` の値）

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function bundle(opts: { outfile?: string } = {}): Promise<void> {
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { version: string };
  await build({
    // 入口は main を呼ぶだけの短い文にする（main.ts を読み込むだけでは何も動かさず、テストで安全に読める）
    stdin: {
      contents: 'import { main } from "./src/main.ts";\nprocess.exitCode = await main(process.argv.slice(2), process.env);\n',
      resolveDir: root,
      sourcefile: "entry.ts",
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: opts.outfile ?? join(root, "dist", "nd-runtime.mjs"),
    // Swift のヘルパーのソースは文字列の定数として入れる（利用者の手元で `swiftc` がビルドする）
    define: {
      __ND_RUNTIME_VERSION__: JSON.stringify(pkg.version),
      __ND_SE_HELPER_SOURCE__: JSON.stringify(await readFile(join(root, "helpers", "se-helper.swift"), "utf8")),
      // セッションのコンテナのイメージを、利用者の Docker が組み立てるためのファイル
      __ND_SESSION_FILES__: JSON.stringify(await readSessionFiles()),
    },
    // CommonJS の部品（`ws`）が Node.js の組み込みを `require` で読むため、ESM の出力に `require` を用意する
    banner: { js: 'import { createRequire as __ndCreateRequire } from "node:module";\nconst require = __ndCreateRequire(import.meta.url);' },
    legalComments: "none",
    logLevel: "warning",
  });
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await bundle();
}

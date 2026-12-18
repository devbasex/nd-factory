import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

// セッションのエディターのページ（docs/nd-factory/detail/session-editor.md の「エディターのページ」）を dist/editor に出す。
// 中身は読み込むページ（index.html と loader.js）・VS Code の画面の頭に差し込む frame.js・Service Worker（sw.js）だけで、
// VS Code の画面のファイルは中継を通してコンテナの code-server から読む。スタックは、この置き場を画面と別の置き場へ載せる（画面の置き場には載せない）

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const EDITOR_DIST = resolve(ROOT, "dist/editor");

/** 読み込むページ。スタイルとスクリプトは CSP（'self' だけ）に合わせて、別のファイルから読む */
export const EDITOR_INDEX_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
  </head>
  <body>
    <script src="/loader.js"></script>
  </body>
</html>
`;

const ENTRIES = { loader: "loader.ts", frame: "frame.ts", sw: "service-worker.ts" } as const;

async function bundle(name: keyof typeof ENTRIES): Promise<void> {
  await build({
    configFile: false,
    root: ROOT,
    logLevel: "warn",
    publicDir: false,
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      outDir: EDITOR_DIST,
      emptyOutDir: false,
      lib: { entry: resolve(ROOT, "src/editor-page", ENTRIES[name]), formats: ["iife"], name: `ndEditor_${name}`, fileName: () => `${name}.js` },
    },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await mkdir(EDITOR_DIST, { recursive: true });
    for (const name of Object.keys(ENTRIES) as (keyof typeof ENTRIES)[]) await bundle(name);
    await writeFile(join(EDITOR_DIST, "index.html"), EDITOR_INDEX_HTML);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

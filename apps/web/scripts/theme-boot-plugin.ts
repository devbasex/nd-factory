import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type Plugin, transformWithOxc } from "vite";

// 開いた直後に別の配色テーマの色を出さないよう、端末に控えたテーマを付けるスクリプト（src/ui/theme-boot.ts）を、
// フロントの束ねと別の 1 つのファイルにして <head> の先頭から同期で読ませる。インラインのスクリプトにしないのは、フロントの CSP に
// 'unsafe-inline' もハッシュも足さずに済ませるため（docs/nd-factory/detail/web-foundation.md の「配色テーマ」）。
// ビルドでは名前に中身の要約値を入れて assets/ に出し（配信のキャッシュの消去が要らない）、開発のサーバーでは決まった名前で返す

const SOURCE = resolve(import.meta.dirname, "../src/ui/theme-boot.ts");
const DEV_PATH = "/theme-boot.js";

/** 型を消したスクリプト @internal */
export async function themeBootCode(): Promise<string> {
  const result = await transformWithOxc(await readFile(SOURCE, "utf8"), SOURCE, { lang: "ts" });
  return result.code;
}

export function themeBootPlugin(): Plugin {
  let path = DEV_PATH;
  return {
    name: "nd-theme-boot",
    configureServer(server) {
      server.middlewares.use(DEV_PATH, (_req, res, next) => {
        themeBootCode().then((code) => {
          res.setHeader("content-type", "text/javascript");
          res.end(code);
        }, next);
      });
    },
    async buildStart() {
      if (this.meta.watchMode) return;
      const code = await themeBootCode();
      path = `/assets/theme-boot-${createHash("sha256").update(code).digest("hex").slice(0, 8)}.js`;
      this.emitFile({ type: "asset", fileName: path.slice(1), source: code });
    },
    transformIndexHtml() {
      return [{ tag: "script", attrs: { src: path }, injectTo: "head" }];
    },
  };
}

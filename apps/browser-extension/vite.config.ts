import { defineConfig } from "vite";
import manifest from "./public/manifest.json" with { type: "json" };
import { versionPlugin } from "./scripts/version-plugin.ts";

// 拡張機能を Vite で束ねる。出力は apps/browser-extension/dist で、Chrome の「パッケージ化されていない拡張機能を読み込む」でそのまま入る。
// マニフェストと文言（public/）は、マニフェストのバージョンのほかは、そのまま写る
export default defineConfig({
  root: import.meta.dirname,
  plugins: [versionPlugin()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: `chrome${manifest.minimum_chrome_version}`,
    // 束ねたファイルは手元から読むので、先読みの補いは要らない
    modulePreload: false,
    rolldownOptions: {
      input: {
        popup: `${import.meta.dirname}/${manifest.action.default_popup}`,
        scope: `${import.meta.dirname}/scope.html`,
        background: `${import.meta.dirname}/src/background.ts`,
        page: `${import.meta.dirname}/src/page.ts`,
      },
      // マニフェストと background.ts が、束ねたファイルを名前で指す
      output: { entryFileNames: "[name].js" },
    },
  },
});

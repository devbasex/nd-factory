import { serviceVersion } from "@nd-factory/contracts/git-version";
import react from "@vitejs/plugin-react";
import { join } from "node:path";
import { defineConfig } from "vite";
import { MODULE_LIST } from "./scripts/check-dummy-free.ts";
import { browserExtensionPlugin } from "./scripts/browser-extension-plugin.ts";
import { elementPickerPlugin } from "./scripts/element-picker-plugin.ts";
import { helpPlugin } from "./scripts/help-plugin.ts";
import { moduleListPlugin } from "./scripts/module-list-plugin.ts";
import { stripExamplesPlugin } from "./scripts/strip-examples-plugin.ts";
import { themeBootPlugin } from "./scripts/theme-boot-plugin.ts";

// フロントを Vite で束ねる。出力は apps/web/dist で、配信の置き場へそのまま載せる。
// mode dummy はフロントの状態と手数を確かめるためのビルドで、出力を dist-dummy に分ける
export default defineConfig(({ mode }) => ({
  root: import.meta.dirname,
  // フロントに出す、サービスのバージョンとコミットの番号（src/app/service-version.ts）
  define: { __ND_SERVICE_VERSION__: JSON.stringify(serviceVersion(join(import.meta.dirname, "../.."))) },
  plugins: mode === "dummy" ? [react(), elementPickerPlugin(), browserExtensionPlugin(), helpPlugin(), themeBootPlugin()] : [react(), elementPickerPlugin(), browserExtensionPlugin(), helpPlugin(), themeBootPlugin(), stripExamplesPlugin(), moduleListPlugin(MODULE_LIST)],
  build: {
    outDir: mode === "dummy" ? "dist-dummy" : "dist",
    emptyOutDir: true,
    // Service Worker が事前に保存する一覧の元（scripts/build-sw.ts）
    manifest: mode !== "dummy",
  },
  preview: {
    port: mode === "dummy" ? 4174 : 4173,
    strictPort: true,
  },
}));

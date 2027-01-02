import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig } from "vitest/config";
import { browserExtensionPlugin } from "./apps/web/scripts/browser-extension-plugin.ts";
import { elementPickerPlugin } from "./apps/web/scripts/element-picker-plugin.ts";
import { helpPlugin } from "./apps/web/scripts/help-plugin.ts";
import { localMaxWorkers } from "./tools/test/support/max-workers.ts";

const webPlugins = () => [elementPickerPlugin(), browserExtensionPlugin(), helpPlugin()];

const WEB_LOGIC = "apps/web/test/**/*.test.ts";
const API_UNIT = "apps/api/test/**/*.test.ts";
const API_INTEGRATION = "apps/api/test/**/*.integration.test.ts";
const RUNTIME_UNIT = "apps/nd-runtime/test/**/*.test.ts";
const RUNTIME_INTEGRATION = "apps/nd-runtime/test/**/*.integration.test.ts";
// モジュールを差し替えるか読み込み直すテストは、使い回すとほかのファイルへ漏れ、先に読み込まれたモジュールには効かないので、ファイルごとに分けて打つ
const mockingIn = (include: string, exclude: string[] = []) =>
  globSync(include, { cwd: import.meta.dirname, exclude }).filter((file) => /\bvi\.(mock|doMock|resetModules)\(/.test(readFileSync(join(import.meta.dirname, file), "utf8")));
const webMocking = mockingIn(WEB_LOGIC);
const apiMocking = mockingIn(API_UNIT, [API_INTEGRATION]);
const runtimeMocking = mockingIn(RUNTIME_UNIT, [RUNTIME_INTEGRATION]);
// 差し替えたものを次のテストの前に戻す。時間切れで本体の後片付けが動かなくても、後のテストへ漏れない
const RESTORED = { unstubGlobals: true, unstubEnvs: true, restoreMocks: true };
// 読み込んだモジュールをワーカーの中で使い回す
const SHARED = { isolate: false, ...RESTORED };

// ワークスペースごとのテストを 1 回の `vitest run` で打つ。フロントだけ DOM の環境で動かす。
// 結合のテスト（`*.integration.test.ts`）は実行ファイルを起こすので、vitest.integration.config.ts で別に打つ
export default defineConfig({
  test: {
    // CI は実行機を 1 本のジョブだけで使うので、コアの数だけ並べる
    maxWorkers: process.env.CI ? "100%" : localMaxWorkers(),
    // 一時ファイルをこの実行だけの置き場へ集め、途中で止められた前の実行の残りを始めに消す
    // 本物のホームの nd ランタイムの配布物と設定が、テストの間に変わったら落とす。後片付けは逆の順に動くので、投げても一時ファイルが残らないよう先に並べる
    globalSetup: ["tools/test/support/real-home.ts", "tools/test/support/temp-root.ts"],
    projects: [
      { test: { name: "contracts", include: ["packages/contracts/test/**/*.test.ts"], environment: "node", ...SHARED } },
      { test: { name: "core", include: ["packages/core/test/**/*.test.ts"], environment: "node" } },
      { test: { name: "api", include: [API_UNIT], exclude: [API_INTEGRATION, ...apiMocking], environment: "node", ...SHARED } },
      { test: { name: "api-mocking", include: apiMocking, environment: "node" } },
      { test: { name: "nd-runtime", include: [RUNTIME_UNIT], exclude: [RUNTIME_INTEGRATION, ...runtimeMocking], environment: "node", ...SHARED } },
      { test: { name: "nd-runtime-mocking", include: runtimeMocking, environment: "node" } },
      {
        plugins: webPlugins(),
        test: { name: "web", include: ["apps/web/test/**/*.test.tsx"], environment: "jsdom", setupFiles: ["apps/web/test/support/test-end.setup.ts"], ...RESTORED },
      },
      // 描画をしないテストは、ファイルごとの DOM の準備を省き、モジュールも使い回す。DOM を使うファイルだけが、先頭に `// @vitest-environment jsdom` を書く
      {
        plugins: webPlugins(),
        test: { name: "web-logic", include: [WEB_LOGIC], exclude: webMocking, environment: "node", ...SHARED },
      },
      { plugins: webPlugins(), test: { name: "web-mocking", include: webMocking, environment: "node" } },
      { test: { name: "browser-extension", include: ["apps/browser-extension/test/**/*.test.ts"], environment: "jsdom" } },
      {
        test: {
          name: "infra",
          include: ["infra/test/**/*.test.ts"],
          // 合成の出力は大きいので、実行の終わりを待たず、テストのファイルの終わりに消す
          setupFiles: ["infra/test/temp-dir.setup.ts"],
          isolate: false,
          environment: "node",
          testTimeout: 120_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "tools",
          include: ["tools/test/**/*.test.ts"],
          exclude: ["tools/test/**/*.integration.test.ts"],
          environment: "node",
        },
      },
    ],
  },
});

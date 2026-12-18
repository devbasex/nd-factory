import { defineConfig } from "vitest/config";

// 結合のテスト（実行ファイルを起こす）。`npm run test:integration` で打ち、既定の `npm run test` には含めない
export default defineConfig({
  test: {
    // 一時ファイルをこの実行だけの置き場へ集め、途中で止められた前の実行の残りを始めに消す
    globalSetup: ["tools/test/support/temp-root.ts"],
    name: "integration",
    // nd ランタイムの結合のテストは、セッションのイメージのコンテナと Chromium を起こす（エディターの中継の通し）
    include: ["tools/test/**/*.integration.test.ts", "apps/nd-runtime/test/**/*.integration.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    // 結合のテストのファイルがまだ無くても、`test:integration` を落とさない
    passWithNoTests: true,
  },
});

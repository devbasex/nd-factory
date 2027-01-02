import { defineConfig } from "vitest/config";
import { localMaxWorkers } from "./tools/test/support/max-workers.ts";

// 結合のテスト（実行ファイルを起こす）。`npm run test:integration` で打ち、既定の `npm run test` には含めない
export default defineConfig({
  test: {
    // CI は Vitest の既定のままにする
    ...(process.env.CI ? {} : { maxWorkers: localMaxWorkers() }),
    // 一時ファイルをこの実行だけの置き場へ集め、途中で止められた前の実行の残りを始めに消す
    // 本物のホームの nd ランタイムの配布物と設定が、テストの間に変わったら落とす。後片付けは逆の順に動くので、投げても一時ファイルが残らないよう先に並べる
    globalSetup: ["tools/test/support/real-home.ts", "tools/test/support/temp-root.ts"],
    name: "integration",
    // nd ランタイムの結合のテストは、コンテナを起こす（エディターのファイルの操作の通し）。API の結合のテストは、本物の Claude Code を起こす（コネクタの中継の通し）
    include: ["tools/test/**/*.integration.test.ts", "apps/nd-runtime/test/**/*.integration.test.ts", "apps/api/test/**/*.integration.test.ts"],
    environment: "node",
    testTimeout: 120_000,
    // 結合のテストのファイルがまだ無くても、`test:integration` を落とさない
    passWithNoTests: true,
  },
});

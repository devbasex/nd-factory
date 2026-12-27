import { defineConfig } from "@playwright/test";
import base, { PROD_SERVER, SPEED_SPECS, widthProjects } from "./playwright.config.ts";

// 表示の速さの上限を見る e2e。ほかのテストと並べると、その負荷が測った時間に混ざるので、playwright.config.ts から分けて 1 件ずつ流す。
// project の dependencies で後ろに並べる形は、--shard がシャードごとに依存の側を全件打つので使わない
export default defineConfig({
  testDir: "./e2e",
  testMatch: SPEED_SPECS,
  // 始めに消す置き場を、playwright.config.ts の実行の記録（test-results/）と分ける
  outputDir: "./test-results/speed",
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  // 理由は playwright.config.ts の globalTimeout にある
  globalTimeout: process.env.CI ? 2 * 60_000 : 0,
  workers: 1,
  globalSetup: ["../../tools/test/support/real-home.ts", "../../tools/test/support/temp-root.ts"],
  reporter: "list",
  use: base.use ?? {},
  // 640 px 未満で読むコードが変わる panel-layout-bundle だけを phone でも打つ。スマートフォンの機種の枠では打たない
  projects: widthProjects([], { phone: ["**/panel-layout-bundle.spec.ts"] }),
  webServer: PROD_SERVER,
});

import { defineConfig } from "@playwright/test";
import base, { DUMMY_SERVER, MOBILE_PROJECT, PROD_SERVER, SCREEN_SPECS } from "./playwright.config.ts";

// 主なページのスクリーンショットの比べ（#1273）。文字の描き方は OS とフォントで変わるので、CI の e2e-screens とスクリーンショットの更新は、
// 同じ Playwright のイメージ（ci.yml の e2e-screens の container）の中で打つ。手順は docs/nd-factory/detail/ci-e2e.md の「スクリーンショットの比べ」。
// 差が出たら、前と今のスクリーンショットと差の画像を outputDir に残し、CI が成果物に上げる
export default defineConfig({
  testDir: "./e2e",
  testMatch: SCREEN_SPECS,
  outputDir: "./test-results/screens",
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  globalSetup: ["../../tools/test/support/real-home.ts", "../../tools/test/support/temp-root.ts"],
  reporter: "list",
  use: base.use ?? {},
  projects: [MOBILE_PROJECT],
  webServer: [PROD_SERVER, DUMMY_SERVER],
});

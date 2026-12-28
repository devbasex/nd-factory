import { defineConfig } from "@playwright/test";

// 拡張機能の e2e。束ねた dist/ を、本物の Chromium に入れて打つ（e2e/support/extension.ts）
export default defineConfig({
  testDir: "./e2e",
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  // 並びの理由は apps/web/playwright.config.ts にある
  globalSetup: ["../../tools/test/support/real-home.ts", "../../tools/test/support/temp-root.ts"],
  reporter: "list",
});

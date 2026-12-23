import { defineConfig } from "@playwright/test";

// 検証環境のフロントを、試験用アカウントでサインインして確かめる（docs/nd-factory/verification-browser.md）。
// オーガナイザーが、シークレット VERIFY_BROWSER_LOGIN を渡したセッションで `npm run e2e:verify -w apps/web` と打つ。CI と `npm run e2e` では動かさない。
// ブラウザーは e2e/verify/session.ts が起こすので、ここでは起動の設定を持たない。
// trace・動画・失敗の画像は残さない（token とパスワードが入る）。自動でやり直さない（続けて失敗すると、アカウントが止められうる）
export default defineConfig({
  testDir: "./e2e/verify",
  testMatch: "**/*.verify.ts",
  outputDir: "./test-results/verify",
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 300_000,
  reporter: "list",
  use: { trace: "off", video: "off", screenshot: "off" },
});

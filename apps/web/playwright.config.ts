import { defineConfig, devices } from "@playwright/test";

// フロントの e2e。本番の mode とダミーの mode の 2 組の配信物を vite preview で出す。
// 既定の spec は desktop の枠だけで打ち、phone と tablet の枠は NARROW_SPECS だけを打つ（docs/nd-factory/detail/ci-e2e.md の「幅の枠」）。
// スマートフォンの機種の枠（mobile）は、フロントの崩れの検査（MOBILE_SPECS）だけを打つ。スクリーンショットの比べは playwright.screens.config.ts で打つ。
// 利用者プールと API は試験の中でネットワークの手前で差し替える
const PORT = 4173;
const DUMMY_PORT = 4174;

const WIDTHS = [
  { name: "phone", viewport: { width: 360, height: 780 } },
  { name: "tablet", viewport: { width: 768, height: 1024 } },
  { name: "desktop", viewport: { width: 1280, height: 800 } },
];

/** 表示の速さの上限を見る spec。ほかのテストと並べず、playwright.speed.config.ts で流す */
export const SPEED_SPECS = ["**/local-session-large.spec.ts", "**/local-session-scroll.spec.ts", "**/panel-layout-bundle.spec.ts", "**/session-tabs-speed.spec.ts"];

/** スマートフォンの機種の枠だけで打つ spec。幅の枠では打たない */
export const MOBILE_SPECS = ["**/mobile-layout.spec.ts"];

/** スクリーンショットの比べの spec。文字の描き方が環境で変わるので、決めたイメージの中で playwright.screens.config.ts だけが打つ */
export const SCREEN_SPECS = ["**/mobile-screens.spec.ts"];

const specs = (...names: readonly string[]) => names.map((name) => `**/${name}.spec.ts`);

/** 使う人の主な流れと、手数の目標の場面と、全ページを幅ごとに開く検査。3 つの幅で打つ */
const EVERY_WIDTH_SPECS = specs(
  "signin",
  "signout",
  "approvals",
  "confirm",
  "local-chat",
  "local-question",
  "new-session",
  "session-control",
  "budget",
  "routes",
);

/**
 * desktop のほかに phone と tablet の枠で打つ spec。EVERY_WIDTH_SPECS に、その幅では打ち、ほかの幅では飛ばすテスト（幅の test.skip）を持つものを足す。
 * どの枠でも飛ばしたテストは、まとめのジョブ `e2e` が落とす（e2e/support/executed-tests.ts）
 */
const NARROW_SPECS = {
  phone: [
    ...EVERY_WIDTH_SPECS,
    ...specs(
      "acceptance-tests",
      "activity-bar",
      "approval-panel",
      "beginner-setup",
      "composer-room",
      "delivery-flow",
      "dock-panels",
      "editor-panel",
      "frame",
      "guide-mode",
      "learn-card",
      "local-envs",
      "machine-detach",
      "machine-stop",
      "menu-place",
      "notice-open",
      "own-issues",
      "panel-layout",
      "problem-report",
      "queue-order",
      "safety-card",
      "side-files",
      "side-pane",
    ),
  ],
  tablet: [
    ...EVERY_WIDTH_SPECS,
    ...specs(
      "activity-bar",
      "composer-room",
      "dock-panels",
      "document-list",
      "editor-panel",
      "frame",
      "panel-layout",
      "settings",
      "side-files",
      "side-pane",
      "side-steady",
      "versions",
    ),
  ],
};

/** 幅の枠。desktop は testIgnore のほかをすべて打ち、phone と tablet は narrow の spec だけを打つ。narrow に無い枠は作らない */
export const widthProjects = (testIgnore: readonly string[], narrow: Readonly<Record<string, readonly string[]>>) =>
  WIDTHS.flatMap(({ name, viewport }) => {
    const project = { name, testIgnore: [...testIgnore], use: { ...devices["Desktop Chrome"], viewport } };
    if (name === "desktop") return [project];
    const testMatch = narrow[name];
    return testMatch === undefined ? [] : [{ ...project, testMatch: [...testMatch] }];
  });

/**
 * スマートフォンの機種の枠（幅 412 px）。幅を変えるだけの phone と違い、モバイルの表示（isMobile）・タッチ（hasTouch）・端末の倍率を真似る。
 * 手数の目標の場面を打たないので、待ち時間の記録の幅に数えない（metadata.budgetScenes）
 */
export const MOBILE_PROJECT = {
  name: "mobile",
  metadata: { budgetScenes: false },
  use: { ...devices["Pixel 7"] },
};

/** タッチの端末の枠だけで打つ spec。幅の枠では打たない */
export const TOUCH_SPECS = ["**/panel-layout-touch.spec.ts"];

/**
 * タッチの端末の枠。パネルの配置を描く幅（1024 px 以上）で、指の操作（hasTouch）を持つタブレットを真似る。Dockview のタッチの操作を確かめる
 * （docs/nd-factory/panel-layout.md）。手数の目標の場面を打たないので、待ち時間の記録の幅に数えない
 */
const TOUCH_PROJECT = {
  name: "touch",
  metadata: { budgetScenes: false },
  use: { ...devices["Desktop Chrome"], viewport: { width: 1194, height: 834 }, hasTouch: true },
};

/** Chromium でないブラウザーの枠だけで打つ spec。幅の枠では打たない */
const OTHER_BROWSER_SPECS = ["**/editor-paste-denied.spec.ts"];

/**
 * ブラウザーで振る舞いが分かれる所だけを打つ、WebKit と Firefox の枠。ブラウザーは CI の Playwright のイメージに入っている。
 * 手数の目標の場面を打たないので、待ち時間の記録の幅に数えない
 */
const OTHER_BROWSER_PROJECTS = (["webkit", "firefox"] as const).map((name) => ({
  name,
  metadata: { budgetScenes: false },
  testMatch: OTHER_BROWSER_SPECS,
  use: { ...devices[name === "webkit" ? "Desktop Safari" : "Desktop Firefox"], viewport: { width: 1280, height: 800 } },
}));

/** ダミーの mode の配信物を出すサーバー */
export const DUMMY_SERVER = {
  command: "npx vite build --mode dummy && npx vite preview --mode dummy",
  cwd: import.meta.dirname,
  url: `http://localhost:${DUMMY_PORT}`,
  reuseExistingServer: !process.env.CI,
  timeout: 120_000,
};

/** 本番の mode の配信物を出すサーバー */
export const PROD_SERVER = {
  command: "npm run build && npm run preview",
  cwd: import.meta.dirname,
  url: `http://localhost:${PORT}`,
  reuseExistingServer: !process.env.CI,
  timeout: 120_000,
};

export default defineConfig({
  testDir: "./e2e",
  // 枠ごとの testIgnore がこの値に代わるので、幅の枠は外す spec を widthProjects に渡す
  testIgnore: [...SPEED_SPECS, ...SCREEN_SPECS],
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  // CI だけの実行全体の上限。ジョブの時間切れで取り消されると報告が残らないので、その前に Playwright を失敗で終わらせる。
  // ほかの手順と足してジョブの上限に収まることは、tools/test/ci-definition.test.ts が確かめる
  globalTimeout: process.env.CI ? 8 * 60_000 : 0,
  // 手数の目標の待ち時間は、始めに前の記録を消し（timings-setup.ts）、終わりに 1 つにまとめて場面と幅の不足で落とす（merge-timings.ts）。
  // 確かめる範囲は ND_TIMINGS_SCOPE（full が既定。--shard・--project・--grep などで絞るときは partial）で指定する
  // temp-root.ts は、ブラウザーの一時ファイルをこの実行だけの置き場へ集め、途中で止められた前の実行の残りを始めに消す
  // real-home.ts は、本物のホームの nd ランタイムの配布物と設定が e2e の間に変わったら落とす
  globalSetup: ["../../tools/test/support/real-home.ts", "../../tools/test/support/temp-root.ts", "./e2e/support/timings-setup.ts"],
  globalTeardown: "./e2e/support/merge-timings.ts",
  reporter: [
    ["list"],
    ...(process.env.CI
      ? [["html", { open: "never" }] as const, ["json", { outputFile: "test-results/e2e-report.json" }] as const]
      : []),
    ["./e2e/support/timings-reporter.ts"],
  ],
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: "ja-JP",
    // 差し替えたネットワークを Service Worker が通り抜けないようにする。使う spec だけが許す
    serviceWorkers: "block",
    trace: "retain-on-failure",
  },
  projects: [
    ...widthProjects([...SPEED_SPECS, ...MOBILE_SPECS, ...SCREEN_SPECS, ...TOUCH_SPECS, ...OTHER_BROWSER_SPECS], NARROW_SPECS),
    { ...MOBILE_PROJECT, testMatch: MOBILE_SPECS },
    { ...TOUCH_PROJECT, testMatch: TOUCH_SPECS },
    ...OTHER_BROWSER_PROJECTS,
  ],
  webServer: [PROD_SERVER, DUMMY_SERVER],
});

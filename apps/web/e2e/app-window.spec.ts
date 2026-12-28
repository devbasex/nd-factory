import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { chromium, expect, test } from "@playwright/test";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";
import { paneled } from "./support/panel.ts";

// アプリとして開く（#1323）。インストール済みの Chrome のアプリの窓は、同じプロファイルのタブと保存（IndexedDB・Cookie）を共有し、
// 開くのは URL だけである。同じ端末の新しい窓へ URL だけを渡して、開いていたページとサインインがそのまま出ることを確かめる。
// 窓の種類（タブかアプリの窓か）は試験のブラウザーでは作れないので、Chrome の判定（DevTools の Installability と同じ値）を CDP で読む

const NETWORK = { loginReady: true, finishLogin: true, samples: true };
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000d002";
const DETAIL = `/p/${PROJECT}/approvals/${APPROVAL}`;
const MATERIAL = "main [data-material]";

// 判定は新しい headless（channel chromium）の、シークレットでないプロファイルでだけ出る。既定の headless は空を返し、試験の文脈はシークレットとして指摘される
test("Chrome がインストールできると判じ、指摘を出さない", async ({ baseURL }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "判定は画面の幅で変わらないので、1 つの幅で見る");
  await mkdir(testInfo.outputDir, { recursive: true });
  const profile = await mkdtemp(join(testInfo.outputDir, "profile-"));
  const context = await chromium.launchPersistentContext(profile, { channel: "chromium", serviceWorkers: "block" });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await stubNetwork(page, NETWORK);
    await page.goto(baseURL!);
    const cdp = await context.newCDPSession(page);
    const { url, errors } = await cdp.send("Page.getAppManifest");
    expect(url).toMatch(/\/manifest\.webmanifest$/);
    expect(errors).toEqual([]);
    expect((await cdp.send("Page.getInstallabilityErrors")).installabilityErrors).toEqual([]);
  } finally {
    await context.close();
  }
});

test("開いていた承認資料の URL を別の窓で開くと、サインインし直さずに同じページが出る", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, NETWORK);
  await signIn(page, DETAIL);
  await expect(page.locator(MATERIAL)).toBeVisible();
  // 640 px 以上では、承認待ちの詳細の URL にそろう
  await expect(page).toHaveURL(`${baseURL}${paneled(page.viewportSize()!) ? `/approvals?item=approval%3A${APPROVAL}` : DETAIL}`);

  // アプリの窓が受け取るのは、タブで開いていた URL だけ
  const app = await page.context().newPage();
  const appRec = await stubNetwork(app, NETWORK);
  await app.goto(page.url());
  await expect(app.locator(MATERIAL)).toBeVisible();
  await expect(app.locator('[data-state="signin"]')).toHaveCount(0);
  expect(appRec.authorize).toHaveLength(0);
  expect(rec.authorize).toHaveLength(1);

  await app.goto("/me?item=profile");
  await expect(app.getByText(USER_ID)).toBeVisible();
});

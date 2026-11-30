import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";

// 設定の画面を、生成したサンプルのダミーで通して確かめる。R14 自分の設定（#28 の受け入れ条件 16）。
// empty の見本は、呼び名が未設定でサインインの手段が 1 つだけの利用者（packages/contracts/src/operations/users.ts）

const DUMMY = "http://localhost:4174";

const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("R14 は、つなぐアカウントを確認のダイアログで出し、「つなぐ」を押したときだけ結ぶ", async ({ page }) => {
  await page.goto(`${DUMMY}/me?scenario=empty`);
  // 最後の 1 つの手段には「外す」を出さない
  const google = main(page).locator('[data-login="google"]');
  await expect(google).toContainText("ops@example.com");
  await expect(google.getByRole("button", { name: "外す" })).toHaveCount(0);

  // IdP から戻った後の確認のダイアログ。「やめる」なら結ばない
  await button(page, "GitHub をつなぐ").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("ops@example.com");
  await dialog.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(main(page).locator('[data-part="link-note"]')).toHaveCount(0);

  // 読み込み直しても、確認のダイアログを出し直す
  await button(page, "GitHub をつなぐ").click();
  await expect(page.getByRole("dialog")).toContainText("ops@example.com");
  await page.reload();
  await expect(page.getByRole("dialog")).toContainText("ops@example.com");
  await page.getByRole("dialog").getByRole("button", { name: "つなぐ", exact: true }).click();
  await expect(main(page).locator('[data-part="link-note"]')).toHaveText("サインインの手段をつなぎました");
  expect(await smallTargets(page)).toEqual([]);
});

test("R14 の委任の発行のダイアログは token を 1 度だけ出し、閉じた後の画面に出さない", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  await expect(main(page).locator("[data-delegation]").first()).toBeVisible();
  await button(page, "委任を発行する").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("クライアントの名前").fill("acme-ci");
  await dialog.getByRole("checkbox").first().check();
  await dialog.getByRole("button", { name: "発行する", exact: true }).click();

  const issued = page.getByRole("dialog");
  await expect(issued.locator('[data-part="token"]')).toHaveText("example-delegation-token-1");
  await issued.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("example-delegation-token-1")).toHaveCount(0);
  await expect(main(page).locator('[data-part="token"]')).toHaveCount(0);
});

test("R14 で今サインインしている手段を外すと、確認の後にサインインの画面へ移る", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  const google = main(page).locator('[data-login="google"]');
  await expect(google).toContainText("ops@example.com");
  await google.getByRole("button", { name: "外す", exact: true }).click();

  // 「やめる」なら外さず、R14 に留まる
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("この端末からサインアウトします");
  await dialog.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(`${DUMMY}/me`);

  await google.getByRole("button", { name: "外す", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "外す", exact: true }).click();
  await expect(page).toHaveURL(`${DUMMY}/signin`);
  await expect(page.getByRole("button", { name: "サインインする", exact: true })).toBeVisible();
});

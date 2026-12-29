import { expect, test } from "@playwright/test";
import { firstSetupWorld } from "./support/first-setup.ts";
import { serveLocal } from "./support/local-server.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// ビギナーモードのセットアップ（#1708、docs/nd-factory/beginner-mode.md の「セットアップ」）の、スマートフォンの幅の配置と、GitHub のページを新しいタブで開く動き。
// 進め方の選び方・ステップの順・出し分けは、単体テストの test/setup-app.test.tsx が見る

test("進め方を選ぶ所から PC の登録まで、どのステップも横にはみ出さず、GitHub のページは新しいタブで開いて元のステップが残る", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "狭い幅だけで見る");
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = await firstSetupWorld(page);
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "guide.beginner_mode", on: true }] } };
  world.replies["users.get"] = { ok: true, item: { ...SELF, guide_mode: "standard", guide_mode_chosen: false } };
  world.replies["users.update"] = { ok: true, item: { version: 2 } };
  await serveLocal(page, world);
  await signIn(page, "/");
  const current = page.locator('[data-setup-step][aria-current="step"]');
  const sound = async (scene: string) => expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), scene).toBe(true);
  await page.getByRole("radio", { name: /^ビギナーモード/ }).check();
  await expect(page.locator('[data-part="setup-preparations"]')).toBeVisible();
  await sound("用意するもの");
  await page.getByRole("button", { name: "セットアップへ進む" }).click();
  await current.getByRole("button", { name: "作成", exact: true }).click();
  await current.getByRole("button", { name: "これから作成する" }).click();
  await sound("アカウント");
  await current.getByRole("button", { name: "アカウントを作成した" }).click();

  await page.context().route("https://github.com/new**", (route) => route.fulfill({ contentType: "text/html", body: "<title>作り物</title>" }));
  const created = page.context().waitForEvent("page");
  await current.getByRole("button", { name: "GitHub で作成" }).click();
  expect(new URL((await created).url()).pathname).toBe("/new");
  await expect(current).toHaveAttribute("data-setup-step", "repository");
  await sound("リポジトリ");
  await current.getByRole("button", { name: "リポジトリを作成した" }).click();
  await expect(current.getByRole("img", { name: /Only select repositories.*my-first-app/ })).toBeVisible();
  await sound("接続");
  await page.locator('[data-setup-step="machine"]').getByRole("button", { name: "PC を登録" }).click();
  await current.getByRole("button", { name: "Windows（WSL2）" }).click();
  await expect(current.locator('[data-part="terminal-steps"]')).toContainText("Ubuntu");
  await sound("PC の登録");
});

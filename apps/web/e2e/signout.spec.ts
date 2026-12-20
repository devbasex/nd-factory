import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { storeCount } from "./support/device-db.ts";
import { AUTH, signIn, stubNetwork } from "./support/network.ts";

// サインアウトの確認（docs/nd-factory/fewer-actions.md の「確認の一覧」31。#1546）。本番の配信物を、利用者プールと API を
// ネットワークの手前で差し替えて通す。送っていない操作が無ければ確認を出さずにすぐサインアウトし、あれば破棄され戻せないので確認を出す

const main = (page: Page) => page.locator("main");
const signoutButton = (page: Page) => main(page).locator('[data-part="signout"]').getByRole("button", { name: "サインアウト", exact: true });

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

// サインアウトの終わり（refresh token の取り消しと、黙ったサインインが「サインインしていない」と答えること）を、利用者プールの偽物に足す
async function fakeSignout(page: Page): Promise<void> {
  await page.route(`${AUTH}/**`, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/oauth2/revoke") return route.fulfill({ status: 200, headers: { "access-control-allow-origin": route.request().headers()["origin"] ?? "*" } });
    if (url.pathname === "/oauth2/authorize" && url.searchParams.get("prompt") === "none") {
      const back = new URL(url.searchParams.get("redirect_uri") ?? "/");
      back.searchParams.set("error", "login_required");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return route.fulfill({ status: 302, headers: { location: back.toString() } });
    }
    return route.fallback();
  });
}

test("送っていない操作が無ければ、確認のダイアログを出さずにすぐサインアウトする", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await fakeSignout(page);
  await signIn(page, "/me?item=teams");
  await expect(signoutButton(page)).toBeEnabled({ timeout: 10_000 });
  await signoutButton(page).click();
  await expect(page).toHaveURL(`${baseURL}/signed-out`);
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  expect(rec.logout).toHaveLength(1);
});

test("送っていない操作があれば、破棄して戻せないことと件数を確認のダイアログに出し、「キャンセル」ならサインインのまま残る", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await fakeSignout(page);
  // チームの作成の答えを返さず、送っている最中の操作を端末に残す（後から足した差し替えが先に当たる）
  await page.route("**/v1/teams/create", () => {});
  await signIn(page, "/me?item=teams");
  // サインインの移動が終わってから、端末のデータを開き終えるのを待つ
  await expect(signoutButton(page)).toBeEnabled({ timeout: 10_000 });
  await expect.poll(() => storeCount(page, "keys"), { timeout: 10_000 }).toBeGreaterThan(0);
  const teams = main(page).locator('[data-item="teams"]');
  await teams.getByRole("button", { name: "チームを作成", exact: true }).click();
  const create = page.getByRole("dialog", { name: "チームを作成" });
  await create.getByRole("textbox").fill("carul");
  await create.getByRole("button", { name: "作成", exact: true }).click();
  await expect.poll(() => storeCount(page, "held"), { timeout: 5_000 }).toBe(1);

  await signoutButton(page).click();
  const dialog = page.getByRole("dialog", { name: "送っていない操作を破棄してサインアウトしますか" });
  await expect(dialog).toContainText("この端末にある送っていない操作 1 件は、サインアウトすると破棄され、戻せません");
  await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(`${baseURL}/me?item=teams`);
  expect(rec.logout).toEqual([]);

  await signoutButton(page).click();
  await page.getByRole("dialog").getByRole("button", { name: "サインアウト", exact: true }).click();
  await expect(page).toHaveURL(`${baseURL}/signed-out`);
  expect(rec.logout).toHaveLength(1);
});

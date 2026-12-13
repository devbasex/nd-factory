import { expect, test } from "@playwright/test";
import { ROUTES } from "../src/routes/route-table.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 画面マップの 17 本のルートと戻り先

const DUMMY = "http://localhost:4174";
const concrete = (path: string) => path.replace(/:\w+/g, "x_1");

const TITLES: Record<string, string> = {
  R1: "サインイン",
  R2: "オーガナイザー",
  R3: "スプリントの一覧",
  R4: "スプリントを始める",
  R5: "スプリントの詳細",
  R6: "承認の詳細",
  R7: "問い",
  R8: "プロジェクトの設定",
  R9: "チーム",
  R10: "プロジェクトを作る",
  R11: "実行の場所",
  R12: "使える量と費用",
  R13: "操作の記録",
  R14: "自分の設定",
  R15: "オーガナイザーの会話",
  R16: "承認待ちの一覧",
  R17: "手元の会話",
};

for (const route of ROUTES) {
  test(`${route.id} ${route.path} を直に開くと画面が出て、押せる要素は 44 px 以上で横にはみ出さない`, async ({ page }) => {
    await page.goto(`${DUMMY}${concrete(route.path)}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLES[route.id]!);
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
    expect(await smallTargets(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

// サインインの後に戻す先から R1 を除く（web-routes.md の「画面マップ」のサインインの戻り）。R1 から入るとオーガナイザー（R2）の / が開く
test("本番の mode でも、サインインを挟んで 17 本の path がそれぞれの画面を出す", async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await signIn(page, "/signin");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLES["R2"]!);
  expect(new URL(page.url()).pathname).toBe("/");
  for (const route of ROUTES.filter((r) => r.id !== "R1")) {
    await page.goto(concrete(route.path));
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLES[route.id]!);
    expect(new URL(page.url()).pathname).toBe(concrete(route.path));
  }
});

test("画面マップに無い path は、履歴を置き換えて / へ移る", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("自分の設定");
  await page.goto(`${DUMMY}/nowhere`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("オーガナイザー");
  expect(new URL(page.url()).pathname).toBe("/");
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe("/me");
});

// ログインをつなぐ戻り先（#4）。サインインしていなければ、認可コードを交換せずに履歴から消してサインインを出す
test("サインインしていない端末で /me/logins/return を開くと、認可コードを交換せずにサインインの画面を出す", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: false });
  await page.goto("/me/logins/return?code=a&state=b");
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/me`);
  expect(rec.token).toHaveLength(0);
  expect(rec.authorize).toHaveLength(0);
});

test("サインインした端末で、保存した流れの無い /me/logins/return を開くと、自分の設定で始め直す案内を出す", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true });
  await signIn(page, "/signin");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLES["R2"]!);
  await page.goto("/me/logins/return?code=a&state=b");
  await expect(page.locator('[data-part="link-note"]')).toHaveText("つなぐ操作が無効になりました。つなぐ操作を始め直してください");
  expect(page.url()).toBe(`${baseURL}/me`);
  expect(rec.api.filter((r) => r.url().includes("/logins/"))).toHaveLength(0);
});

// サインアウトの専用の戻り先（#4）。途中のフラグが無ければ、認可コードを交換せずに捨て、検索の値を履歴から消してサインインを出す
test("サインアウトの途中のフラグが無い端末で /signed-out を開くと、認可コードを交換せずにサインインの画面を出す", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: false });
  await page.goto("/signed-out?code=a&state=b");
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  await expect(page.getByText("共有の端末では、Google や GitHub の側でもサインアウトしてください")).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/signed-out`);
  expect(rec.token).toHaveLength(0);
  expect(rec.authorize).toHaveLength(0);
});

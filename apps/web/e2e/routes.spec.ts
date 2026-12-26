import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { ROUTES } from "../src/routes/route-table.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";
import { paneled } from "./support/panel.ts";

// ルートマップの 19 本のルートと戻り先

const DUMMY = "http://localhost:4174";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const concrete = (path: string) => path.replace(/:\w+\??/g, "x_1");

const TITLES: Record<string, string> = {
  R1: "サインイン",
  R2: "セッション",
  R6: "承認の詳細",
  R9: "設定",
  R14: "設定",
  R16: "承認待ち・問い合わせ",
  R17: "セッション",
  R18: "セットアップ",
  R19: "設定",
  R20: "PC を登録",
  R22: "文書",
  R23: "設定",
  // 読めないときの題。読めたときは、テーマの名前になる
  R24: "テーマ",
  R25: "過去のセッション",
  R26: "設定",
  R27: "設定",
  R28: "設定",
  R29: "PC の Chrome の接続",
  R30: "ヘルプ",
};
const SAMPLE_TITLES: Record<string, string> = { ...TITLES, R24: themesGetDoc.normal[0]!.item.name };
/** 開いた後のルート。640 px 以上では、R6 は R16 の ?item= の URL にそろい、承認待ちの詳細のタブで開く（docs/nd-factory/panel-layout-waiting.md の「詳細の URL と戻る」） */
const shownAs = (id: string, page: Page): string => (id === "R6" && page.viewportSize()!.width >= 640 ? "R16" : id);

for (const route of ROUTES) {
  test(`${route.id} ${route.path} を直に開くとページが出て、押せる要素は下限の大きさ以上で、ボタンと見出しの文言も画面も横にはみ出さない`, async ({ page }) => {
    await page.goto(`${DUMMY}${concrete(route.path)}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(SAMPLE_TITLES[shownAs(route.id, page)]!);
    await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
    expect(await smallTargets(page)).toEqual([]);
    expect(await overflowingLabels(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

// サインインの後に戻す先から R1 を除く（web-routes.md の「ルートマップ」のサインインの戻り）。R1 から入ると最初のページ（R2）の / が開く
test("本番の mode でも、サインインを挟んで 19 本の path がそれぞれのページを出す", async ({ page }) => {
  // 設定の「SaaS 管理」（R26）は SaaS オーナーにだけ出るので、SaaS オーナーとしてサインインする
  const owner = { ...SELF, saas_admin: { environment_kind: "development" } };
  await stubNetwork(page, { loginReady: true, finishLogin: true, answer: (op) => (op === "users.get" ? { status: 200, json: [{ ok: true, item: owner }] } : undefined) });
  await signIn(page, "/signin");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLES["R2"]!);
  expect(new URL(page.url()).pathname).toBe("/");
  for (const route of ROUTES.filter((r) => r.id !== "R1")) {
    const shown = ROUTES.find((r) => r.id === shownAs(route.id, page))!;
    await page.goto(concrete(route.path));
    // 640 px 以上では、文書を指さない R22 はサイドバーに一覧を出し、前の R17 で開いた会話をページに残す（docs/nd-factory/detail/side-documents.md）
    const listed = route.id === "R22" && paneled(page.viewportSize()!);
    // パネルの配置では、開いたままの承認待ちの詳細の見出しも並ぶ
    await expect(page.getByRole("heading", { level: 1, name: TITLES[listed ? "R17" : shown.id]!, exact: true })).toBeVisible();
    if (listed) await expect(page.getByRole("navigation", { name: "文書の一覧", exact: true })).toBeVisible();
    expect(new URL(page.url()).pathname).toBe(concrete(shown.path));
  }
});

test("ルートマップに無い path は、履歴を置き換えて / へ移る", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("設定");
  await page.goto(`${DUMMY}/nowhere`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("セッション");
  expect(new URL(page.url()).pathname).toBe("/");
  await page.goBack();
  expect(new URL(page.url()).pathname).toBe("/me");
});

// やめたページの古い URL（web-routes.md の「やめるルート」）。ヘッダーのチームを、そのプロジェクトのチームに切り替える（#632）
for (const path of ["", "/start", "/sprints/spr_01935b4e-7c2a-7d10-8f3e-00000000d001"]) {
  test(`プロジェクトのページの古い URL（/p/:projectId${path}）は、そのチームのセッションの一覧へ移る`, async ({ page }) => {
    await page.goto(`${DUMMY}/p/${PROJECT_A}${path}`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("セッション");
    expect(new URL(page.url()).pathname).toBe("/");
    await expect(page.locator(".nd-teams > button")).toContainText("acme");
    await expect(page.locator(".nd-teams > button")).not.toContainText("すべてのチーム");
  });
}

// ログインをつなぐ戻り先（#4）。サインインしていなければ、認可コードを交換せずに履歴から消してサインインを出す
test("サインインしていない端末で /me/logins/return を開くと、認可コードを交換せずにサインインのページを出す", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: false });
  await page.goto("/me/logins/return?code=a&state=b");
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/me?item=logins`);
  expect(rec.token).toHaveLength(0);
  expect(rec.authorize).toHaveLength(0);
});

test("サインインした端末で、保存した流れの無い /me/logins/return を開くと、アカウントの設定で始め直す案内を出す", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true });
  await signIn(page, "/signin");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(TITLES["R2"]!);
  await page.goto("/me/logins/return?code=a&state=b");
  await expect(page.locator('[data-part="link-note"]')).toHaveText("連携の操作が無効になりました。連携をやり直してください");
  expect(page.url()).toBe(`${baseURL}/me?item=logins`);
  expect(rec.api.filter((r) => r.url().includes("/logins/"))).toHaveLength(0);
});

// サインアウトの専用の戻り先（#4）。途中のフラグが無ければ、認可コードを交換せずに捨て、検索の値を履歴から消してサインインを出す
test("サインアウトの途中のフラグが無い端末で /signed-out を開くと、認可コードを交換せずにサインインのページを出す", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: false });
  await page.goto("/signed-out?code=a&state=b");
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  await expect(page.getByText("共有の端末では、Google や GitHub の側でもサインアウトしてください")).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/signed-out`);
  expect(rec.token).toHaveLength(0);
  expect(rec.authorize).toHaveLength(0);
});

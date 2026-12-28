import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { smallTargets } from "./support/measure.ts";
import { CLIENT_ID, stubNetwork } from "./support/network.ts";

// サインインのページの見た目（#718）。中央のカード・縦に同じ幅で並ぶ各社のボタン・古い URL から移ってきたときだけの知らせ

const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
// カードの最大の幅（tokens.json の size.card.max）と、狭い幅での左右の余白
const CARD_MAX = 400;
const SIDE = 16;

async function openSignin(page: Page, path = "/", originMoved = false) {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: false, originMoved });
  await page.goto(path);
  await expect(page.locator('[data-state="signin"]')).toBeVisible();
  return rec;
}

test("カードは画面の中央にあり、幅は 400 px 前後で、狭い幅では左右 16 px の余白で幅いっぱいになる。ボタンは縦に同じ幅で並ぶ", async ({ page }) => {
  await openSignin(page);
  const width = page.viewportSize()!.width;
  const card = (await page.locator(".nd-signin-card").boundingBox())!;
  expect(Math.abs(card.x + card.width / 2 - width / 2)).toBeLessThanOrEqual(1);
  expect(card.width).toBeCloseTo(Math.min(CARD_MAX, width - SIDE * 2), 0);

  const google = (await page.getByRole("button", { name: "Google でサインイン" }).boundingBox())!;
  const github = (await page.getByRole("button", { name: "GitHub でサインイン" }).boundingBox())!;
  expect(github.x).toBeCloseTo(google.x, 0);
  expect(github.width).toBeCloseTo(google.width, 0);
  // 縦に並び、間は 8 px 以上空く
  expect(github.y - (google.y + google.height)).toBeGreaterThanOrEqual(8);
  // ボタンはカードの中身の幅いっぱい
  expect(google.width).toBeGreaterThan(card.width - 64);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

test("製品の名前とロゴの下に見出しと説明があり、各社のボタンはロゴと各社の色を持つ", async ({ page }) => {
  await openSignin(page);
  const card = page.locator(".nd-signin-card");
  await expect(card.locator(".nd-signin-brand")).toHaveText("nd-factory");
  await expect(card.getByRole("heading", { level: 1 })).toHaveText("サインイン");
  const google = page.getByRole("button", { name: "Google でサインイン", exact: true });
  const github = page.getByRole("button", { name: "GitHub でサインイン", exact: true });
  await expect(google.locator("svg")).toBeVisible();
  await expect(github.locator("svg")).toBeVisible();
  // Google は白地に枠、GitHub は黒地に白
  await expect(google).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(google).toHaveCSS("border-top-color", "rgb(116, 119, 117)");
  await expect(github).toHaveCSS("background-color", "rgb(31, 35, 40)");
  await expect(github).toHaveCSS("color", "rgb(255, 255, 255)");
});

test("古い URL から移ってきたときだけ、カードの上に知らせを出し、キーボードで閉じられる。印のクエリは URL から消す", async ({ page }) => {
  await openSignin(page, "/?moved=1", true);
  const note = page.getByRole("note");
  await expect(note).toContainText("URL が変わりました");
  await expect(page).toHaveURL((url) => !url.searchParams.has("moved"));
  const noteBox = (await note.boundingBox())!;
  const cardBox = (await page.locator(".nd-signin-card").boundingBox())!;
  expect(noteBox.y + noteBox.height).toBeLessThanOrEqual(cardBox.y);

  await page.getByRole("button", { name: "閉じる" }).focus();
  await page.keyboard.press("Enter");
  await expect(note).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();

  // 移した設置でも、新しい URL を直に開いたときは出さない
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  await expect(page.getByRole("note")).toHaveCount(0);
});

test("知らせを出したページは、明暗の両方で WCAG 2.2 AA の当たりが無い", async ({ page }) => {
  await openSignin(page, "/?moved=1", true);
  await expect(page.getByRole("note")).toBeVisible();
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), colorScheme).toEqual([]);
  }
});

test("キーボードだけで、Tab で Google のボタンへ移り、Enter でサインインを始められる", async ({ page }) => {
  const rec = await openSignin(page);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "GitHub でサインイン" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect.poll(() => rec.authorize.length).toBe(1);
  expect(rec.authorize[0]?.searchParams.get("identity_provider")).toBe("Google");
});

// サインインの途中で IdP の側に止められた後の抜け道（#1157）。Cookie を消さずに、フロントの操作だけで最初のサインインのページへ戻る
test("IdP の画面で止まった後にページへ戻り、「最初からやり直す」を押すと、Cognito の /logout を通って最初のサインインのページへ戻る", async ({ page, baseURL }) => {
  const rec = await openSignin(page);
  await page.getByRole("button", { name: "Google でサインイン" }).click();
  // 認可の頁で止まる（Google が 403 org_internal を出して nd-factory へ戻さない体）
  await expect.poll(() => rec.authorize.length).toBe(1);
  await expect(page.getByText("sign in")).toBeVisible();
  await page.goBack();
  await expect(page.locator('[data-state="signin"]')).toBeVisible();

  await page.getByRole("button", { name: "サインインを最初からやり直す" }).click();
  await expect(page).toHaveURL(`${baseURL}/signed-out`);
  expect(rec.logout).toHaveLength(1);
  expect(rec.logout[0]?.searchParams.get("client_id")).toBe(CLIENT_ID);
  expect(rec.logout[0]?.searchParams.get("logout_uri")).toBe(`${baseURL}/signed-out`);
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  await expect(page.getByRole("button", { name: "GitHub でサインイン" })).toBeVisible();
  // 認可コードを交換せず、サインインは自動で始めない
  expect(rec.authorize).toHaveLength(1);
  expect(rec.token).toHaveLength(0);

  // Google は断ったアカウントを覚えているので、やり直した後はアカウントを選ぶ画面を出させる
  await page.getByRole("button", { name: "Google でサインイン" }).click();
  await expect.poll(() => rec.authorize.length).toBe(2);
  expect(rec.authorize.map((url) => url.searchParams.get("prompt"))).toEqual([null, "select_account"]);
});

test("IdP が断って error 付きで戻ると、理由と、別の方法と最初からやり直す操作を出し、URL から error を消す", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: false });
  await page.goto("/?error=access_denied&error_description=org_internal&state=example-state");
  await expect(page.locator('[data-part="idp-error"]')).toContainText("サインインが断られました");
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  await expect(page.getByRole("button", { name: "GitHub でサインイン" })).toBeVisible();
  await expect(page.getByRole("button", { name: "サインインを最初からやり直す" })).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/`);
  expect(rec.token).toHaveLength(0);
  expect(rec.api).toHaveLength(0);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), colorScheme).toEqual([]);
  }
  expect(await smallTargets(page)).toEqual([]);
});

test.describe("英語の表示", () => {
  test.use({ locale: "en-US" });

  test("ボタンの文言は各社の言い方で、カードは中央にある", async ({ page }) => {
    await openSignin(page);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Sign in");
    await expect(page.getByRole("button", { name: "Sign in with Google", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in with GitHub", exact: true })).toBeVisible();
    const width = page.viewportSize()!.width;
    const card = (await page.locator(".nd-signin-card").boundingBox())!;
    expect(Math.abs(card.x + card.width / 2 - width / 2)).toBeLessThanOrEqual(1);
  });
});

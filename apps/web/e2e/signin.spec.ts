import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { smallTargets } from "./support/measure.ts";
import { CLIENT_ID, stubNetwork } from "./support/network.ts";

// サインインのページ（#718）の配置と、IdP のページで止まってから「戻る」で戻るやり直し。サインインの主な流れは user-page.spec.ts が見る。
// 文言・知らせの出し分け・断られた理由は test/screens.test.tsx、押した後の送り先と URL から消す値は test/boot.test.ts が見る

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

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

test("カードは画面の中央にあり、各社の色のボタンが縦に同じ幅で並び、知らせはその上に出る。Tab で順に移れ、明暗の両方で WCAG 2.2 AA の当たりが無い", async ({ page }) => {
  await openSignin(page, "/?moved=1&error=access_denied&error_description=org_internal&state=example-state", true);
  const note = page.getByRole("note");
  const card = page.locator(".nd-signin-card");
  const google = page.getByRole("button", { name: "Google でサインイン", exact: true });
  const github = page.getByRole("button", { name: "GitHub でサインイン", exact: true });
  await expect(note).toContainText("URL が変わりました");
  await expect(page.locator('[data-part="idp-error"]')).toBeVisible();
  for (const width of [360, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const [noteBox, cardBox, first, second] = (await Promise.all([note, card, google, github].map((one) => one.boundingBox()))).map((box) => box!) as [DOMRect, DOMRect, DOMRect, DOMRect];
    expect(noteBox.y + noteBox.height, `${width}`).toBeLessThanOrEqual(cardBox.y);
    expect(Math.abs(cardBox.x + cardBox.width / 2 - width / 2), `${width}`).toBeLessThanOrEqual(1);
    expect(cardBox.width, `${width}`).toBeCloseTo(Math.min(CARD_MAX, width - SIDE * 2), 0);
    expect(second.x, `${width}`).toBeCloseTo(first.x, 0);
    expect(second.width, `${width}`).toBeCloseTo(first.width, 0);
    // 縦に並び、間は 8 px 以上空く。ボタンはカードの中身の幅いっぱい
    expect(second.y - (first.y + first.height), `${width}`).toBeGreaterThanOrEqual(8);
    expect(first.width, `${width}`).toBeGreaterThan(cardBox.width - 64);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${width}`).toBe(true);
    expect(await smallTargets(page), `${width}`).toEqual([]);
  }
  // Google は白地に枠、GitHub は黒地に白
  await expect(google).toHaveCSS("background-color", "rgb(255, 255, 255)");
  await expect(google).toHaveCSS("border-top-color", "rgb(116, 119, 117)");
  await expect(github).toHaveCSS("background-color", "rgb(31, 35, 40)");
  await expect(github).toHaveCSS("color", "rgb(255, 255, 255)");
  await google.focus();
  await page.keyboard.press("Tab");
  await expect(github).toBeFocused();
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), colorScheme).toEqual([]);
  }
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

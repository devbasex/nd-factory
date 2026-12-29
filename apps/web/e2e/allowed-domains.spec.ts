import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { DOMAIN, DOMAINS_PAGE, domainsWorld, serverDomains } from "./support/allowed-domains-world.ts";
import { serveLocal, urlOf } from "./support/local-server.ts";
import { oddChoices, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 許可されたドメイン（#770）。ポップアップの止めと、開いたタブの opener・Referer は、本物のブラウザーでだけ確かめられる。
// 確認の出し分けと登録の失敗は test/external-link.test.tsx、会話・文書・NDF の認証の 3 か所のリンクと設定の一覧の操作は test/settings-app.test.tsx が見る

// Playwright は既定でポップアップの止めを切り、既定の headless shell は止めを持たない。普通の Chromium の headless で、止めを効かせて確かめる
test.use({ channel: "chromium", launchOptions: { ignoreDefaultArgs: ["--disable-popup-blocking"] } });

const link = (page: Page, name: string) => page.locator("main").getByRole("button", { name, exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

// 押して開いた新しいタブが、開いた側を触れず、行き先に開いた側の URL を渡していないこと
async function opensTab(page: Page, press: () => Promise<void>) {
  const opened = page.context().waitForEvent("page");
  const requested = page.context().waitForEvent("request", (request) => request.url() === `https://${DOMAIN}/outer`);
  await press();
  const tab = await opened;
  await tab.waitForLoadState();
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  expect((await requested).headers()["referer"]).toBeUndefined();
  await tab.close();
}

// チェックを付けて開く。アプリは登録の結果を待たずにタブを開くので、登録を確かめる前に応答を待つ
async function opensTabAndAllows(page: Page, press: () => Promise<void>) {
  const created = page.waitForResponse((response) => response.url().endsWith("/v1/allowed_domains/create"));
  await opensTab(page, press);
  await (await created).finished();
}

test("長いドメインの一覧と確認のダイアログが崩れず、キーボードだけでチェックを付けて別タブで開ける。次からは確認を出さずに開く", async ({ page }) => {
  const world = domainsWorld();
  world.calls.push({ name: "allowed_domains.create", item: { domain: `*.${`${"long-name".repeat(6)}.`.repeat(3)}example.com` } });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await page.context().route("https://*.example.com/outer", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: "<p>外</p>" }));
  // 明るい配色は全ページの検査（a11y.spec.ts）が見る
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  const sound = async (selector: string) => {
    expect(await fits(page)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    expect((await new AxeBuilder({ page }).include(selector).analyze()).violations).toEqual([]);
  };
  await signIn(page, DOMAINS_PAGE);
  await expect(page.locator("main [data-domain]")).toBeVisible();
  await sound('[data-part="allowed-domains"]');

  await page.goto(urlOf());
  await link(page, "外のサイト").focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toBeVisible();
  await sound("dialog");
  expect(await oddChoices(page)).toEqual([]);
  // 初めのフォーカスは「キャンセル」。Tab を回すとチェックに届き、Space で付けて、「開く」を押せる
  await expect(dialog(page).getByRole("button", { name: "キャンセル" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog(page).getByRole("checkbox")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(dialog(page).getByRole("checkbox")).toBeChecked();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await opensTabAndAllows(page, () => page.keyboard.press("Enter"));
  expect(serverDomains(world)).toContain(DOMAIN);
  await opensTab(page, () => link(page, "外のサイト").click());
  await expect(dialog(page)).toHaveCount(0);
});

test("この試験のブラウザーは、押した操作の外で開くタブを止める（上の試験が、止めの効いた所で通っている）", async ({ page }) => {
  await page.route("https://popup.example.com/", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: '<script>document.title = window.open("about:blank") === null ? "止めた" : "開いた"</script>' }));
  await page.goto("https://popup.example.com/");
  await expect(page).toHaveTitle("止めた");
});

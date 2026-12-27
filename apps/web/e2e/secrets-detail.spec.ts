import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { serveLocal } from "./support/local-server.ts";
import { oddChoices, overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { placesOf } from "./support/secret-eye.ts";
import { PROJECT_IDS, secretRowsWorld } from "./support/secrets-world.ts";

// シークレットの一覧・詳細・値の入れ替えと、すぐ保存・「元に戻す」（docs/nd-factory/secrets-page.md の「ページの形」「すぐ保存するときの決まり」）。
// 見出しの番号は、モックの検査（docs/nd-factory/mock/secrets/check.mjs）の番号である。値は作り物だけを使う

const VALUE = "example-secret-value";
const KEY = "OPENAI_API_KEY";

type Server = ReturnType<typeof secretRowsWorld>;
type Options = NonNullable<Parameters<typeof secretRowsWorld>[0]> & { path?: string };

async function open(page: Page, { path = "/me?item=secrets", ...options }: Options = {}): Promise<Server> {
  const server = secretRowsWorld(options);
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, server.world);
  await signIn(page, path);
  await expect(area(page).locator("[data-secret]")).toHaveCount(server.rows.length);
  return server;
}

const area = (page: Page) => page.locator('main [data-part="secrets"]');
const row = (page: Page, name = KEY) => area(page).locator(`[data-secret="${name}"]`);
const head = (page: Page, name = KEY) => row(page, name).locator("[data-open]");
const part = (page: Page, name: string) => area(page).locator(`[data-save-part="${name}"]`);
const button = (page: Page, name: string) => area(page).getByRole("button", { name, exact: true });
const box = (page: Page, name: string) => area(page).getByRole("checkbox", { name, exact: true });
const newValue = (page: Page) => area(page).getByLabel("新しい値");
const updates = (server: Server) => server.world.calls.filter((call) => call.name === "secrets.update").map((call) => call.item);

/** 変更の応答を待たせる。返す関数で放す */
function holdUpdates(server: Server): () => void {
  let free = () => {};
  server.wait = new Promise((resolve) => (free = resolve));
  return () => {
    server.wait = null;
    free();
  };
}

test("3 値の入れ替え: 一覧から直に開き、空では押せず、終わると欄が消え、値が端末にも HTML にも残らない", async ({ page }) => {
  const server = await open(page);
  await button(page, `${KEY} の値を入れ替える`).click();
  await expect(newValue(page)).toBeFocused();
  await expect(button(page, "入れ替える")).toBeDisabled();
  await newValue(page).fill(VALUE);
  expect(await placesOf(page, VALUE)).toEqual([]);
  await button(page, "入れ替える").click();
  await expect(part(page, "value").getByRole("status")).toHaveText("値を入れ替えました");
  await expect(newValue(page)).toHaveCount(0);
  await expect(part(page, "value")).toContainText("最後に入れ替えた日時: 2026/01/05");
  await expect(button(page, "元に戻す")).toHaveCount(0);
  expect(updates(server)).toEqual([{ holder: "user", secret_id: server.rows[0]!["secret_id"], version: 1, value: VALUE }]);
  expect(await placesOf(page, VALUE)).toEqual([]);
});

test("4・12 渡すプロジェクト: キーボードだけで一覧を開いて変えられる。押すとすぐ保存し、「元に戻す」で戻る。続けて押した分は、遅い応答でも順に送って落とさない", async ({ page }) => {
  const server = await open(page);
  await head(page).focus();
  await page.keyboard.press("Enter");
  await expect(head(page)).toHaveAttribute("aria-expanded", "true");
  await expect(button(page, "保存")).toHaveCount(0);
  await box(page, "acme-api").focus();
  await page.keyboard.press("Space");
  await expect(part(page, "projects").getByRole("status")).toHaveText("acme-api へ渡すようにしました");
  await expect(box(page, "acme-api")).toBeFocused();
  await button(page, "元に戻す").click();
  await expect(part(page, "projects").getByRole("status")).toContainText("この間に開始したセッションがあれば、そこには渡っています");
  await expect(box(page, "acme-api")).not.toBeChecked();
  await expect(box(page, "acme-api")).toBeFocused();
  await expect(button(page, "元に戻す")).toHaveCount(0);

  // 応答を待たせている間に続けて押しても、押したとおりに見え、1 件ずつ前の結果の版で送る
  const free = holdUpdates(server);
  await box(page, "acme-api").click();
  await box(page, "acme-docs").click();
  await expect(part(page, "projects").getByRole("status")).toHaveText("保存しています");
  await expect(head(page)).toContainText("acme-web・acme-api・acme-docs");
  await expect.poll(() => updates(server).length).toBe(3);
  free();
  await expect(part(page, "projects").getByRole("status")).toHaveText("acme-docs へ渡すようにしました");
  expect(updates(server).map((item) => [item["version"], (item["project_ids"] as string[]).length])).toEqual([[1, 2], [2, 1], [3, 2], [4, 3]]);
  expect(server.rows[0]!["project_ids"]).toEqual(Object.values(PROJECT_IDS));
});

test("11 読めなければ「もう一度」を出し、開いた後に切れたら、読めるが変えられない。つながると戻る", async ({ page, context }) => {
  const server = await open(page);
  await head(page).click();
  await context.setOffline(true);
  await expect(area(page).locator('[data-part="lost"]')).toHaveText("接続が切れました。オンラインになると変更できます");
  await expect(area(page).locator("[data-secret]")).toHaveCount(4);
  await expect(area(page).locator("input:enabled")).toHaveCount(0);
  await expect(button(page, "値を入れ替える")).toBeDisabled();
  await expect(button(page, "AWS_CONFIG_FILE の値を入れ替える")).toBeDisabled();
  await expect(button(page, "シークレットを登録")).toBeDisabled();
  await context.setOffline(false);
  await expect(box(page, "acme-api")).toBeEnabled();
  expect(updates(server)).toEqual([]);

  let unread = true;
  await page.route("**/v1/secrets/list", (route) => (unread && route.request().method() === "POST" ? route.abort() : route.fallback()));
  await page.reload();
  await expect(button(page, "もう一度")).toBeVisible();
  await expect(button(page, "シークレットを登録")).toHaveCount(0);
  unread = false;
  await button(page, "もう一度").click();
  await expect(area(page).locator("[data-secret]")).toHaveCount(4);
});

// 幅はこのテストが自分で変えるので、1 つの枠だけで打つ
for (const [locale, colorScheme] of [["ja", "light"], ["en", "dark"]] as const) {
  test(`1280・800・390 px で、一覧・詳細・値の欄・結果・失敗が崩れない（${locale}・${colorScheme}）`, async ({ page }, info) => {
    test.skip(info.project.name !== "desktop", "幅を自分で変える");
    await page.emulateMedia({ colorScheme });
    const server = await open(page, { locale });
    const sound = async (scene: string) => {
      for (const width of [1280, 800, 390]) {
        await page.setViewportSize({ width, height: 844 });
        const at = `${scene} ${width}`;
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), at).toBe(true);
        expect(await area(page).evaluate((e) => [...e.querySelectorAll("*")].filter((one) => one.checkVisibility() && one.getBoundingClientRect().right > e.getBoundingClientRect().right + 1).map((one) => one.outerHTML.slice(0, 80))), at).toEqual([]);
        expect(await smallTargets(page), at).toEqual([]);
        expect(await overflowingLabels(page), at).toEqual([]);
        // 一覧だけの場面には、チェックボックスが無い
        if (scene !== "一覧") expect(await oddChoices(page), at).toEqual([]);
        expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations, at).toEqual([]);
      }
    };
    await expect(area(page)).toContainText(locale === "ja" ? "用途が未入力" : "No purpose yet");
    await sound("一覧");
    await head(page).click();
    await box(page, "acme-api").click();
    await expect(part(page, "projects").getByRole("status")).toContainText(locale === "ja" ? "渡すようにしました" : "Now passed to acme-api");
    await sound("詳細と結果");
    server.refuse.push({ status: 403, reason: "forbidden" });
    await box(page, "acme-docs").click();
    await expect(part(page, "projects").getByRole("alert")).toBeVisible();
    await area(page).locator('[data-edit="value"]').click();
    await area(page).locator("[data-save-field] summary").click();
    await sound("値の欄");
  });
}

import AxeBuilder from "@axe-core/playwright";
import { SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, serveLocal } from "./support/local-server.ts";
import { oddChoices, overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { checkSecretEye, placesOf } from "./support/secret-eye.ts";
import { SECRETS_PROJECT as PROJECT, secretsWorld } from "./support/secrets-world.ts";

// シークレットの登録・変更・削除（F44。docs/nd-factory/detail/secrets.md の「フロント」）。本番の配信のフロントで、キーボードの操作・
// 見た目と、値が端末に残らないことを確かめる。値は作り物だけを使う

const VALUE = "example-secret-value";
const NAME = "ACME_API_KEY";

type Row = Record<string, unknown>;

async function serve(page: Page): Promise<LocalWorld> {
  const world = secretsWorld();
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  return world;
}

const section = (page: Page) => page.locator('main [data-item="secrets"] [data-part="secrets"]');
const search = (page: Page) => section(page).getByLabel(/^(ツールを検索|Search tools)$/);
const toolRow = (page: Page, id: string) => section(page).locator(`[data-tool="${id}"]`);
const register = (page: Page) => section(page).getByRole("button", { name: "登録", exact: true });
const row = (page: Page) => section(page).locator(`[data-secret="${NAME}"]`);
const callsOf = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item as Row);

test("設定の「アカウント」でシークレットを登録・変更・削除でき、値はフロントにも端末にも残らない", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me?item=secrets");
  await expect(section(page)).toContainText("シークレットはまだありません");
  await expect(section(page)).toContainText("次にセッションを開始するか再開したときから渡ります");

  // 登録。欄を開くと見出しへ、戻ると一覧のボタンへフォーカスが移る。一覧に無いものは「その他」から、名前と何のキーかを書く
  await section(page).getByRole("button", { name: "シークレットを登録" }).click();
  await expect(section(page).getByRole("heading", { name: "シークレットを登録" })).toBeFocused();
  await toolRow(page, "other").click();
  await expect(section(page).getByLabel("名前", { exact: true })).toBeFocused();
  await section(page).getByLabel("名前", { exact: true }).fill(NAME);
  await section(page).getByLabel("何のキーか").fill("見本の用途");
  await checkSecretEye(section(page), section(page).getByLabel("値", { exact: true }), VALUE);
  // 入力している間も、値は HTML に出ない
  expect(await placesOf(page, VALUE)).toEqual([]);

  // 書きかけでやめても確かめず、「入力に戻る」で戻せる。書きかけの値は端末に残らない
  await section(page).getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(section(page).getByLabel("値", { exact: true })).toHaveCount(0);
  expect(await placesOf(page, VALUE)).toEqual([]);
  await section(page).getByRole("button", { name: "入力に戻る" }).click();
  await expect(section(page).getByLabel("値", { exact: true })).toHaveValue(VALUE);
  // 渡すプロジェクトの候補が 1 つなので、選んである
  await expect(section(page).getByRole("checkbox", { name: "acme-web" })).toBeChecked();
  expect(await smallTargets(page)).toEqual([]);
  expect(await oddChoices(page)).toEqual([]);
  await section(page).getByRole("button", { name: "登録", exact: true }).click();
  await expect(row(page)).toBeVisible();
  expect(callsOf(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "user", name: NAME, description: "見本の用途", value: VALUE, project_ids: [PROJECT] })]);
  expect(await placesOf(page, VALUE)).toEqual([]);

  // 変更。行を押すと詳細が開き、チェックを押すとすぐ保存する。変えた項目だけを送る
  await row(page).locator("[data-open]").click();
  await section(page).getByRole("checkbox", { name: "いつも渡す" }).uncheck();
  await expect(row(page).locator("[data-open]")).toContainText("開始時に選んだ回だけ渡す");
  await expect(section(page).getByRole("button", { name: "元に戻す" })).toBeVisible();
  expect(callsOf(world, "secrets.update")).toEqual([{ holder: "user", secret_id: expect.any(String), version: 1, delivery: "ask" }]);

  // 削除。確かめてから送る
  await row(page).getByRole("button", { name: "削除", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("発行元のサービスでも無効にしてください");
  await page.getByRole("dialog").getByRole("button", { name: "削除", exact: true }).click();
  await expect(row(page)).toHaveCount(0);
  expect(callsOf(world, "secrets.delete")).toEqual([expect.objectContaining({ holder: "user", version: 2 })]);
});

test("シークレットの一覧と登録の欄は、長い名前でも崩れず、文字の対比を満たし、Esc で戻れる", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const world = await serve(page);
  world.calls.push({ name: "secrets.create", item: { name: `ACME_${"LONG_NAME_".repeat(12)}`, kind: "env", delivery: "always", project_ids: [PROJECT] } });
  const sound = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    expect(await overflowingLabels(page)).toEqual([]);
    expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations).toEqual([]);
  };
  await signIn(page, "/me?item=secrets");
  await expect(section(page).locator("[data-secret]")).toBeVisible();
  await sound();

  const add = section(page).getByRole("button", { name: "シークレットを登録" });
  await add.focus();
  await page.keyboard.press("Enter");
  await sound();
  await toolRow(page, "other").click();
  await section(page).locator('[data-part="secret-more"] > summary').click();
  await section(page).getByLabel("渡し方").selectOption("file");
  await expect(section(page).locator("textarea")).toBeVisible();
  await sound();
  // 書きかけでも確かめずに戻り、「入力に戻る」を出す
  await section(page).getByLabel("渡し方").press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(section(page).getByRole("button", { name: "入力に戻る" })).toBeVisible();
  await sound();
});

test("幅 360 px でも案内と欄が重ならず、矢印キーと Tab だけでツールを選んで、まとめて登録できる", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const world = await serve(page);
  await signIn(page, "/me?item=secrets");
  const add = section(page).getByRole("button", { name: "シークレットを登録" });
  await add.focus();
  await page.keyboard.press("Enter");

  // フォーカスが目当ての要素に来るまで、キーを押して進む
  const goTo = async (target: ReturnType<typeof section>, key = "Tab") => {
    for (let i = 0; i < 40 && !(await target.evaluate((element) => element === document.activeElement)); i++) await page.keyboard.press(key);
    await expect(target).toBeFocused();
  };
  await goTo(search(page));
  await goTo(toolRow(page, "slack"), "ArrowDown");
  await page.keyboard.press("ArrowUp");
  await goTo(toolRow(page, "redash"));
  await page.keyboard.press("Enter");
  await expect(section(page).getByRole("heading", { name: "Redash のシークレットを登録" })).toBeFocused();

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations).toEqual([]);
  // 案内・値・ボタンは、上から順に重ならずに並ぶ
  const boxes = await section(page)
    .locator('[data-part="tool-guide"], [data-entry], .nd-pane-actions')
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect()).map(({ top, bottom }) => ({ top, bottom })));
  expect(boxes).toHaveLength(4);
  for (const [i, box] of boxes.slice(1).entries()) expect(box.top).toBeGreaterThanOrEqual(boxes[i]!.bottom);

  for (const label of ["URL", "API キー"]) {
    await goTo(section(page).getByLabel(label, { exact: true }));
    await page.keyboard.type(VALUE);
  }
  await goTo(register(page));
  await page.keyboard.press("Enter");
  await expect(section(page).locator("[data-secret]")).toHaveCount(2);
  expect(callsOf(world, "secrets.create").map((item) => [item["name"], item["delivery"]])).toEqual([["REDASH_URL", "always"], ["REDASH_API_KEY", "always"]]);
  expect(await placesOf(page, VALUE)).toEqual([]);
});

for (const locale of ["ja", "en"] as const) {
  test(`ツールの一覧は、1280・800・390 px の ${locale} で、どの行も同じ高さ・同じ左端で列がそろい、文が切れない`, async ({ page }) => {
    const world = secretsWorld();
    const user = world.replies["users.get"] as { item: Row };
    user.item["locale"] = locale;
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    await serveLocal(page, world);
    await signIn(page, "/me?item=secrets");
    await expect(section(page)).toBeVisible();
    const visible = () => section(page).locator("[data-tool]:visible").evaluateAll((rows) => rows.map((element) => (element as HTMLElement).dataset["tool"]));
    const fold = section(page).locator('[data-part="tools-elsewhere"]');
    // 幅の境目をまたぐと設定の枠が組み直されるので、幅ごとに開き直す
    for (const [width, columns] of [[1280, 2], [800, 1], [390, 1]] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/me?item=secrets");
      await section(page).getByRole("button", { name: locale === "ja" ? "シークレットを登録" : "Register a secret" }).click();
      await expect(search(page)).toBeInViewport();
      await expect(section(page).locator('[data-tool="aws_sso"] > .nd-note')).toHaveText(locale === "ja" ? "SSO の開始 URL とリージョン" : "SSO start URL and region");
      // 初めに見えるのは登録できるものと「その他」だけ。「その他」は後ろにある
      expect(await visible()).toEqual([...SECRET_TOOLS.filter((tool) => "names" in tool).map((tool) => tool.id), "other"]);
      await fold.locator("summary").click();
      const rows = await section(page)
        .locator("[data-tool]:visible")
        .evaluateAll((all) => all.map((element) => ({ left: element.getBoundingClientRect().left, width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height, cut: [...element.children].some((e) => e.scrollWidth > e.clientWidth) ? element.textContent : null })));
      expect(rows).toHaveLength(SECRET_TOOLS.length + 1);
      expect(new Set(rows.map((r) => r.height)).size, `${width}`).toBe(1);
      expect(new Set(rows.map((r) => Math.round(r.width))).size).toBe(1);
      expect(new Set(rows.map((r) => Math.round(r.left))).size, `${width}`).toBe(columns);
      expect(rows.flatMap((r) => r.cut ?? [])).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await smallTargets(page)).toEqual([]);
      expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations).toEqual([]);
    }
    await fold.locator("summary").click();

    // 畳んだものも、検索では当たる
    await search(page).fill("github");
    expect(await visible()).toEqual(["other", "github"]);
  });
}

const START_URL = "https://acme.awsapps.example/start";
const REGION = "us-west-2";

test("AWS は、390 px の英語で、開始 URL とリージョンの 2 つだけで登録でき、形が外れていれば欄の下に理由を出して送らない", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 });
  const world = secretsWorld();
  (world.replies["users.get"] as { item: Row }).item["locale"] = "en";
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me?item=secrets");
  await section(page).getByRole("button", { name: "Register a secret" }).click();
  await toolRow(page, "aws_sso").click();
  const field = (label: string) => section(page).getByLabel(label, { exact: true });
  const button = (name: string) => section(page).getByRole("button", { name, exact: true });
  const reasonOf = async (label: string) => section(page).locator(`[id="${await field(label).getAttribute("aria-describedby")}"]`);
  await expect(field("Start URL")).toBeVisible();
  await expect(field("SSO region")).toBeVisible();
  await expect(section(page).locator("[data-entry] textarea")).toHaveCount(0);
  const noOldGuide = async () => {
    await expect(section(page)).not.toContainText("aws configure sso");
    await expect(section(page)).not.toContainText("~/.aws/config");
  };
  await noOldGuide();
  const sound = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    expect(await overflowingLabels(page)).toEqual([]);
    expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations).toEqual([]);
  };
  await sound();

  // 開始 URL が https の URL でない・リージョンが空
  await field("Start URL").fill("http://acme.awsapps.example/start");
  await button("Register").click();
  await expect(await reasonOf("Start URL")).toContainText("Enter a URL that starts with https://");
  await expect(await reasonOf("SSO region")).toHaveText("Enter the SSO region");
  await expect(field("Start URL")).toBeFocused();
  // リージョンの形が違う
  await field("Start URL").fill(START_URL);
  await field("SSO region").fill("Oregon");
  await button("Register").click();
  await expect(await reasonOf("SSO region")).toHaveText("Enter a region in a form like us-west-2");
  await expect(field("Start URL")).toHaveAttribute("aria-invalid", "false");
  await sound();
  expect(callsOf(world, "secrets.create")).toEqual([]);

  // 設定ファイルを貼る欄は、2 つの欄の後ろのボタンで開く
  const [region, paste] = [(await field("SSO region").boundingBox())!, (await button("Paste a configuration file").boundingBox())!];
  expect(paste.y).toBeGreaterThan(region.y + region.height);
  await button("Paste a configuration file").click();
  await expect(field("SSO configuration file")).toBeVisible();
  await expect(field("Start URL")).toHaveCount(0);
  await noOldGuide();
  await section(page).getByRole("button", { name: "Enter the start URL and region" }).click();

  // 前後の空白は除いて送る
  await expect(field("Start URL")).toHaveValue(START_URL);
  await field("SSO region").fill(` ${REGION} `);
  expect(await placesOf(page, START_URL)).toEqual([]);
  await button("Register").click();
  await expect(section(page).locator('[data-secret="AWS_CONFIG_FILE"]')).toBeVisible();
  expect(callsOf(world, "secrets.create")).toEqual([expect.objectContaining({ name: "AWS_CONFIG_FILE", kind: "file", tool: "aws_sso", value: { start_url: START_URL, region: REGION } })]);
  expect(await placesOf(page, START_URL)).toEqual([]);
});

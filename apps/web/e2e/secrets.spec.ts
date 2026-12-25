import AxeBuilder from "@axe-core/playwright";
import { secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { SECRET_TOOLS, toolLabelOf } from "@nd-factory/contracts/secret-tools";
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
  await section(page).getByLabel("値", { exact: true }).fill(VALUE);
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

test("値の欄は、目のボタンで入力した値を見せて隠せる。値の入れ替えの欄では、保存済みの値を見せない", async ({ page }) => {
  await serve(page);
  await signIn(page, "/me?item=secrets");
  await section(page).getByRole("button", { name: "シークレットを登録" }).click();
  await toolRow(page, "other").click();
  await section(page).getByLabel("名前", { exact: true }).fill(NAME);
  await section(page).getByLabel("何のキーか").fill("見本の用途");
  await checkSecretEye(section(page), section(page).getByLabel("値", { exact: true }), VALUE);
  await section(page).getByRole("button", { name: "登録", exact: true }).click();

  await row(page).getByRole("button", { name: `${NAME} の値を入れ替える` }).click();
  const next = section(page).getByLabel("新しい値");
  await expect(next).toHaveAttribute("type", "password");
  await section(page).getByRole("button", { name: "入力した値を表示" }).click();
  await expect(next).toHaveAttribute("type", "text");
  await expect(next).toHaveValue("");
  expect(await placesOf(page, VALUE)).toEqual([]);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`シークレットの一覧と登録の欄は、長い名前でも崩れず、文字の対比を満たし、Esc で戻れる（${colorScheme}）`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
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
}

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

for (const [width, columns] of [[1280, 2], [800, 1], [390, 1]] as const) {
  for (const locale of ["ja", "en"] as const) {
    test(`ツールの一覧は、${width} px の ${locale} で、どの行も同じ高さ・同じ左端で列がそろい、文が切れない`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const world = secretsWorld();
      const user = world.replies["users.get"] as { item: Row };
      user.item["locale"] = locale;
      await stubNetwork(page, { loginReady: true, finishLogin: true });
      await serveLocal(page, world);
      await signIn(page, "/me?item=secrets");
      await section(page).getByRole("button", { name: locale === "ja" ? "シークレットを登録" : "Register a secret" }).click();
      await expect(search(page)).toBeInViewport();
      await expect(section(page).locator('[data-tool="aws_sso"] > .nd-note')).toHaveText(locale === "ja" ? "SSO の開始 URL とリージョン" : "SSO start URL and region");

      // 初めに見えるのは登録できるものと「その他」だけ。「その他」は後ろにある
      const visible = () => section(page).locator("[data-tool]:visible").evaluateAll((rows) => rows.map((element) => (element as HTMLElement).dataset["tool"]));
      expect(await visible()).toEqual([...SECRET_TOOLS.filter((tool) => "names" in tool).map((tool) => tool.id), "other"]);
      const fold = section(page).locator('[data-part="tools-elsewhere"]');
      await fold.locator("summary").click();
      const rows = await section(page)
        .locator("[data-tool]:visible")
        .evaluateAll((all) => all.map((element) => ({ left: element.getBoundingClientRect().left, width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height, cut: [...element.children].some((e) => e.scrollWidth > e.clientWidth) ? element.textContent : null })));
      expect(rows).toHaveLength(SECRET_TOOLS.length + 1);
      expect(new Set(rows.map((r) => r.height)).size).toBe(1);
      expect(new Set(rows.map((r) => Math.round(r.width))).size).toBe(1);
      expect(new Set(rows.map((r) => Math.round(r.left))).size).toBe(columns);
      expect(rows.flatMap((r) => r.cut ?? [])).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await smallTargets(page)).toEqual([]);
      expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations).toEqual([]);
      await fold.locator("summary").click();

      // 畳んだものも、検索では当たる
      await search(page).fill("github");
      expect(await visible()).toEqual(["other", "github"]);
    });
  }
}

const START_URL = "https://acme.awsapps.example/start";
const REGION = "us-west-2";
const AWS_WORDS = {
  ja: { add: "シークレットを登録", url: "開始 URL（start URL）", region: "SSO のリージョン", register: "登録", paste: "設定ファイルを貼る", file: "SSO の設定ファイル", badUrl: "https:// で始まる URL を入力してください", badRegion: "us-west-2 のような形で入力してください", noRegion: "SSO のリージョンを入力してください" },
  en: { add: "Register a secret", url: "Start URL", region: "SSO region", register: "Register", paste: "Paste a configuration file", file: "SSO configuration file", badUrl: "Enter a URL that starts with https://", badRegion: "Enter a region in a form like us-west-2", noRegion: "Enter the SSO region" },
} as const;

/** 「AWS」の登録の欄を開く */
async function openAws(page: Page, locale: "ja" | "en" = "ja"): Promise<LocalWorld> {
  const world = secretsWorld();
  (world.replies["users.get"] as { item: Row }).item["locale"] = locale;
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/me?item=secrets");
  await section(page).getByRole("button", { name: AWS_WORDS[locale].add }).click();
  await toolRow(page, "aws_sso").click();
  return world;
}

for (const width of [1280, 390]) {
  for (const locale of ["ja", "en"] as const) {
    test(`AWS は、${width} px の ${locale} で、開始 URL とリージョンの 2 つだけで登録でき、形が外れていれば欄の下に理由を出して送らない`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const world = await openAws(page, locale);
      const words = AWS_WORDS[locale];
      const field = (label: string) => section(page).getByLabel(label, { exact: true });
      const button = (name: string) => section(page).getByRole("button", { name, exact: true });
      const reasonOf = async (label: string) => section(page).locator(`[id="${await field(label).getAttribute("aria-describedby")}"]`);
      await expect(field(words.url)).toBeVisible();
      await expect(field(words.region)).toBeVisible();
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
      await field(words.url).fill("http://acme.awsapps.example/start");
      await button(words.register).click();
      await expect(await reasonOf(words.url)).toContainText(words.badUrl);
      await expect(await reasonOf(words.region)).toHaveText(words.noRegion);
      await expect(field(words.url)).toBeFocused();
      // リージョンの形が違う
      await field(words.url).fill(START_URL);
      await field(words.region).fill("Oregon");
      await button(words.register).click();
      await expect(await reasonOf(words.region)).toHaveText(words.badRegion);
      await expect(field(words.url)).toHaveAttribute("aria-invalid", "false");
      await sound();
      expect(callsOf(world, "secrets.create")).toEqual([]);

      // 設定ファイルを貼る欄は、2 つの欄の後ろのボタンで開く
      const [region, paste] = [(await field(words.region).boundingBox())!, (await button(words.paste).boundingBox())!];
      expect(paste.y).toBeGreaterThan(region.y + region.height);
      await button(words.paste).click();
      await expect(field(words.file)).toBeVisible();
      await expect(field(words.url)).toHaveCount(0);
      await noOldGuide();
      await section(page).getByRole("button", { name: locale === "ja" ? "開始 URL とリージョンを入力" : "Enter the start URL and region" }).click();

      // 前後の空白は除いて送る
      await expect(field(words.url)).toHaveValue(START_URL);
      await field(words.region).fill(` ${REGION} `);
      expect(await placesOf(page, START_URL)).toEqual([]);
      await button(words.register).click();
      await expect(section(page).locator('[data-secret="AWS_CONFIG_FILE"]')).toBeVisible();
      expect(callsOf(world, "secrets.create")).toEqual([expect.objectContaining({ name: "AWS_CONFIG_FILE", kind: "file", tool: "aws_sso", value: { start_url: START_URL, region: REGION } })]);
      expect(await placesOf(page, START_URL)).toEqual([]);
    });
  }
}

test("AWS は、設定ファイルを貼っても登録でき、その詳細は値の入れ替えのまま", async ({ page }) => {
  const world = await openAws(page);
  const config = "[profile acme]\nregion = us-west-2\n";
  await section(page).getByRole("button", { name: "設定ファイルを貼る" }).click();
  await section(page).getByLabel("SSO の設定ファイル", { exact: true }).fill(config);
  await register(page).click();
  const aws = section(page).locator('[data-secret="AWS_CONFIG_FILE"]');
  await aws.locator("[data-open]").click();
  expect(callsOf(world, "secrets.create")).toEqual([expect.objectContaining({ value: config })]);
  await expect(aws.locator('[data-save-part="start_url"]')).toHaveCount(0);
  await aws.getByRole("button", { name: "値を入れ替える" }).click();
  await expect(section(page).getByLabel("新しい値")).toBeFocused();
});

test("ツールを選んだだけで用途が入り、「登録」は送る欄のすべての後に 1 組だけあり、そのまま登録した用途が AI に渡す文に載る", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me?item=secrets");
  await section(page).getByRole("button", { name: "シークレットを登録" }).click();
  await toolRow(page, "openai").click();
  const use = "OpenAI API のモデルの呼び出し";
  await expect(section(page).getByLabel("何に使うか")).toHaveValue(use);
  await section(page).getByLabel("API キー", { exact: true }).fill(VALUE);
  await expect(register(page)).toHaveCount(1);
  await section(page).locator('[data-part="secret-more"] > summary').click();
  const button = (await register(page).boundingBox())!;
  const fields = await section(page).locator("input, select, textarea, details").evaluateAll((all) => all.map((element) => element.getBoundingClientRect().bottom + window.scrollY));
  const top = button.y + (await page.evaluate(() => window.scrollY));
  expect(fields.length).toBeGreaterThan(4);
  for (const bottom of fields) expect(bottom).toBeLessThanOrEqual(top);
  await register(page).click();
  await expect(section(page).locator('[data-secret="OPENAI_API_KEY"]')).toContainText(use);
  const sent = callsOf(world, "secrets.create")[0] as { name: string; kind: "env"; tool: string; description: string };
  expect(sent).toMatchObject({ name: "OPENAI_API_KEY", tool: "openai", description: use });
  expect(secretsNoticeText([{ ...sent, label: toolLabelOf(sent) ?? undefined, again: false }], [])).toContain(`- OPENAI_API_KEY（OpenAI の API キー。環境変数）: ${use}`);
});

test("検索に当たらなければ、入力した語を名前に引き継いで自由入力へ進み、用途が空か秘密の形なら登録せずに理由を出す", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me?item=secrets");
  await section(page).getByRole("button", { name: "シークレットを登録" }).click();
  await search(page).pressSequentially("acme-api-key");
  await expect(search(page)).toBeFocused();
  await expect(section(page).getByLabel("名前", { exact: true })).toHaveValue(NAME);
  await section(page).getByLabel("値", { exact: true }).fill(VALUE);
  await register(page).click();
  const purpose = section(page).getByLabel("何のキーか");
  await expect(section(page)).toContainText("何のキーかを入力してください");
  await expect(purpose).toBeFocused();
  // 秘密の形の検査に当たらないよう、分けて書く
  await purpose.fill(`${["ghp", "EXAMPLE"].join("_")} を使う`);
  await register(page).click();
  await expect(section(page)).toContainText("シークレットの値のような文字があります");
  expect(callsOf(world, "secrets.create")).toEqual([]);
  await purpose.fill("社内の在庫 API");
  await register(page).click();
  await expect(row(page)).toContainText("社内の在庫 API");
  expect(callsOf(world, "secrets.create")).toHaveLength(1);
});

test("プロジェクトの置き場でも、ツールの一覧から始まり、値を空にして名前だけを登録できる", async ({ page }) => {
  const world = secretsWorld();
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await signIn(page, `/p/${PROJECT}/settings?item=secrets`);
  const secrets = page.locator('[data-section="secrets"] [data-part="secrets"]');
  await secrets.getByRole("button", { name: "シークレットを登録" }).click();
  await secrets.locator('[data-tool="npm"]').click();
  await expect(secrets.getByLabel("何に使うか")).toHaveValue("npm の非公開パッケージのインストール");
  await secrets.getByRole("button", { name: "登録", exact: true }).click();
  await expect(secrets.locator('[data-secret="NPM_TOKEN"]')).toContainText("値が未登録");
  expect(callsOf(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "project", project_id: PROJECT, name: "NPM_TOKEN", tool: "npm" })]);
  expect(callsOf(world, "secrets.create")[0]).not.toHaveProperty("value");
});

test("前からある用途の無いシークレットに「用途が未入力」と出し、詳細から用途を書いて保存できる", async ({ page }) => {
  const world = await serve(page);
  world.calls.push({ name: "secrets.create", item: { name: NAME, kind: "env", delivery: "always", project_ids: [PROJECT] } });
  await signIn(page, "/me?item=secrets");
  await expect(row(page)).toContainText("用途が未入力");
  await row(page).locator("[data-open]").click();
  await row(page).getByRole("button", { name: "用途を書く" }).click();
  await row(page).getByRole("textbox", { name: "何に使うか" }).fill("社内の在庫 API");
  await row(page).getByRole("button", { name: "保存", exact: true }).click();
  await expect(row(page).locator("[data-open]")).toContainText("社内の在庫 API");
  await expect(row(page)).not.toContainText("用途が未入力");
});

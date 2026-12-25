import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, serveLocal } from "./support/local-server.ts";
import { oddChoices, overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { checkSecretEye } from "./support/secret-eye.ts";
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
const row = (page: Page) => section(page).locator(`[data-secret="${NAME}"]`);
const callsOf = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item as Row);

// この端末の localStorage・sessionStorage・IndexedDB・URL・フロントの文に、値の平文があるか
const leaked = (page: Page) =>
  page.evaluate(async (value) => {
    const found: string[] = [];
    const look = (place: string, data: unknown) => {
      if ((JSON.stringify(data) ?? "").includes(value)) found.push(place);
    };
    look("localStorage", { ...localStorage });
    look("sessionStorage", { ...sessionStorage });
    look("url", location.href);
    look("html", document.documentElement.outerHTML);
    for (const { name } of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name!);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      for (const store of db.objectStoreNames) {
        const rows = await new Promise((resolve, reject) => {
          const all = db.transaction(store).objectStore(store).getAll();
          all.onsuccess = () => resolve(all.result);
          all.onerror = () => reject(all.error);
        });
        look(`${name}/${store}`, rows);
      }
      db.close();
    }
    return found;
  }, VALUE);

test("設定の「アカウント」でシークレットを登録・変更・削除でき、値はフロントにも端末にも残らない", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me?item=secrets");
  await expect(section(page)).toContainText("シークレットはまだありません");
  await expect(section(page)).toContainText("次にセッションを開始するか再開したときから渡ります");

  // 登録。欄を開くと見出しへ、戻ると一覧のボタンへフォーカスが移る。ツールは選ばなくてよい
  await section(page).getByRole("button", { name: "シークレットを登録" }).click();
  await expect(section(page).getByRole("heading", { name: "シークレットを登録" })).toBeFocused();
  await section(page).getByLabel("名前", { exact: true }).fill(NAME);
  await section(page).getByLabel("何に使うキーか").fill("見本の用途");
  await section(page).getByLabel("値", { exact: true }).fill(VALUE);
  // 渡すプロジェクトの候補が 1 つなので、選んであり、既定のまま渡る先を見せる
  await expect(section(page).locator('[data-part="defaults"]')).toHaveText("環境変数・いつも渡す・渡すプロジェクト: acme-web");

  // 書きかけでやめても確かめず、「入力に戻る」で戻せる。書きかけの値は端末に残らない
  await section(page).getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(section(page).getByLabel("値", { exact: true })).toHaveCount(0);
  expect(await leaked(page)).toEqual([]);
  await section(page).getByRole("button", { name: "入力に戻る" }).click();
  await expect(section(page).getByLabel("値", { exact: true })).toHaveValue(VALUE);
  await section(page).locator('[data-part="secret-more"] > summary').click();
  await expect(section(page).getByRole("checkbox", { name: "acme-web" })).toBeChecked();
  expect(await smallTargets(page)).toEqual([]);
  expect(await oddChoices(page)).toEqual([]);
  await section(page).getByRole("button", { name: "登録", exact: true }).click();
  await expect(row(page)).toBeVisible();
  expect(callsOf(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "user", name: NAME, description: "見本の用途", value: VALUE, project_ids: [PROJECT] })]);
  expect(await leaked(page)).toEqual([]);

  // 変更。押した行のすぐ下に欄が開く。値を空のままにすると、値を送らない
  await row(page).getByRole("button", { name: `${NAME} を変更` }).click();
  await expect(section(page).locator(`[data-secret="${NAME}"] + [data-part="secret-pane"]`).getByLabel("新しい値")).toBeVisible();
  await section(page).locator('[data-part="secret-more"] > summary').click();
  await section(page).getByLabel("渡すとき").selectOption("ask");
  await section(page).getByRole("button", { name: "保存", exact: true }).click();
  await expect(row(page)).toContainText("開始時に選んだ回だけ渡す");
  expect(callsOf(world, "secrets.update")).toEqual([expect.objectContaining({ version: 1, delivery: "ask" })]);
  expect(callsOf(world, "secrets.update")[0]).not.toHaveProperty("value");

  // 削除。確かめてから送る
  await row(page).getByRole("button", { name: `${NAME} を削除` }).click();
  await expect(page.getByRole("dialog")).toContainText("発行元のサービスでも無効にしてください");
  await page.getByRole("dialog").getByRole("button", { name: "削除", exact: true }).click();
  await expect(row(page)).toHaveCount(0);
  expect(callsOf(world, "secrets.delete")).toEqual([expect.objectContaining({ holder: "user", version: 2 })]);
});

test("値の欄は、目のボタンで入力した値を見せて隠せる。変更の欄では、保存済みの値を見せない", async ({ page }) => {
  await serve(page);
  await signIn(page, "/me?item=secrets");
  await section(page).getByRole("button", { name: "シークレットを登録" }).click();
  await section(page).getByLabel("名前", { exact: true }).fill(NAME);
  await section(page).getByLabel("何に使うキーか").fill("見本の用途");
  await checkSecretEye(section(page), section(page).getByLabel("値", { exact: true }), VALUE);
  await section(page).getByRole("button", { name: "登録", exact: true }).click();

  await row(page).getByRole("button", { name: `${NAME} を変更` }).click();
  const next = section(page).getByLabel("新しい値");
  await expect(next).toHaveAttribute("type", "password");
  await section(page).getByRole("button", { name: "入力した値を表示" }).click();
  await expect(next).toHaveAttribute("type", "text");
  await expect(next).toHaveValue("");
  expect(await leaked(page)).toEqual([]);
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

test("幅 360 px でも案内と欄が重ならず、キーボードだけでツールを選んで、まとめて登録できる", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const world = await serve(page);
  await signIn(page, "/me?item=secrets");
  const add = section(page).getByRole("button", { name: "シークレットを登録" });
  await add.focus();
  await page.keyboard.press("Enter");

  // フォーカスが目当ての要素に来るまで Tab で進む
  const tabTo = async (target: ReturnType<typeof section>) => {
    for (let i = 0; i < 30 && !(await target.evaluate((element) => element === document.activeElement)); i++) await page.keyboard.press("Tab");
    await expect(target).toBeFocused();
  };
  // ツールは任意で、畳んだ欄の「ツールから選ぶ」から選ぶ
  await tabTo(section(page).locator('[data-part="secret-more"] > summary'));
  await page.keyboard.press("Enter");
  await tabTo(section(page).getByRole("button", { name: "ツールから選ぶ" }));
  await page.keyboard.press("Enter");
  await tabTo(section(page).getByLabel("ツールを検索"));
  await page.keyboard.type("redash");
  await tabTo(section(page).getByRole("button", { name: "Redash", exact: true }));
  await page.keyboard.press("Enter");
  await expect(section(page).getByRole("heading", { name: "Redash のシークレットを登録" })).toBeFocused();

  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations).toEqual([]);
  // 案内・枠・ボタンは、上から順に重ならずに並ぶ
  const boxes = await section(page)
    .locator('[data-part="tool-guide"], [data-entry], .nd-pane-actions')
    .evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect()).map(({ top, bottom }) => ({ top, bottom })));
  expect(boxes).toHaveLength(4);
  for (const [i, box] of boxes.slice(1).entries()) expect(box.top).toBeGreaterThanOrEqual(boxes[i]!.bottom);

  for (const name of ["REDASH_URL", "REDASH_API_KEY"]) {
    await tabTo(section(page).getByRole("group", { name }).getByLabel("値", { exact: true }));
    await page.keyboard.type(VALUE);
  }
  await tabTo(section(page).getByRole("button", { name: "登録", exact: true }));
  await page.keyboard.press("Enter");
  await expect(section(page).locator("[data-secret]")).toHaveCount(2);
  expect(callsOf(world, "secrets.create").map((item) => [item["name"], item["delivery"]])).toEqual([["REDASH_URL", "always"], ["REDASH_API_KEY", "always"]]);
  expect(await leaked(page)).toEqual([]);
});

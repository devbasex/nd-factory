import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { oddChoices, overflowingLabels, smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";

// シークレットの登録・変更・削除（F44。docs/nd-factory/detail/secrets.md の「画面」）。本番の配信の画面で、キーボードの操作・
// 見た目と、値が端末に残らないことを確かめる。値は作り物だけを使う

const VALUE = "example-secret-value";
const NAME = "ACME_API_KEY";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";

type Row = Record<string, unknown>;

// 呼ばれた操作の記録から、今の行を作る
function serverSecrets(world: LocalWorld): Row[] {
  let rows: Row[] = [];
  for (const { name, item } of world.calls) {
    const { value, idempotency_key: _key, holder: _holder, ...fields } = item as Row;
    if (name === "secrets.create") {
      rows.push({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${rows.length + 1}`, holder_id: USER_ID, description: null, has_value: value !== undefined, updated_by: USER_ID, updated_at: CREATED_AT, version: 1, ...fields });
    }
    if (name === "secrets.update") rows = rows.map((row) => (row["secret_id"] === fields["secret_id"] ? { ...row, ...fields, has_value: true, version: Number(row["version"]) + 1 } : row));
    if (name === "secrets.delete") rows = rows.filter((row) => row["secret_id"] !== fields["secret_id"]);
  }
  return rows;
}

async function serve(page: Page): Promise<LocalWorld> {
  const world = newWorld();
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
    "users.get": {
      ok: true,
      item: {
        user_id: USER_ID,
        display_name: "acme",
        locale: "ja",
        conversation_language: "ja",
        time_zone: "Asia/Tokyo",
        created_at: CREATED_AT,
        logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false }],
        version: 1,
      },
    },
    "notification_targets.list": listOf([]),
    "allowed_domains.list": listOf([]),
    get "secrets.list"() {
      return listOf(serverSecrets(world));
    },
    get "secrets.create"() {
      return { ok: true, item: serverSecrets(world).at(-1) };
    },
    get "secrets.update"() {
      return { ok: true, item: serverSecrets(world).at(-1) };
    },
    get "secrets.delete"() {
      return { ok: true, item: { secret_id: world.calls.at(-1)?.item["secret_id"] } };
    },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  return world;
}

const section = (page: Page) => page.locator('main [data-item="secrets"] [data-part="secrets"]');
const row = (page: Page) => section(page).locator(`[data-secret="${NAME}"]`);
const callsOf = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item as Row);

// この端末の localStorage・sessionStorage・IndexedDB・URL・画面の文に、値の平文があるか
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

test("設定の「アカウント」でシークレットを登録・変更・削除でき、値は画面にも端末にも残らない", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me?item=secrets");
  await expect(section(page)).toContainText("シークレットはまだありません");
  await expect(section(page)).toContainText("次にセッションを開始するか再開したときから渡ります");

  // 登録。欄を開くと見出しへ、戻ると一覧のボタンへフォーカスが移る
  await section(page).getByRole("button", { name: "シークレットを登録" }).click();
  await expect(section(page).getByRole("heading", { name: "シークレットを登録" })).toBeFocused();
  await section(page).getByRole("button", { name: "その他", exact: true }).click();
  await expect(section(page).getByRole("heading", { name: "シークレットを登録" })).toBeFocused();
  await section(page).getByLabel("名前", { exact: true }).fill(NAME);
  await section(page).getByLabel("値", { exact: true }).fill(VALUE);
  await section(page).getByRole("checkbox").first().check();
  expect(await smallTargets(page)).toEqual([]);
  expect(await oddChoices(page)).toEqual([]);
  await section(page).getByRole("button", { name: "登録", exact: true }).click();
  await expect(row(page)).toBeVisible();
  expect(callsOf(world, "secrets.create")).toEqual([expect.objectContaining({ holder: "user", name: NAME, value: VALUE, project_ids: [PROJECT] })]);
  expect(await leaked(page)).toEqual([]);

  // 変更。値を空のままにすると、値を送らない
  await row(page).getByRole("button", { name: `${NAME} を変更` }).click();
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
    await section(page).getByRole("button", { name: "その他", exact: true }).click();
    await section(page).getByLabel("渡し方").selectOption("file");
    await expect(section(page).locator("textarea")).toBeVisible();
    await sound();
    // 書きかけなら、捨ててよいかを確かめる
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").getByRole("button", { name: "入力を続ける" }).click();
    await section(page).getByLabel("渡し方").selectOption("env");
    await section(page).getByLabel("渡し方").press("Escape");
    await expect(add).toBeFocused();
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

import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { ageExtension, buildExtension, chooseFolder, newFolder, openDownloadedChrome, openExtensionChrome, openFolderChrome } from "./support/chrome-extension.ts";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork } from "./support/network.ts";

// 設定の「PC の Chrome」（#2215。docs/nd-factory/local-browser.md の「設定の一覧と登録」）。拡張機能を入れた本物の Chromium で、登録から削除までを通す

const SETTINGS = "/me?item=browsers";

/** 使う人に求めない道具 */
const DEVELOPER_TOOLS = /\bgit\b|Node\.js|\bnpm\b|ターミナル|リポジトリ/i;

type Row = Record<string, unknown>;

/** 登録を持つ作り物の API。`on` はフィーチャートグル local_browser */
function worldOf(on: boolean): LocalWorld {
  let rows: Row[] = [];
  const world = newWorld();
  const rowOf = (id: unknown) => rows.find((row) => row["local_browser_id"] === id);
  world.replies = {
    "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" }]),
    "feature_flags.get": { ok: true, item: { flags: [{ name: "local_browser", on }] } },
    "allowed_domains.list": listOf([]),
    "notification_targets.list": listOf([]),
    "secrets.list": listOf([]),
    "local_browsers.list": () => listOf(rows),
    "local_browsers.create": ({ idempotency_key: _key, ...item }: Row) => {
      const row = { ...item, local_browser_id: `lbr_01935b4e-7c2a-7d10-8f3e-00000000f80${rows.length + 1}`, origins: [], created_at: CREATED_AT, last_used_at: null, version: 1, presence: "closed", chosen_connection_id: null };
      rows = [...rows, row];
      return { ok: true, item: row };
    },
    "local_browsers.update": ({ local_browser_id, name }: Row) => {
      const next = { ...rowOf(local_browser_id), name, version: 2 };
      rows = rows.map((row) => (row["local_browser_id"] === local_browser_id ? next : row));
      return { ok: true, item: next };
    },
    "local_browsers.delete": ({ local_browser_id }: Row) => {
      rows = rows.filter((row) => row !== rowOf(local_browser_id));
      return { ok: true, item: { local_browser_id } };
    },
  };
  return world;
}

async function openSettings(page: Page, on = true): Promise<LocalWorld> {
  const world = worldOf(on);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, SETTINGS);
  return world;
}

const section = (page: Page) => page.locator('main [data-part="local-browsers"]');
const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map(({ item }) => item);

async function sound(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="local-browsers"]').analyze()).violations).toEqual([]);
}

test.describe("拡張機能を入れた Chromium", () => {
  let context: BrowserContext;

  test.beforeEach(async ({ baseURL, viewport, locale }) => {
    context = await openExtensionChrome({ baseURL, viewport, locale });
  });
  test.afterEach(() => context.close());

  test("登録し、名前を変え、確認のダイアログを挟まずに削除し、もう一度登録できる", async () => {
    const page = context.pages()[0]!;
    const world = await openSettings(page);
    const list = section(page);
    const register = list.getByRole("button", { name: "この Chrome を登録" });
    await expect(list).toContainText("登録した Chrome はまだありません");
    await expect(list.locator('[data-part="install-guide"]')).toHaveCount(0);

    await register.click();
    const row = list.locator("[data-browser]");
    // どの OS で打っても、幅の枠（devices["Desktop Chrome"]）のユーザーエージェントは Windows である
    await expect(row).toContainText("Windows の Chrome");
    await expect(row).toContainText("この Chrome");
    await expect(register).toHaveCount(0);
    const [created] = sent(world, "local_browsers.create");
    expect(created).toMatchObject({ os: "windows", public_key: expect.stringMatching(/^B[\w-]{86}$/) });

    await row.getByRole("button", { name: "Windows の Chrome の名前を変更" }).click();
    await page.getByRole("dialog").getByLabel("Chrome の名前").fill("acme の Chrome");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(row.locator("strong")).toHaveText("acme の Chrome");
    await sound(page);

    // 開き直しても、同じ拡張機能を「この Chrome」と見分ける
    await page.reload();
    await expect(row).toContainText("この Chrome");
    await expect(register).toHaveCount(0);

    await row.getByRole("button", { name: "acme の Chrome を削除" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(row).toHaveCount(0);
    expect(sent(world, "local_browsers.delete")).toEqual([{ local_browser_id: expect.stringMatching(/^lbr_/) }]);

    // 自分で削除した Chrome は、開き直しただけでは登録し直されない
    await page.reload();
    await expect(register).toBeEnabled();
    expect(sent(world, "local_browsers.create")).toHaveLength(1);

    await register.click();
    await expect(row).toHaveCount(1);
    expect(sent(world, "local_browsers.create")[1]).toMatchObject({ public_key: created!["public_key"] });
  });

  test("フィーチャートグル local_browser が Off なら、拡張機能があっても、一覧にも検索にも出さず、操作も呼ばない", async () => {
    const page = context.pages()[0]!;
    const world = await openSettings(page, false);
    await expect(page.locator('main [data-item="domains"]')).toBeVisible();
    await expect.poll(() => sent(world, "feature_flags.get").length).toBeGreaterThan(0);
    await expect(page.locator('main [data-item="browsers"]')).toHaveCount(0);
    await page.locator("main .nd-settings-find").fill("Chrome");
    await expect(page.locator('main [data-part="settings-found"]')).toContainText("当てはまる設定はありません");
    expect(world.calls.filter(({ name }) => name.startsWith("local_browsers."))).toEqual([]);
  });
});

test("空のフォルダーを選ぶとファイルが入り、zip を展開せずに Chromium に読み込んで、アイコンの「この nd-factory を使う」と許可だけで、登録済みになる", async ({ baseURL, viewport, locale }) => {
  const folder = newFolder();
  const options = { baseURL, viewport, locale };
  const writing = await openFolderChrome(folder, options);
  try {
    const page = writing.pages()[0]!;
    await openSettings(page);
    const guide = section(page).locator('[data-part="install-guide"]');
    // サインインの移動が終わってから渡す
    await expect(guide.getByRole("button", { name: "フォルダーを選択" })).toBeEnabled();
    await expect(guide.getByRole("link", { name: "拡張機能をダウンロード" })).toHaveCount(0);
    await chooseFolder(page, folder);
    await guide.getByRole("button", { name: "フォルダーを選択" }).click();
    await expect(guide.getByRole("status")).toHaveText("フォルダーに書き込みました", { timeout: 15_000 });
    await sound(page);
  } finally {
    await writing.close();
  }

  const { context, allow } = await openDownloadedChrome(folder, options);
  try {
    const opened = context.pages()[0]!;
    const world = await openSettings(opened);
    const list = section(opened);
    await expect(list.locator('[data-part="install-guide"]')).toBeVisible();
    expect(sent(world, "local_browsers.create")).toEqual([]);

    await allow(opened);
    await expect(list.locator("[data-browser]")).toContainText("この Chrome");
    await expect(list.getByRole("button", { name: "この Chrome を登録" })).toHaveCount(0);
    // 書いたばかりのものに、更新の案内は出ない
    await expect(list.locator('[data-part="install-guide"], [data-part="update-guide"]')).toHaveCount(0);
    expect(sent(world, "local_browsers.create")).toHaveLength(1);
  } finally {
    await context.close();
  }
});

test("古い拡張機能は、1 回目はフォルダーを選んで、2 回目は「更新」を 1 回押すだけで新しくなり、登録・許可・鍵が残る", async ({ baseURL, viewport, locale }) => {
  test.setTimeout(90_000);
  const folder = buildExtension();
  ageExtension(folder);
  const { context, allow } = await openDownloadedChrome(folder, { baseURL, viewport, locale });
  try {
    const page = context.pages()[0]!;
    const world = await openSettings(page);
    const list = section(page);
    await expect(list.locator('[data-part="install-guide"]')).toBeVisible();
    await allow(page);
    const mark = page.locator("html");
    await expect(mark).toHaveAttribute("data-nd-browser-extension", "2020.101.1.1");
    await expect(list.locator("[data-browser]")).toContainText("この Chrome");
    const guide = list.locator('[data-part="update-guide"]');
    await expect(guide).toContainText("今のままでも使える");
    await sound(page);

    /** 新しくなり、ページを読み込み直しても、同じ鍵の登録のままか */
    const assertUpdated = async () => {
      // 負荷のある機械では、書き込みと読み込み直しに 5 秒より長く掛かることがある
      await expect(guide).toHaveCount(0, { timeout: 15_000 });
      await expect(mark).not.toHaveAttribute("data-nd-browser-extension", "2020.101.1.1");
      await page.reload();
      await expect(list.locator('[data-part="this-browser"]')).toBeVisible();
      await expect(guide).toHaveCount(0);
      expect(sent(world, "local_browsers.create")).toHaveLength(1);
    };
    await chooseFolder(page, folder);
    await guide.getByRole("button", { name: "フォルダーを選択して更新" }).click();
    await assertUpdated();

    // もう一度、古いものが入っている形にする
    ageExtension(folder);
    await context.serviceWorkers()[0]!.evaluate(() => (globalThis as unknown as { chrome: { runtime: { reload(): void } } }).chrome.runtime.reload()).catch(() => undefined);
    await expect(mark).toHaveAttribute("data-nd-browser-extension", "2020.101.1.1");
    // 窓が開けば、更新できない
    await page.evaluate(() => Object.assign(window, { showDirectoryPicker: () => Promise.reject(new Error("窓を開いた")) }));
    await guide.getByRole("button", { name: "更新", exact: true }).click();
    await assertUpdated();
  } finally {
    await context.close();
  }
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`拡張機能が無ければ、登録のボタンの代わりにインストールの案内を出し、崩れない（${colorScheme}）`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await openSettings(page);
    const guide = section(page).locator('[data-part="install-guide"]');
    await expect(guide).toContainText("拡張機能「nd-factory Chrome 接続」のアイコン");
    await expect(guide).not.toContainText(DEVELOPER_TOOLS);
    await expect(section(page).getByRole("button", { name: "この Chrome を登録" })).toHaveCount(0);
    await sound(page);
  });
}

import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { downloadExtension, openDownloadedChrome, openExtensionChrome } from "./support/chrome-extension.ts";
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
      const row = { ...item, local_browser_id: `lbr_01935b4e-7c2a-7d10-8f3e-00000000f80${rows.length + 1}`, origins: [], created_at: CREATED_AT, last_used_at: null, version: 1 };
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

test("案内から取得した zip を Chromium に読み込み、アイコンの「この nd-factory を使う」と許可だけで、登録済みになる", async ({ page, baseURL, viewport, locale }) => {
  await openSettings(page);
  const extension = await downloadExtension(section(page).locator('[data-part="install-guide"]'));
  const { context, allow } = await openDownloadedChrome(extension, { baseURL, viewport, locale });
  try {
    const opened = context.pages()[0]!;
    const world = await openSettings(opened);
    const list = section(opened);
    await expect(list.locator('[data-part="install-guide"]')).toBeVisible();
    expect(sent(world, "local_browsers.create")).toEqual([]);

    await allow(opened);
    await expect(list.locator("[data-browser]")).toContainText("この Chrome");
    await expect(list.getByRole("button", { name: "この Chrome を登録" })).toHaveCount(0);
    // 取得したばかりのものに、更新の手順は出ない
    await expect(list.locator('[data-part="install-guide"], [data-part="update-guide"]')).toHaveCount(0);
    expect(sent(world, "local_browsers.create")).toHaveLength(1);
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

import AxeBuilder from "@axe-core/playwright";
import { type BrowserContext, chromium, expect, type Page, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork } from "./support/network.ts";

// 設定の「PC の Chrome」（#2215。docs/nd-factory/local-browser.md の「設定の一覧と登録」）。拡張機能を入れた本物の Chromium で、登録から削除までを通す

const SETTINGS = "/me?item=browsers";
const EXTENSION = join(import.meta.dirname, "../../browser-extension");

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
    // ほかのテストと並んで束ねても混ざらないよう、出力をテストごとに分ける
    const extension = mkdtempSync(join(tmpdir(), "nd-extension-"));
    execFileSync("npx", ["vite", "build", "--logLevel", "error", "--outDir", extension, "--emptyOutDir"], { cwd: EXTENSION });
    // アイコンの窓でこのオリジンを足した後と同じにする。窓から足す所は apps/browser-extension/e2e/origin.spec.ts が見る
    const manifest = join(extension, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ ...(JSON.parse(readFileSync(manifest, "utf8")) as object), host_permissions: [`${baseURL!}/*`] }));
    context = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), "nd-profile-")), {
      // 拡張機能は、headless 専用の Chromium（既定）では動かない
      channel: "chromium",
      baseURL: baseURL!,
      viewport,
      locale: locale!,
      serviceWorkers: "block",
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    // 差し込みの登録が済むまで、開き直して待つ
    const page = context.pages()[0]!;
    await expect(async () => {
      await page.goto("/");
      await expect(page.locator("html[data-nd-browser-extension]")).toHaveCount(1, { timeout: 500 });
    }).toPass();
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

for (const colorScheme of ["light", "dark"] as const) {
  test(`拡張機能が無ければ、登録のボタンの代わりにインストールの案内を出し、崩れない（${colorScheme}）`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await openSettings(page);
    const guide = section(page).locator('[data-part="install-guide"]');
    await expect(guide).toContainText("拡張機能「nd-factory Chrome 接続」をインストールします");
    await expect(guide.getByRole("link", { name: "インストールの手順を開く" })).toHaveAttribute("href", /\/docs\/operations\/browser-extension\.md$/);
    await expect(section(page).getByRole("button", { name: "この Chrome を登録" })).toHaveCount(0);
    await sound(page);
  });
}

import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// nd-factory と NDF のバージョンの置き場（#1570。repository.md の「バージョン」）。
// 出す中身は単体テスト（apps/web/test/home.test.tsx・session-status.test.ts）が見て、ここは帯の幅が足りるかで変わる配置だけを見る

/** 帯に出す名前が長い会話 */
function longNames(): LocalWorld {
  const fresh = { schema: 1, updated_at: new Date().toISOString(), rate_limits: { five_hour_used_percentage: 30, seven_day_used_percentage: 41 }, account_label: "acme-developer-account-for-tests" };
  const world = newWorld({ replies: { "projects.list": listOf([]), "teams.list": listOf([]) } });
  world.session = sessionRow({ ndf_version: "12.4.29", status: fresh, status_received_at: fresh.updated_at });
  world.machine = { ...world.machine, name: "acme-workstation-0001" };
  pushLines(world, [humanLine(1)]);
  return world;
}

const version = (page: Page) => page.locator('.nd-bar [data-fact="version"]');

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("バージョンは下端の帯の右端に寄せ、幅が足りないときは先に隠して、つながり・マシン・使用率を欠かさない", async ({ page }) => {
  test.skip(page.viewportSize()!.width !== 1280, "幅はテストの中で変える");
  await page.setViewportSize({ width: 640, height: 800 });
  await serveLocal(page, longNames());
  await signIn(page, urlOf());
  await expect(page.locator('.nd-bar [data-fact="account"]')).toBeVisible();
  await expect(version(page)).toHaveCount(1);
  const bar = (await page.locator(".nd-bar").boundingBox())!;
  for (const fact of ["connection", "machine", "account"]) {
    const box = (await page.locator(`.nd-bar [data-fact="${fact}"]`).first().boundingBox())!;
    expect(box.x + box.width, fact).toBeLessThanOrEqual(bar.x + bar.width);
  }
  // 文字はバージョンの欄の 2 行目へ送られ、欄の外で切られて見えない
  await expect.poll(() => textShown(page)).toBe(false);

  // 広げると、また右端に出る
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(() => textShown(page)).toBe(true);
  const [wide, text] = [(await page.locator(".nd-bar").boundingBox())!, await textBox(page)];
  expect(wide.x + wide.width - (text.x + text.width)).toBeLessThan(32);
});

// 帯のバージョンの文字が、欄の中（1 行目）に見えているか
async function textShown(page: Page): Promise<boolean> {
  const [text, field] = [await textBox(page), (await version(page).boundingBox())!];
  return text.y < field.y + field.height;
}

// 帯のバージョンの文字の位置（隠すときは要素でなく文字を 2 行目へ送るので、文字の範囲で測る）
async function textBox(page: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  return version(page).evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { x, y, width, height } = range.getBoundingClientRect();
    return { x, y, width, height };
  });
}

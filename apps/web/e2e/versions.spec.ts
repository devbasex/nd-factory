import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingList } from "./support/panel.ts";

// nd-factory と NDF のバージョンの置き場（#1570。repository.md の「バージョン」）。
// 下端の帯の右端に nd-factory と開いている会話の NDF を、会話の状態の「詳しく」にその会話の NDF を出す

const OTHER = "organizer-2";
const OTHER_URL = urlOf().replace("/c/dev-0/sessions/organizer-1", `/c/dev-1/sessions/${OTHER}`);

function twoConversations(over: { accountLabel?: string; machineName?: string } = {}): LocalWorld {
  const fresh = { schema: 1, updated_at: new Date().toISOString(), rate_limits: { five_hour_used_percentage: 30, seven_day_used_percentage: 41 }, account_label: over.accountLabel ?? "acme-dev" };
  const world = newWorld({ replies: { "projects.list": listOf([]), "teams.list": listOf([]) } });
  world.session = sessionRow({ ndf_version: "12.4.29", status: fresh, status_received_at: fresh.updated_at });
  world.others = [sessionRow({ container_id: "dev-1", place: { name: "dev-1" }, session_id: OTHER, name: "acme-second", ndf_version: "12.4.28" })];
  if (over.machineName !== undefined) world.machine = { ...world.machine, name: over.machineName };
  pushLines(world, [humanLine(1)]);
  return world;
}

const version = (page: Page) => page.locator('.nd-bar [data-fact="version"]');
const widthOf = (page: Page) => page.viewportSize()!.width;

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("下端の帯の右端に nd-factory と開いている会話の NDF のバージョンを出し、会話を替えると NDF が替わり、会話を開いていなければ nd-factory だけを出す", async ({ page }) => {
  test.skip(widthOf(page) < 640, "帯はスマートフォンの幅には無い");
  await serveLocal(page, twoConversations());
  await signIn(page, urlOf());
  await expect(version(page)).toHaveText(/^nd-factory \S+ ・ NDF 12\.4\.29$/);
  // 帯の右端に寄せる
  const [bar, text] = [(await page.locator(".nd-bar").boundingBox())!, await textBox(page)];
  expect(bar.x + bar.width - (text.x + text.width)).toBeLessThan(32);
  // コミットの番号は帯に出さない
  await expect(version(page)).not.toContainText("+");

  await page.locator(`[data-local-session="${OTHER}"]`).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`${OTHER_URL}$`));
  await expect(version(page)).toHaveText(/^nd-factory \S+ ・ NDF 12\.4\.28$/);

  await page.goto("/approvals");
  // 1024 px 以上では、覚えた配置の会話のタブも残るので、ページの題でなく一覧で見る
  await expect(waitingList(page).locator("[data-state]").first()).toBeVisible();
  await expect(version(page)).toHaveText(/^nd-factory \S+$/);
});

test("帯の幅が足りないときは、バージョンを先に隠し、つながり・マシン・使用率を欠かさない", async ({ page }) => {
  test.skip(widthOf(page) < 640, "帯はスマートフォンの幅には無い");
  await page.setViewportSize({ width: 640, height: 800 });
  await serveLocal(page, twoConversations({ accountLabel: "acme-developer-account-for-tests", machineName: "acme-workstation-0001" }));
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

  // 広げると、また出る
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect.poll(() => textShown(page)).toBe(true);
});

test("会話の状態の「詳しく」に、その会話の NDF のバージョンを出す。どの幅でも見られる", async ({ page }) => {
  await serveLocal(page, twoConversations());
  await signIn(page, urlOf());
  const status = page.getByRole("group", { name: "セッションの状態" });
  const cell = status.locator('[data-cell="ndf"]');
  await expect(cell).toBeHidden();
  await status.getByRole("button", { name: "詳しく" }).click();
  await expect(cell).toBeVisible();
  await expect(cell).toHaveText("NDF 12.4.29");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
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

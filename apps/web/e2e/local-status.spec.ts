import { parseLocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { createRuntimeRig, PC_SESSION, type RuntimeRig } from "./support/nd-runtime.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// セッションの status の見せ方（#399 の受け入れ条件 12）。statusline が書く形のファイルを偽の開発コンテナの共有ディレクトリに置き、
// 本物の nd ランタイムが送った値を、サーバーの代わりの作り物が行に写して画面へ返す

const SESSION = "organizer-1";

const statusOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 1,
  updated_at: new Date().toISOString(),
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  effort: "high",
  context: { used_percentage: 42.5, window_size: 200000 },
  cost_usd: 1.25,
  rate_limits: { five_hour_used_percentage: 30, seven_day_used_percentage: 41 },
  claude_code_version: "2.1.0",
  workspace: { repository: "acme-app", branch: "main" },
  account_label: "acme-dev",
  ...over,
});

// サーバーと同じく、最後に受けた status を整えて行に持つ。受けるたびに新しい値になるよう、読まれるときに引く
function worldFrom(rig: RuntimeRig): LocalWorld {
  const world = newWorld({ replies: { "organizers.list": listOf([]), "projects.list": listOf([]), "teams.list": listOf([]) } });
  const row = sessionRow();
  Object.defineProperty(row, "status", {
    enumerable: true,
    get: () => parseLocalSessionStatus(rig.statuses.findLast((s) => s.session_id === SESSION)?.status),
  });
  world.session = row;
  pushLines(world, [humanLine(1)]);
  return world;
}

const bar = (page: Page) => page.getByRole("group", { name: "セッションの状態" });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

// nd ランタイムの子プロセスを 3 回（init・register・run）起こすので、既定の 30 秒より長く待つ
test.setTimeout(60_000);

let rig: RuntimeRig;
test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  rig = await createRuntimeRig();
  await rig.addSession(SESSION, `${humanLine(1)}\n`);
});
test.afterEach(() => rig.close());

test("statusline のファイルの値が nd ランタイムを経て R17 の見出しに statusline の並びで出て、書き換えると置き換わり、一覧の行と下端の帯にも出る", async ({ page }) => {
  await rig.writeStatus(SESSION, statusOf());
  await rig.start();
  await expect.poll(() => rig.statuses.length, { timeout: 15_000 }).toBeGreaterThan(0);
  await serveLocal(page, worldFrom(rig));
  await signIn(page, urlOf());
  await expect(bar(page).locator("[data-cell]")).toHaveText(["Opus 5.5", "effort high", "コンテキスト 42%", "$1.25", "5 時間 30%", "7 日 41%", /前に更新$/]);
  await expect(page.locator(".nd-local-head")).toContainText("acme-app・main");
  await bar(page).getByText("詳しく").click();
  await expect(bar(page)).toContainText("Claude Code 2.1.0・アカウント acme-dev");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);

  // ファイルを書き換えると、再読み込みなしで置き換わる
  await rig.writeStatus(SESSION, statusOf({ context: { used_percentage: 85 }, cost_usd: 2.5, rate_limits: { five_hour_used_percentage: 96, seven_day_used_percentage: 41 } }));
  await expect(bar(page)).toContainText("コンテキスト 85%（注意）", { timeout: 15_000 });
  await expect(bar(page)).toContainText("5 時間 96%（警告）");
  await expect(bar(page)).toContainText("$2.50");

  await page.locator(page.viewportSize()!.width < 640 ? '[data-nav="list"]' : '[data-nav="home"]').click();
  await expect(page.locator(`[data-local-session="${SESSION}"]`)).toContainText("main");
  // 使用率は、帯のある幅だけに出す
  const account = page.locator('[data-fact="account"]');
  if (page.viewportSize()!.width < 640) await expect(account).toBeHidden();
  else await expect(account).toHaveText("acme-dev 5 時間 96% 7 日 41%");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

test("nd ランタイムは開発コンテナの会話だけを送り、PC のシェルで始めた会話は送らない", async () => {
  await rig.start();
  await expect.poll(() => [...new Set(rig.reported)], { timeout: 15_000 }).toEqual([SESSION]);
  await expect.poll(() => rig.chunks.map((chunk) => chunk.session_id), { timeout: 15_000 }).toEqual([SESSION]);
  expect(rig.reported).not.toContain(PC_SESSION);
});

test("最後の更新から 5 分を過ぎた値は、R17 に「6 分前の値」と出て注意の色が付かず、下端の帯には出ない", async ({ page }) => {
  await rig.writeStatus(SESSION, statusOf({ updated_at: new Date(Date.now() - 6 * 60_000 - 5_000).toISOString(), context: { used_percentage: 85 } }));
  await rig.start();
  await expect.poll(() => rig.statuses.length, { timeout: 15_000 }).toBeGreaterThan(0);
  await serveLocal(page, worldFrom(rig));
  await signIn(page, urlOf());
  await expect(bar(page)).toContainText("6 分前の値");
  await expect(bar(page)).toHaveAttribute("data-stale", "true");
  await expect(bar(page).locator('[data-level="note"]')).toHaveCount(0);
  await expect(page.locator('[data-fact="connection"]')).toHaveCount(1);
  await expect(page.locator('[data-fact="account"]')).toHaveCount(0);
});

import { parseLocalSessionStatus } from "@nd-factory/contracts/local-session-status";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { createRuntimeRig, PC_SESSION, type RuntimeRig } from "./support/nd-runtime.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// セッションの status の見せ方（#399 の受け入れ条件 12・#772）。本物の statusLine のコマンドか、それが書く形のファイルを偽の開発コンテナに置いて、
// 本物の nd ランタイムが送った値を、サーバーの代わりの作り物が行に写してフロントへ返す

const SESSION = "organizer-1";

const statusOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 1,
  updated_at: new Date().toISOString(),
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  effort: "high",
  context: { used_tokens: 252000, used_percentage: 63, window_size: 400000 },
  rate_limits: { five_hour_used_percentage: 30, seven_day_used_percentage: 41 },
  claude_code_version: "2.1.0",
  workspace: { repository: "acme-app", branch: "main" },
  account_label: "acme-dev",
  ...over,
});

// サーバーと同じく、最後に受けた status を整えて行に持つ。受けるたびに新しい値になるよう、読まれるときに引く
function worldFrom(rig: RuntimeRig): LocalWorld {
  const world = newWorld({ replies: { "projects.list": listOf([]), "teams.list": listOf([]) } });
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

// Claude Code が statusLine のコマンドに渡す値
const claudeInput = (tokens: number, cost: number, fiveHour: number): Record<string, unknown> => ({
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  version: "2.1.0",
  effort: { level: "high" },
  cost: { total_cost_usd: cost },
  context_window: {
    context_window_size: 1_000_000,
    used_percentage: tokens / 10_000,
    current_usage: { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 1000, cache_read_input_tokens: tokens - 2000 },
  },
  rate_limits: { five_hour: { used_percentage: fiveHour }, seven_day: { used_percentage: 12 } },
});
const shown = (page: Page) => bar(page).locator("[data-cell]").filter({ visible: true });
const details = (page: Page) => bar(page).getByRole("button", { name: "詳しく" });

test("statusLine のコマンドを動かすと、その値が入力欄のすぐ下に 1 行で出て、端末の 1 行と合い、次の値に置き換わる。一覧の行と下端の帯にも出る（#772）", async ({ page }, testInfo) => {
  expect(await rig.runStatusLine(SESSION, claudeInput(252_000, 1.28, 31))).toBe("Opus 5.5 · effort high · コンテキスト 252k · 5 時間 31% · 7 日 12%");
  await rig.start();
  await expect.poll(() => rig.statuses.length, { timeout: 15_000 }).toBeGreaterThan(0);
  await serveLocal(page, worldFrom(rig));
  await signIn(page, urlOf());
  await expect(shown(page)).toHaveText(["Opus 5.5", "コンテキスト 252k / 450k"]);
  await expect(bar(page)).toHaveCount(1);
  await expect(page.locator(".nd-local-head")).toContainText("acme/web・main");
  // 入力欄のすぐ下で、1 行に収まる
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const [box, line, button] = [await page.locator(".nd-composer-box").boundingBox(), await bar(page).boundingBox(), await details(page).boundingBox()];
    expect(line!.y - (box!.y + box!.height)).toBeGreaterThanOrEqual(0);
    expect(line!.y - (box!.y + box!.height)).toBeLessThan(12);
    expect(line!.height).toBeLessThanOrEqual(button!.height + 1);
    expect(await fits(page)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`status-${colorScheme}.png`) });
  }
  expect(await smallTargets(page)).toEqual([]);
  await details(page).click();
  await expect(shown(page)).toHaveText(["Opus 5.5", "コンテキスト 252k / 450k", "effort high", "5 時間 31%", "7 日 12%", /前に更新$/, "Claude Code 2.1.0", "アカウント acme-dev"]);
  expect(await fits(page)).toBe(true);

  // 会話が進むと、再読み込みなしで置き換わる
  await rig.runStatusLine(SESSION, claudeInput(440_000, 2.5, 96));
  await rig.addSession(SESSION, `${humanLine(1)}\n${humanLine(2)}\n`);
  await expect(bar(page)).toContainText("コンテキスト 440k / 450k（注意）", { timeout: 15_000 });
  await expect(bar(page)).toContainText("5 時間 96%（警告）");
  // 月額固定では、API 換算のドルをどこにも出さない（#884）
  await expect(page.locator("body")).not.toContainText("$");
  // 警告の利用上限は、閉じても見える
  await details(page).click();
  await expect(shown(page)).toHaveText(["Opus 5.5", /コンテキスト 440k \/ 450k（注意）/, /5 時間 96%（警告）/]);

  await page.locator(page.viewportSize()!.width < 640 ? '[data-nav="list"]' : '[data-nav="home"]').click();
  await expect(page.locator(`[data-local-session="${SESSION}"]`)).toContainText("main");
  // 使用率は、帯のある幅だけに出す
  const account = page.locator('[data-fact="account"]');
  if (page.viewportSize()!.width < 640) await expect(account).toBeHidden();
  else await expect(account).toHaveText("acme-dev 5 時間 96% 7 日 12%");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

test("従量のセッションでは、端末の 1 行と「詳しく」に費用のドルが出る（#884）", async ({ page }) => {
  const line = await rig.runStatusLine(SESSION, { ...claudeInput(252_000, 1.28, 0), rate_limits: undefined }, { CLAUDE_CODE_USE_BEDROCK: "1" });
  expect(line).toBe("Opus 5.5 · effort high · コンテキスト 252k · $1.28");
  await rig.start();
  await expect.poll(() => rig.statuses.length, { timeout: 15_000 }).toBeGreaterThan(0);
  await serveLocal(page, worldFrom(rig));
  await signIn(page, urlOf());
  await details(page).click();
  await expect(bar(page).locator('[data-cell="cost"]')).toHaveText("$1.28");
});

test("nd ランタイムは開発コンテナの会話だけを送り、PC のシェルで始めた会話は送らない", async () => {
  await rig.start();
  await expect.poll(() => [...new Set(rig.reported)], { timeout: 15_000 }).toEqual([SESSION]);
  await expect.poll(() => rig.chunks.map((chunk) => chunk.session_id), { timeout: 15_000 }).toEqual([SESSION]);
  expect(rig.reported).not.toContain(PC_SESSION);
});

test("最後の更新から 5 分を過ぎた値は、R17 に「6 分前の値」と出て注意の色が付かず、下端の帯には出ない", async ({ page }) => {
  await rig.writeStatus(SESSION, statusOf({ updated_at: new Date(Date.now() - 6 * 60_000 - 5_000).toISOString(), context: { used_percentage: 85, window_size: 400000 } }));
  await rig.start();
  await expect.poll(() => rig.statuses.length, { timeout: 15_000 }).toBeGreaterThan(0);
  await serveLocal(page, worldFrom(rig));
  await signIn(page, urlOf());
  await expect(bar(page)).toContainText("6 分前の値");
  // token の量を送らない古い nd ランタイムの値でも、逆算した量が出る
  await expect(bar(page)).toContainText("コンテキスト 340k");
  expect(await fits(page)).toBe(true);
  await expect(bar(page)).toHaveAttribute("data-stale", "true");
  await expect(bar(page).locator('[data-level="note"]')).toHaveCount(0);
  await expect(page.locator('[data-fact="connection"]')).toHaveCount(1);
  await expect(page.locator('[data-fact="account"]')).toHaveCount(0);
});

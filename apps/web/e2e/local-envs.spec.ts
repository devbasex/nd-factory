import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn } from "./support/network.ts";
import { changesOf, MACHINE, PROJECT, type Row, serveNdfSettings, SES } from "./support/ndf-settings-world.ts";
import { panelToggle } from "./support/panel.ts";

// ローカル検証環境のカード（#2905。docs/nd-factory/local-environment.md の「フロント」）の、新しいタブで開く動きと、スマートフォンの幅の配置。
// 止める・動かす・消すと、出し分けは、単体テストの test/settings-app.test.tsx が見る

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const APP = "http://shop.localhost:18081";
const GATE_KEY = "EXAMPLE-".repeat(5);
const PAGE = `/p/${PROJECT}/settings?item=local-env`;

const ENV: Row = {
  machine_id: MACHINE,
  project_id: PROJECT,
  name: "shop",
  state: "running",
  reason: null,
  memory_mb: { total: 540, db: 60 },
  storage_mb: { data: 1229, rebuildable: 4505 },
  urls: { local: APP, tailnet: null },
  code_at: "2026-01-02T03:10:00.000Z",
  requested: null,
  reported_at: "2026-01-02T03:20:00.000Z",
};

async function open(page: Page, path: string): Promise<LocalWorld> {
  const world = await serveNdfSettings(page);
  Object.assign(world.session!, { session_id: "claude-1" });
  Object.assign(world.replies, {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "local_environment", on: true }] } },
    "projects.get": { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 1, shared_document_repository: null, cloud_federation: null } },
    "secrets.list": listOf([]),
    "ndf_setting_changes.get": changesOf(),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "local_envs.list": listOf([ENV]),
    "local_envs.open": { ok: true, item: { machine_id: MACHINE, project_id: PROJECT, urls: { local: APP, tailnet: null }, gate_key: GATE_KEY } },
  });
  await signIn(page, path);
  return world;
}

const card = (page: Page) => page.locator(`[data-env="${PROJECT}"]`);
const part = (at: Locator, name: string) => at.locator(`[data-part="${name}"]`);
const button = (at: Locator, name: string) => at.getByRole("button", { name, exact: true });
const sent = (world: LocalWorld, kind: string) => world.calls.filter(({ name }) => name === `local_envs.${kind}`).map(({ item }) => item);

test("アプリを開くと、同じ PC かを 1 回だけ聞き、合言葉を付けて新しいタブで開く", async ({ page, context }) => {
  test.skip(page.viewportSize()!.width < 640, "スマートフォンの幅では聞かない");
  const opened: string[] = [];
  await context.route(`${APP}/**`, (route) => {
    opened.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: "<title>shop</title>" });
  });
  const world = await open(page, PAGE);
  await button(card(page), "アプリを開く").click();
  const [first] = await Promise.all([context.waitForEvent("page"), button(card(page), "このPC で動いている").click()]);
  await expect(first).toHaveTitle("shop");
  await first.close();
  // 覚えたので、2 回目は聞かずに開く
  const [second] = await Promise.all([context.waitForEvent("page"), button(card(page), "アプリを開く").click()]);
  await expect(second).toHaveTitle("shop");
  expect(opened).toEqual(Array(2).fill(`${APP}/__nd/open?key=${GATE_KEY}`));

  // 答えを変えると、もう一度聞く。別の PC では開かない
  await card(page).getByText("くわしく").click();
  await button(card(page), "選び直す").click();
  await button(card(page), "アプリを開く").click();
  await button(card(page), "別の PC で見ている").click();
  await expect(part(card(page), "env-away")).toBeVisible();
  expect(sent(world, "open")).toHaveLength(2);
});

test("スマートフォンの幅で、プロジェクトのページでも会話の進捗のパネルでも、横にはみ出さず、押せる要素が下限の大きさ以上", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "狭い幅だけで見る");
  await open(page, PAGE);
  const sound = async () => {
    await expect(part(card(page), "env-memory")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
  };
  await sound();
  expect((await new AxeBuilder({ page }).include(`[data-env="${PROJECT}"]`).analyze()).violations).toEqual([]);
  await page.goto(`/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await panelToggle(page).click();
  await page.locator('[data-card="local-env"] summary').first().click();
  await sound();
});

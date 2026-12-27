import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, receive } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn } from "./support/network.ts";
import { changesOf, MACHINE, PROJECT, type Row, serveNdfSettings, SES } from "./support/ndf-settings-world.ts";
import { panelToggle } from "./support/panel.ts";

// ローカル検証環境のカード（#2905。docs/nd-factory/local-environment.md の「フロント」）。PC とスマートフォンの幅で打つ。
// フロントは頼みを送るだけなので、nd ランタイムが済ませた結果は、一覧の行を差し替えて表す

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const OTHER = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
const APP = "http://shop.localhost:18081";
const GATE_KEY = "EXAMPLE-".repeat(5);
const PLACES = { プロジェクト: `/p/${PROJECT}/settings?item=local-env`, 所有PC: `/me/machines?machine=${MACHINE}&item=local-env` };

const envRow = (over: Row = {}): Row => ({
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
  ...over,
});
const stopped = (reason: string, over: Row = {}) => envRow({ state: "stopped", reason, ...over });

type Scene = { envs?: Row[]; on?: boolean; machine?: Row; container?: Row };

async function open(page: Page, path: string, { envs = [envRow()], on = true, machine = {}, container = {} }: Scene = {}): Promise<LocalWorld> {
  const world = await serveNdfSettings(page);
  Object.assign(world.machine, machine);
  Object.assign(world.session!, { session_id: "claude-1" });
  setContainer(world, container);
  Object.assign(world.replies, {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "local_environment", on }] } },
    "projects.get": { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 1, shared_document_repository: null, cloud_federation: null } },
    "secrets.list": listOf([]),
    "ndf_setting_changes.get": changesOf(),
    "session_queues.list": listOf([]),
    "issue_candidates.list": listOf([]),
    "local_envs.list": listOf(envs),
    "local_envs.open": { ok: true, item: { machine_id: MACHINE, project_id: PROJECT, urls: { local: APP, tailnet: null }, gate_key: GATE_KEY } },
  });
  for (const kind of ["start", "stop", "remove"]) {
    // 頼みを受けると、済むまで requested が付く
    world.replies[`local_envs.${kind}`] = () => {
      become(world, envs.map((env) => ({ ...env, requested: kind })));
      return { ok: true, item: { machine_id: MACHINE, project_id: PROJECT, requested: kind } };
    };
  }
  await signIn(page, path);
  return world;
}

const become = (world: LocalWorld, envs: Row[]) => {
  world.replies["local_envs.list"] = listOf(envs);
};
const card = (page: Page) => page.locator(`[data-env="${PROJECT}"]`);
const TALK = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
const setContainer = (world: LocalWorld, over: Row) => {
  const [first] = (world.replies["session_containers.list"] as { items: Row[] }).items;
  world.replies["session_containers.list"] = listOf([{ ...first, ...over }]);
};
const part = (at: Locator, name: string) => at.locator(`[data-part="${name}"]`);
const button = (at: Locator, name: string) => at.getByRole("button", { name, exact: true });
const sent = (world: LocalWorld, kind: string) => world.calls.filter(({ name }) => name === `local_envs.${kind}`).map(({ item }) => item);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

for (const [place, path] of Object.entries(PLACES)) {
  test(`${place}のページで、確認なしに止める・動かすを押せ、そばにメモリが出る`, async ({ page }) => {
    const world = await open(page, path);
    const env = card(page);
    await expect(env).toHaveAttribute("data-state", "running");
    await expect(part(env, "env-memory")).toHaveText("メモリ 540 MB を使っています（うち DB 60 MB）");
    expect(await fits(page)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
    expect((await new AxeBuilder({ page }).include(`[data-env="${PROJECT}"]`).analyze()).violations).toEqual([]);

    await button(env, "止める").click();
    await expect(part(env, "env-state")).toHaveText("止めています");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    become(world, [stopped("user")]);
    await receive(page);
    await expect(part(env, "env-reason")).toHaveText("止めました。データは残っています。");
    await expect(part(env, "env-memory")).toHaveText("メモリは使っていません（動かすと約 540 MB）");
    await expect(button(env, "アプリを開く")).toBeDisabled();

    await button(env, "動かす").click();
    await expect(part(env, "env-state")).toHaveText("準備中");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    become(world, [envRow()]);
    await receive(page);
    await expect(part(env, "env-state")).toHaveText("動作中");
    const target = { machine_id: MACHINE, project_id: PROJECT };
    expect(sent(world, "stop")).toEqual([expect.objectContaining(target)]);
    expect(sent(world, "start")).toEqual([expect.objectContaining(target)]);
  });
}

test("止まった理由ごとに、違う文が出る", async ({ page }) => {
  const reasons = {
    user: "止めました。データは残っています。",
    last_session: "最後のセッションが止まったので、止めました。データは残っています。",
    idle: "1 時間使わなかったので、止めました。データは残っています。",
    machine: "PC を休ませたか、PC が再起動したので、止まりました。データは残っています。",
    storage: "ストレージの空きが少ないので、止めました。データは残っています。",
  };
  const envs = Object.keys(reasons).map((reason, n) => stopped(reason, { project_id: `prj_01935b4e-7c2a-7d10-8f3e-00000000a02${n}`, name: reason.replace("_", "-") }));
  await open(page, PLACES.所有PC, { envs });
  await expect(page.locator('[data-part="env-reason"]')).toHaveText(Object.values(reasons));
});

test("消すときだけ確認を出し、やめると何も送らない", async ({ page }) => {
  const world = await open(page, PLACES.所有PC);
  const dialog = page.getByRole("dialog");
  await button(card(page), "消す").click();
  await expect(dialog).toContainText("検証用のデータ（1.2 GB）を消します。データは元に戻せません");
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await expect(dialog).toHaveCount(0);
  expect(sent(world, "remove")).toEqual([]);

  await button(card(page), "消す").click();
  await dialog.getByRole("button", { name: "消す", exact: true }).click();
  await expect(part(card(page), "env-state")).toHaveText("消しています");
  for (const name of ["アプリを開く", "動かす", "止める", "消す"]) await expect(card(page).getByRole("button", { name, exact: true, disabled: false })).toHaveCount(0);
  expect(sent(world, "remove")).toHaveLength(1);
  become(world, []);
  await receive(page);
  await expect(part(page.locator("main"), "local-envs")).toHaveText("このPC に検証環境はありません。");
});

test("所有PC のページは、その PC の検証環境をプロジェクトごとに並べる", async ({ page }) => {
  await open(page, PLACES.所有PC, { envs: [envRow(), stopped("idle", { project_id: OTHER, name: "blog" })] });
  await expect(page.locator('[data-part="env-title"]')).toHaveText(["acme-web", "blog"]);
});

test("アプリを開くと、同じ PC かを 1 回だけ聞き、合言葉を付けて新しいタブで開く", async ({ page, context }) => {
  test.skip(page.viewportSize()!.width < 640, "スマートフォンの幅では聞かない");
  const opened: string[] = [];
  await context.route(`${APP}/**`, (route) => {
    opened.push(route.request().url());
    return route.fulfill({ contentType: "text/html", body: "<title>shop</title>" });
  });
  const world = await open(page, PLACES.プロジェクト);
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

test("スマートフォンの幅では、同じ PC かを聞かず、所有PC で開くことを伝える", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "PC の幅では聞く");
  const world = await open(page, PLACES.プロジェクト);
  await button(card(page), "アプリを開く").click();
  await expect(part(card(page), "env-away")).toBeVisible();
  await expect(part(card(page), "env-where")).toHaveCount(0);
  expect(sent(world, "open")).toEqual([]);
});

test("所有PC がオフラインなら、どのボタンも押せず、理由を出す", async ({ page }) => {
  await open(page, PLACES.所有PC, { machine: { state: "offline" } });
  await expect(part(card(page), "env-offline")).toContainText("がオンラインになると操作できます");
  await expect(card(page).getByRole("button", { disabled: false })).toHaveCount(0);
});

test("会話の進捗のパネルから止められる", async ({ page }) => {
  const world = await open(page, TALK);
  await panelToggle(page).click();
  const pane = page.locator('[data-card="local-env"]');
  await expect(pane.locator("summary").first()).toContainText("動作中");
  await pane.locator("summary").first().click();
  await expect(part(card(page), "env-memory")).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await button(card(page), "止める").click();
  await expect(part(card(page), "env-state")).toHaveText("止めています");
  expect(sent(world, "stop")).toHaveLength(1);
});

const stopResult = (page: Page) => page.locator('[data-part="control-local-env"]');
const resume = (page: Page) => page.locator('[data-control="resume"]:visible').first();

test("最後のセッションを止めた結果に、検証環境も止めたことが 1 行出る", async ({ page }) => {
  await open(page, TALK, { container: { state: "stopped", stopped_local_env: "shop" } });
  await expect(stopResult(page)).toHaveText("セッションを止めました。検証環境も止めました。");
});

test("ほかのセッションが動いていて検証環境を止めなかったときは、その 1 行を出さない", async ({ page }) => {
  await open(page, TALK, { container: { state: "stopped" } });
  await expect(resume(page)).toBeVisible();
  await expect(stopResult(page)).toHaveCount(0);
});

test.describe("フィーチャートグルが Off の間は、出さず、読みもしない", () => {
  for (const [place, path] of Object.entries(PLACES)) {
    test(place, async ({ page }) => {
      const world = await open(page, path, { on: false });
      await expect(page.locator("main [data-item]").first()).toBeVisible();
      await expect(page.locator('[data-item="local-env"]')).toHaveCount(0);
      expect(sent(world, "list")).toEqual([]);
    });
  }

  test("会話の進捗のパネル", async ({ page }) => {
    const world = await open(page, TALK, { on: false });
    await panelToggle(page).click();
    await expect(page.locator('[data-panel="queue"] [data-part="queue-empty"]')).toBeVisible();
    await expect(page.locator('[data-card="local-env"]')).toHaveCount(0);
    expect(sent(world, "list")).toEqual([]);
  });

  test("セッションを止めた結果", async ({ page }) => {
    await open(page, TALK, { on: false, container: { state: "stopped", stopped_local_env: "shop" } });
    await expect(resume(page)).toBeVisible();
    await expect(stopResult(page)).toHaveCount(0);
  });
});

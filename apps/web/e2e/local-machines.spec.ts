import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";
import { threePlaces } from "./support/three-places.ts";

// マシン別の一覧・手元の会話・所有PC のページの配置（#399・#616）。知らせが重なったときと、切れ目の無い長い名前で、横にはみ出さず、押せる要素が下限の大きさ以上であること。
// 出し分け・文・押した後の動きは、単体テストの test/machines-app.test.tsx が見る

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** PC とスマートフォンの幅で、横にはみ出さず、押せる要素が下限の大きさ以上 */
async function sound(page: Page, scene: string): Promise<void> {
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await fits(page), `${scene} ${width}`).toBe(true);
    expect(await smallTargets(page), `${scene} ${width}`).toEqual([]);
  }
}

test("知らせが重なり、名前と発言が長くても、一覧・会話・動作環境が横にはみ出さず、長い名前は 1 行に収めて省略する", async ({ page }) => {
  const path = "/Users/acme/Library/Application Support/nd-runtime/node/current/bin/node";
  const world = threePlaces({ collector_state: "not_running", storage_unmeasured: true, node_switch_problem: "service_missing", own_service: { node_path: path }, runtime_update: { available_version: "0.5.0", supported: true, auto: true, state: null } });
  // 文の長い英語で見る
  world.replies["users.get"] = { ok: true, item: { ...SELF, locale: "en" } };
  world.session = sessionRow({ state: { kind: "working", at: new Date().toISOString() } });
  pushLines(world, [humanLine(1, "x".repeat(400))]);
  await serveLocal(page, world);
  await signIn(page, "/");
  await page.getByRole("button", { name: "By machine" }).click();
  const name = (id: string) => page.locator(`[data-local-session="${id}"] .nd-session-name`);
  await expect(page.locator('.nd-sessions [data-machine] [data-notice="node"]')).toBeVisible();
  await sound(page, "PC 別の一覧");
  expect(await name("organizer-2").evaluate((e) => [e.scrollWidth > e.clientWidth, getComputedStyle(e).textOverflow])).toEqual([true, "ellipsis"]);
  const heights = await Promise.all(["organizer-1", "organizer-2"].map(async (id) => (await name(id).boundingBox())!.height));
  expect(new Set(heights).size).toBe(1);

  await page.locator('[data-local-session="organizer-1"]').getByRole("link").click();
  await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 1");
  expect(await fits(page)).toBe(true);

  await page.goto("/me/machines?item=environment");
  await expect(page.locator('[data-part="local-machines"] [data-notice="node"]')).toContainText(path);
  await expect(page.locator('[data-part="local-machines"] [data-part="runtime-update"]')).toBeVisible();
  await sound(page, "動作環境");
});

test("R19 の ndfコンテナとその他のコンテナは、どの状態も、切れ目の無い長い名前でも横にはみ出さない（#792・#931・#956）", async ({ page }) => {
  const world = newWorld();
  // 送信と回答を許すまでは、表示しているコンテナも「その他のコンテナ」に出し、その行に PC で打つコマンド（#794）を出す
  world.machine["dev_container_input"] = false;
  const container = (name: string, state: string) => ({
    docker_container_id: name.charAt(0).repeat(64),
    name,
    source: { kind: "devcontainer", name: "f".repeat(128) },
    state,
    requested: null,
    ...(state === "shown" ? { container_id: `${"x".repeat(57)}-a1b2c3` } : {}),
  });
  const states = ["not_installed", "shown", "install_failed", "node_missing", "read_only", "stopped"];
  world.replies["dev_containers.list"] = listOf([{ machine_id: world.machine["machine_id"], items: states.map((state, i) => container(`${i}${"x".repeat(127)}`, state)), reported_at: new Date().toISOString() }]);
  await serveLocal(page, world);
  // 枠の中でも、はみ出して隠れる行が無い（コマンドは、枠の中を横に送って読む）
  const fitsIn = async (panel: Locator) => {
    expect(await fits(page)).toBe(true);
    expect(await panel.evaluate((el) => [el, ...el.querySelectorAll("*")].filter((e) => e.closest(".nd-scroll") === null && e.scrollWidth > e.clientWidth && e.clientWidth > 0).map((e) => e.tagName))).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
  };
  await signIn(page, "/me/machines?item=dev-containers");
  const others = page.locator('[data-part="dev-containers"]');
  await expect(others.locator("[data-dev-container]:visible")).toHaveCount(6);
  await expect(others).toContainText("次の 2 段で「ndfコンテナ」になり");
  const viewOnly = others.locator("[data-view-only]");
  await expect(viewOnly).toHaveCount(2);
  await expect(viewOnly.first()).toContainText("会話を表示中（表示のみ）");
  await expect(viewOnly.getByRole("button", { name: "表示を終了する" })).toHaveCount(2);
  await others.getByRole("button", { name: "会話を表示する" }).first().click();
  await expect(others.getByText("コンテナは再作成しません")).toBeVisible();
  await others.getByText("一覧に無いコンテナがあるとき").click();
  await expect(others.getByText("理由を確認できます")).toBeVisible();
  await expect(viewOnly.locator('[data-part="dev-container-input"]').first()).toContainText("dev-containers input on");
  await fitsIn(others);
  // 送信と回答を許すと、表示しているコンテナは「ndfコンテナ」へ移る
  world.machine["dev_container_input"] = true;
  await page.goto("/me/machines?item=containers");
  const ndf = page.locator('[data-part="ndf-containers"]');
  await expect(ndf.locator("[data-dev-container]:visible")).toHaveCount(2);
  await expect(ndf.getByRole("button", { name: "表示を終了する" })).toHaveCount(2);
  await expect(ndf.locator('[data-part="dev-container-input"]')).toContainText("dev-containers input off");
  await fitsIn(ndf);
});

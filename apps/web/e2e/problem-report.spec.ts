import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { containerRow, moveTo } from "./support/element-talk.ts";
import { listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// フロントで見つけた問題を、状態を添えて自分のセッションへ伝える（docs/nd-factory/problem-report.md の「操作の流れ」）。
// 添えるものの集め方と、送れない間の理由は test/problem-report.test.tsx が見る

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const WEB = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const FACTORY = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
const SETTINGS = `/p/${WEB}/settings`;
const AT = "2026-01-02T03:04:05.000Z";
const containerId = (n: number) => `ses_01935b4e-7c2a-7d10-8f3e-00000000e45${n}`;
const talkOf = (n: number) => sessionRow({ container_id: containerId(n), session_id: `organizer-${n}`, place: { name: `dev-${n}` } });
const talkPath = (n: number) => `/m/${String(sessionRow()["machine_id"])}/c/${containerId(n)}/sessions/organizer-${n}`;
const TEXT = "再読み込みしても直りません";
const RESULT = "伝えてもらった問題の結果: 起票しました";

/** acme-web のセッション S4 と acme-factory のセッション S8 が動いていて、プロジェクトの設定だけが読めない */
function worldOf(): LocalWorld {
  const world = newWorld({ session: talkOf(4), others: [talkOf(8)] });
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "problem_report", on: true }] } },
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
    "projects.list": listOf([[WEB, "acme-web"], [FACTORY, "acme-factory"]].map(([project_id, name]) => ({ project_id, team_id: TEAM, name, shared_document_repository: null }))),
    "projects.get": { ok: false, status: 503, reason: "unavailable" },
    "session_containers.list": listOf([containerRow(containerId(4), { project_id: WEB, name: "ログインの改善", short_id: 4 }), containerRow(containerId(8), { project_id: FACTORY, name: "nd-factory の直し", short_id: 8 })]),
    "local_inputs.create": { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } },
  };
  pushLines(world, [JSON.stringify({ type: "user", uuid: "u-1", timestamp: AT, message: { role: "user", content: "はじめの発言" } })]);
  return world;
}

async function open(page: Page, world: LocalWorld, path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await signIn(page, talkPath(4));
  await expect(page.getByRole("main")).toContainText("はじめの発言");
  if (path !== talkPath(4)) await moveTo(page, path);
}

const dialog = (page: Page) => page.getByRole("dialog", { name: "問題を伝える" });
const alert = (page: Page) => page.locator("main [data-state='error']").first();
const raw = (page: Page) => dialog(page).locator('[data-part="report-raw"]');
const toast = (page: Page) => page.locator('[data-message="sent"]');
const sent = (world: LocalWorld) => world.calls.filter(({ name }) => name === "local_inputs.create").map(({ item }) => ({ to: item["container_id"], text: (item["answers"] as string[])[0]! }));

async function openMenu(page: Page): Promise<void> {
  await page.locator('.nd-account > button[data-nav="account"]').click();
}

/** ダイアログがはみ出さず、押す所がどれも 44 px 以上で、axe の違反が無い */
async function expectFits(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const bad = await dialog(page).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const targets = [...element.querySelectorAll("button, select, textarea, summary, input")].filter((one) => {
      const { width, height } = one.getBoundingClientRect();
      return width < 44 || height < 44;
    });
    return [...(rect.left < 0 || rect.right > innerWidth || element.scrollWidth > element.clientWidth ? ["overflow"] : []), ...targets.map((one) => one.outerHTML.slice(0, 80))];
  });
  expect(bad).toEqual([]);
  const { violations } = await new AxeBuilder({ page }).include(".nd-dialog").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
}

test("エラーの横から伝え、結果を「会話を開く」から読む。呼ぶのは読む操作と会話の文の送信だけ", async ({ page }) => {
  const world = worldOf();
  await open(page, world, SETTINGS);
  const called: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "POST" && pathname.startsWith("/v1/")) called.push(pathname.replace("/v1/", "").replace("/", "."));
  });
  await alert(page).getByRole("button", { name: "問題を伝える" }).click();
  await expect(dialog(page).getByRole("combobox")).toHaveValue(new RegExp(containerId(4)));
  await dialog(page).getByRole("textbox").fill(TEXT);
  await dialog(page).getByText("AI に渡す文をそのまま見る").click();
  await expectFits(page);
  await page.screenshot({ path: test.info().outputPath("report.png"), fullPage: true });
  await dialog(page).getByRole("checkbox", { name: "バージョン" }).uncheck();
  const shown = await raw(page).textContent();
  await dialog(page).getByRole("button", { name: "伝える", exact: true }).click();

  await expect(toast(page)).toContainText("S4 ログインの改善 に伝えました");
  await expect(dialog(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${SETTINGS}$`));
  await page.screenshot({ path: test.info().outputPath("sent.png") });
  expect(sent(world)).toEqual([{ to: containerId(4), text: shown }]);
  const state = JSON.parse(shown!.split("[フロントの状態] ")[1]!) as Record<string, unknown>;
  expect(state).toMatchObject({ page: { route: "/p/:projectId/settings" }, place: { project: "acme-web" }, errors: [{ code: "unavailable" }], api_failures: expect.arrayContaining([expect.objectContaining({ operation: "projects.get" })]) });
  expect(state).not.toHaveProperty("versions");

  pushLines(world, [
    JSON.stringify({ type: "user", uuid: "u-2", timestamp: AT, message: { role: "user", content: shown } }),
    JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: AT, message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: RESULT }] } }),
  ]);
  await toast(page).getByRole("link", { name: "会話を開く" }).click();
  await expect(page).toHaveURL(new RegExp(`${talkPath(4)}$`));
  const flow = page.getByRole("main");
  await expect(flow).toContainText(RESULT);
  await expect(flow).toContainText(TEXT);
  await expect(flow).not.toContainText("[フロントの状態]");
  await flow.getByRole("button", { name: "添えたもの" }).click();
  await expect(flow).toContainText('"operation":"projects.get"');
  await page.screenshot({ path: test.info().outputPath("result.png") });
  expect(called.filter((name) => !/\.(list|get|image|status)$/.test(name))).toEqual(["local_inputs.create"]);
});

test("メニューから開き、違うプロジェクトのセッションを選ぶと名前が外れる。送れなければ文が残る", async ({ page }) => {
  const world = worldOf();
  world.replies["local_inputs.create"] = { ok: false, status: 409, reason: "local_machine_read_only" };
  await open(page, world, talkPath(4));
  await openMenu(page);
  await page.getByRole("button", { name: "問題を伝える" }).click();
  await expect(dialog(page).getByRole("combobox")).toHaveValue(new RegExp(containerId(4)));
  await dialog(page).getByRole("textbox").fill(TEXT);
  await dialog(page).getByRole("combobox").selectOption({ label: "S8 nd-factory の直し（acme-factory）" });
  await expect(dialog(page).getByRole("checkbox", { name: "プロジェクトとリポジトリの名前" })).not.toBeChecked();
  await expect(raw(page)).not.toContainText("acme");
  await dialog(page).getByRole("button", { name: "伝える", exact: true }).click();
  await expect(dialog(page).getByRole("alert")).toContainText("送れませんでした");
  await expect(dialog(page).getByRole("textbox")).toHaveValue(TEXT);
  await expectFits(page);
  await page.screenshot({ path: test.info().outputPath("failed.png"), fullPage: true });
});

test("ページの描画が失敗した表示からも開き、キーボードだけで送れる", async ({ page }) => {
  const world = worldOf();
  await open(page, world, talkPath(4));
  // チームのページの部品を取れなくする
  await page.route(/\/assets\/team-[^/]*\.js$/, (route) => route.abort());
  await moveTo(page, `/t/${TEAM}`);
  const entry = alert(page).getByRole("button", { name: "問題を伝える" });
  await entry.focus();
  await page.keyboard.press("Enter");
  await expect(dialog(page).getByRole("textbox")).toBeFocused();
  await expect(raw(page)).toContainText('"code":"TypeError"');
  await page.keyboard.type(TEXT);
  await page.keyboard.press("Tab");
  await expect(dialog(page).getByRole("combobox")).toBeFocused();
  // 前に伝えた先も、同じプロジェクトのセッションも無いので、本人が選ぶ
  await page.keyboard.type("S4");
  await expect(dialog(page).getByRole("combobox")).toHaveValue(new RegExp(containerId(4)));
  await page.keyboard.press("Tab");
  await expect(dialog(page).getByRole("checkbox", { name: "開いているページ" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(raw(page)).not.toContainText('"page"');
  const send = dialog(page).getByRole("button", { name: "伝える", exact: true });
  await expect(async () => {
    await page.keyboard.press("Tab");
    await expect(send).toBeFocused({ timeout: 50 });
  }).toPass();
  await page.keyboard.press("Enter");
  await expect(toast(page)).toContainText("S4 ログインの改善 に伝えました");
  expect(sent(world)).toEqual([{ to: containerId(4), text: expect.stringContaining(TEXT) }]);
});

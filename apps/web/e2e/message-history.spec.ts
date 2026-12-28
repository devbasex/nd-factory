import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork } from "./support/network.ts";
import { layoutTab } from "./support/panel.ts";

// システムメッセージの履歴のパネルとページ（#2783。docs/nd-factory/detail/system-messages.md の「システムメッセージの履歴」）。
// 幅ごとの開く場所・入口・件数・トーストとの重なりを見る。並び・絞り込み・まとめて消す・「解消」は単体テスト（message-history-panel）が見る

test.setTimeout(60_000);

const at = new Date().toISOString();
const DONE = { runtime_version: "0.5.0", runtime_update: { available_version: null, supported: true, auto: true, state: { phase: "succeeded", version: "0.5.0", problem: null, started_at: at, at } } };
/** 対処の要る知らせを 4 件重ねる */
const MANY = { collector_state: "docker_unavailable", quota_state: "storage_full", paused: true, response_unverified_at: at };

function worldOf(machine: Record<string, unknown>, on = true): LocalWorld {
  return newWorld({
    machine: machineRow(machine),
    session: sessionRow(),
    replies: { "projects.list": listOf([]), "teams.list": listOf([]), "feature_flags.get": { ok: true, item: { flags: [{ name: "message_history", on }] } } },
  });
}

const toasts = (page: Page) => page.getByRole("region", { name: "システムメッセージ", exact: true });
const history = (page: Page) => page.locator(".nd-history");
const row = (page: Page, kind: string) => history(page).locator(`[data-message="${kind}"]`);
const entry = (page: Page) => page.locator('[data-part="open-messages"]');
const more = (page: Page) => toasts(page).locator('[data-part="toast-more"]');
const tab = (page: Page) => layoutTab(page, "messages");
const paneOf = (page: Page) => page.locator('.nd-panels .dv-groupview:has([data-layout-tab="messages"])');
/** 見えているペインごとの、タブの種類の並び。左から */
const panes = (page: Page) =>
  page.locator(".nd-panels .dv-groupview").evaluateAll((views) =>
    views.filter((view) => view.getBoundingClientRect().width > 0).sort((a, b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x).map((view) => [...view.querySelectorAll("[data-layout-tab]")].map((one) => one.getAttribute("data-layout-tab"))),
  );

async function open(page: Page, machine: Record<string, unknown>, on = true): Promise<LocalWorld> {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = worldOf(machine, on);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(toasts(page)).toBeVisible({ timeout: 15_000 });
  return world;
}

async function openByCommand(page: Page): Promise<void> {
  await page.locator('[data-nav="search"]').click();
  await page.locator('.nd-search [role="combobox"]').fill("履歴");
  await page.locator('[data-candidate="action:messages"]').click();
}

async function openByMenu(page: Page): Promise<void> {
  await page.locator(".nd-account > button").click();
  await page.locator('[data-account="messages"]').click();
}

async function expectAccessible(page: Page, scope: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).include(scope).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

/** 末尾まで送ると、最後の行がトーストより上に出るか */
async function lastRowClears(page: Page): Promise<boolean> {
  const last = history(page).locator(".nd-history-row").last();
  await history(page).evaluate((element) => {
    const body = element.closest(".nd-body")!;
    body.scrollTop = body.scrollHeight;
  });
  const [rowBox, toastBox] = [(await last.boundingBox())!, (await toasts(page).boundingBox())!];
  return rowBox.y + rowBox.height <= toastBox.y || rowBox.x + rowBox.width <= toastBox.x;
}

for (const width of [1280, 800]) {
  test.describe(`${width} px`, () => {
    test.use({ viewport: { width, height: 800 } });

    test("数秒で消えたトーストを、下端の帯のアイコンから開いた履歴で読める。件数はアイコンと名前に出て、開くと消える", async ({ page }) => {
      await open(page, DONE);
      await expect(entry(page)).toHaveText("1");
      await expect(entry(page)).toHaveAccessibleName("システムメッセージの履歴。まだ見ていないもの 1 件");
      await expect(toasts(page)).toHaveCount(0, { timeout: 15_000 });
      await entry(page).click();
      await expect(row(page, "update")).toContainText("0.5.0");
      await expect(row(page, "update")).toContainText("お知らせ");
      await expect(entry(page)).toHaveText("");
      await expect(entry(page)).toHaveAccessibleName("システムメッセージの履歴");
      await expect(tab(page)).toBeFocused();
      await expect.poll(() => smallTargets(page)).toEqual([]);
      await expectAccessible(page, ".nd-history");
      await expectAccessible(page, ".nd-bar");
      // 読み直しても、開いていた履歴のタブと行が残る。同じペインでは、URL が指す会話が前に出る
      await page.reload();
      await tab(page).click({ timeout: 15_000 });
      await expect(row(page, "update")).toContainText("0.5.0", { timeout: 15_000 });
    });

    test("検索とコマンド・下端の帯・トーストの「ほか N 件」のどれからも同じ履歴が開き、2 つ目を作らない。「ほか N 件」だけがトーストを閉じる", async ({ page }) => {
      const world = await open(page, MANY);
      await expect(more(page)).toBeVisible();
      await openByCommand(page);
      await expect(row(page, "collector")).toBeVisible();
      await expect(tab(page)).toBeFocused();
      // ほかの入口から開いたときはトーストを残し、最後の行までトーストに隠れずに読める
      await expect(more(page)).toBeVisible();
      await expect.poll(() => lastRowClears(page)).toBe(true);
      await layoutTab(page, "chat").click();
      await entry(page).click();
      await expect(tab(page)).toHaveClass(/dv-active-tab/);
      await expect(tab(page)).toHaveCount(1);
      await layoutTab(page, "chat").click();
      await more(page).click();
      await expect(toasts(page)).toHaveCount(0);
      await expect(tab(page)).toHaveCount(1);
      await expect(tab(page)).toHaveClass(/dv-active-tab/);
      // 閉じた知らせの手順は、履歴の行に残る。直ると「解消」になる
      await expect(row(page, "collector").getByRole("link", { name: "動作環境を開く" })).toBeVisible();
      Object.assign(world.machine, { collector_state: "not_used" });
      await expect(row(page, "collector")).toContainText("解消", { timeout: 15_000 });
      await expect(row(page, "collector").getByRole("link")).toHaveCount(0);
    });
  });
}

test("1024 px 以上では初めはサブペインに開き、メインペインへ動かして閉じると、次はメインペインに開く", async ({ page }) => {
  await open(page, DONE);
  await entry(page).click();
  await expect.poll(() => panes(page)).toEqual([["side"], ["chat"], ["messages"]]);
  await paneOf(page).locator(".nd-layout-menu > .nd-menu-button").click();
  await expect(paneOf(page).locator('[data-part="panel-home"]')).toHaveText("システムメッセージの履歴はサブペインに開きます");
  await paneOf(page).locator('[data-control="move-to-main"]').click();
  await expect.poll(() => panes(page)).toEqual([["side"], ["chat", "messages"]]);
  await tab(page).locator(".dv-default-tab-action").click();
  await expect(tab(page)).toHaveCount(0);
  await entry(page).click();
  await expect.poll(() => panes(page)).toEqual([["side"], ["chat", "messages"]]);
  await expect(row(page, "update")).toBeVisible();
});

test.describe("800 px の開く場所", () => {
  test.use({ viewport: { width: 800, height: 800 } });

  test("640〜1023 px では、メインペインのタブに開く", async ({ page }) => {
    await open(page, DONE);
    await entry(page).click();
    await expect.poll(() => panes(page)).toEqual([["side"], ["chat", "messages"]]);
  });
});

test.describe("390 px", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("人のマークのメニューから開いた履歴のページで、消えたトーストを読め、「戻る」で会話へ戻る", async ({ page }) => {
    await open(page, DONE);
    await expect(entry(page)).toBeHidden();
    await expect(toasts(page)).toHaveCount(0, { timeout: 15_000 });
    await openByMenu(page);
    await expect(page.getByRole("heading", { level: 1, name: "システムメッセージの履歴" })).toBeVisible();
    await expect(row(page, "update")).toContainText("0.5.0");
    await expect.poll(() => smallTargets(page)).toEqual([]);
    await expectAccessible(page, ".nd-history-page");
    await page.locator('[data-part="history-back"]').click();
    await expect(page.locator(".nd-composer")).toBeVisible();
  });

  test("トーストの「ほか N 件」でも履歴のページが開き、出ていたトーストが閉じて、手順は行に残る。メニューから開くとトーストを残し、行を隠さない", async ({ page }) => {
    await open(page, MANY);
    await openByMenu(page);
    await expect(row(page, "collector")).toBeVisible();
    await expect(more(page)).toBeVisible();
    await expect.poll(async () => {
      const [top, stack] = [(await page.locator(".nd-history-head").boundingBox())!, (await toasts(page).boundingBox())!];
      return top.y >= stack.y + stack.height;
    }).toBe(true);
    await page.locator('[data-part="history-back"]').click();
    await expect(page.locator(".nd-composer")).toBeVisible();
    await more(page).click();
    await expect(toasts(page)).toHaveCount(0);
    await expect(row(page, "collector").getByRole("link", { name: "動作環境を開く" })).toBeVisible();
  });
});

test("トグルが Off なら入口が出ず、「ほか N 件」はその場で残りのトーストを広げる", async ({ page }) => {
  await open(page, MANY, false);
  await expect(entry(page)).toHaveCount(0);
  await more(page).click();
  await expect(toasts(page).locator("[data-message]")).toHaveCount(4);
  await expect(tab(page)).toHaveCount(0);
});

test("「ほか N 件」で履歴を開いても、期限のある問いのトーストは残り、そのまま答えられる", async ({ page }) => {
  const session = "ses_01935b4e-7c2a-7d10-8f3e-00000000e783";
  const container = {
    machine_id: machineRow()["machine_id"], session_id: session, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a101", repository: "acme/web", branch: "main", name: "請求の直し", state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: CREATED_AT, updated_at: CREATED_AT,
    context_extension: { wait_id: "ab".repeat(32), until: new Date(Date.now() + 170_000).toISOString(), answer: null, result: null },
  };
  const world = worldOf(MANY);
  world.replies["session_containers.list"] = listOf([container]);
  world.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "message_history", on: true }, { name: "context_extension", on: true }] } };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, urlOf());
  const ask = toasts(page).locator(`[data-message="extension:${session}"]`);
  await expect(ask).toBeVisible({ timeout: 15_000 });
  await more(page).click();
  await expect(row(page, "collector")).toBeVisible();
  await expect(toasts(page).locator("[data-message]")).toHaveCount(1);
  await expect(ask.getByRole("button", { name: "延長する" })).toBeEnabled();
});

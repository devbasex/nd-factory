import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, machineRow, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// PC の知らせを、システムメッセージとしてトーストで出す（#2224・docs/nd-factory/detail/web-ui.md の「システムメッセージとトースト」）。
// 発言の多い会話を末尾で開いたまま、390・800・1280 px で確かめる

test.setTimeout(60_000);

const VIEWPORTS: Readonly<Record<string, { width: number; height: number }>> = { phone: { width: 390, height: 844 }, tablet: { width: 800, height: 1024 }, desktop: { width: 1280, height: 800 } };

test.beforeEach(async ({ page }, { project }) => {
  await page.setViewportSize(VIEWPORTS[project.name]!);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const at = new Date().toISOString();
const updateOf = (phase: string | null, problem: string | null = null) => ({
  available_version: phase === "succeeded" ? null : "0.5.0",
  supported: true,
  auto: true,
  state: phase === null ? null : { phase, version: "0.5.0", problem, started_at: at, at },
});
const FAILED = { runtime_update: updateOf("failed", "fetch_failed") };
const DOCKER = { collector_state: "docker_unavailable" };

function worldOf(machine: Record<string, unknown>): LocalWorld {
  const world = newWorld({
    machine: machineRow(machine),
    session: sessionRow(),
    replies: { "projects.list": listOf([]), "teams.list": listOf([]), "machine_runtime.update": { ok: true, item: { machine_id: machineRow()["machine_id"], version: "0.5.0" } } },
  });
  pushLines(world, Array.from({ length: 60 }, (_, n) => humanLine(n, ` ${"本文 ".repeat(30)}`)));
  return world;
}

const stack = (page: Page) => page.getByRole("region", { name: "システムメッセージ" });
const toast = (page: Page, kind: string) => stack(page).locator(`[data-message="${kind}"]`);
const more = (page: Page) => stack(page).locator('[data-part="toast-more"]');
const flow = (page: Page) => page.locator(".nd-chat-flow");
const last = (page: Page) => flow(page).getByRole("article").last();
const isPhone = (page: Page) => page.viewportSize()!.width < 640;
const boxOf = async (target: Locator) => (await target.boundingBox())!;

async function open(page: Page, machine: Record<string, unknown>) {
  const world = worldOf(machine);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(last(page)).toBeInViewport({ timeout: 15_000 });
  return world;
}

async function overlaps(a: Locator, b: Locator): Promise<boolean> {
  const [one, two] = [await boxOf(a), await boxOf(b)];
  return one.x < two.x + two.width && two.x < one.x + one.width && one.y < two.y + two.height && two.y < one.y + one.height;
}

test("会話を末尾で開いたまま、更新の失敗と Docker の知らせがトーストで出て、ボタンと手順まで進める。会話の本文には出ない", async ({ page }) => {
  const world = await open(page, { ...FAILED, ...DOCKER });
  await expect(toast(page, "update")).toContainText("0.5.0 を取得できませんでした");
  await expect(toast(page, "update").getByRole("alert")).toBeVisible();
  // 640 px 未満では 1 件だけを出し、残りをまとめる
  if (isPhone(page)) await more(page).click();
  await expect(toast(page, "collector")).toContainText("Docker が止まっています");
  await expect(page.locator(".nd-local-session")).not.toContainText("Docker が止まっています");
  await expect(page.locator(".nd-local-session")).not.toContainText("取得できませんでした");
  // 滑り込んでいる間は、大きさに端数が出る
  await expect.poll(() => smallTargets(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await toast(page, "update").getByRole("button", { name: "更新する" }).click();
  await expect.poll(() => world.calls.filter(({ name }) => name === "machine_runtime.update").length).toBe(1);
  await toast(page, "collector").getByRole("link", { name: "動作環境を開く" }).click();
  await expect(page).toHaveURL(/\/me\/machines\?machine=.*item=environment/);
  // ページを移っても、同じ場所に残る
  await expect(toast(page, "update")).toBeVisible();
});

test("トーストは入力欄と下端の帯に重ならず、入力欄が伸びても離れる", async ({ page }) => {
  await open(page, { ...FAILED, ...DOCKER });
  await expect(toast(page, "update")).toBeVisible();
  const composer = page.locator(".nd-composer");
  const bar = page.locator(isPhone(page) ? ".nd-band" : ".nd-bar");
  const clear = async () => [await overlaps(stack(page), composer), await overlaps(stack(page), bar)];
  await expect.poll(clear).toEqual([false, false]);
  const box = await boxOf(stack(page));
  const { width, height } = page.viewportSize()!;
  expect(box.x + box.width).toBeGreaterThan(width - 24);
  if (isPhone(page)) expect(box.y).toBeLessThan(80);
  else expect(box.y + box.height).toBeGreaterThan(height / 2);
  await composer.locator("textarea").fill("行\n".repeat(12));
  await expect.poll(() => overlaps(stack(page), composer)).toBe(false);
});

test("出ても消えても、読んでいる発言の位置とフォーカスが動かない", async ({ page }) => {
  const world = await open(page, {});
  const field = page.locator(".nd-composer textarea");
  await field.focus();
  await page.mouse.move(page.viewportSize()!.width / 2, page.viewportSize()!.height / 2);
  await page.mouse.wheel(0, -500);
  const read = flow(page).getByRole("article").filter({ hasText: "発言 55 " });
  let top = Number.NaN;
  // なめらかな送りが止まるまで待つ
  await expect.poll(async () => {
    const before = top;
    top = (await boxOf(read)).y;
    return before === top;
  }).toBe(true);
  Object.assign(world.machine, DOCKER);
  await expect(toast(page, "collector")).toBeVisible({ timeout: 15_000 });
  expect((await boxOf(read)).y).toBe(top);
  await expect(field).toBeFocused();
  world.machine["collector_state"] = "not_used";
  await expect(toast(page, "collector")).toHaveCount(0, { timeout: 15_000 });
  expect((await boxOf(read)).y).toBe(top);
  await expect(field).toBeFocused();
});

test("4 件以上は「ほか N 件」にまとまり、押すと全部が出る", async ({ page }) => {
  await open(page, { ...FAILED, ...DOCKER, paused: true, quota_state: "storage_full", storage_unmeasured: true });
  const shown = stack(page).locator("[data-message]");
  const limit = isPhone(page) ? 1 : 3;
  await expect(shown).toHaveCount(limit);
  await more(page).filter({ hasText: `ほか ${5 - limit} 件` }).click();
  await expect(shown).toHaveCount(5);
  // 全部を出しても、入力欄に重ならない高さの中で送れる
  await expect.poll(() => overlaps(stack(page), page.locator(".nd-composer"))).toBe(false);
  await shown.last().scrollIntoViewIfNeeded();
  await expect(shown.last()).toBeInViewport();
});

test("キーボードだけでトーストのボタンを押し、閉じられ、読み込み直しても出直さない", async ({ page }) => {
  const world = await open(page, FAILED);
  await expect(toast(page, "update")).toBeVisible();
  await page.locator(".nd-composer textarea").focus();
  const update = toast(page, "update").getByRole("button", { name: "更新する" });
  for (let i = 0; i < 60 && !(await update.evaluate((e) => e === document.activeElement)); i += 1) await page.keyboard.press("Tab");
  await expect(update).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => world.calls.some(({ name }) => name === "machine_runtime.update")).toBe(true);
  await page.keyboard.press("Tab");
  await expect(toast(page, "update").getByRole("button", { name: "閉じる" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(stack(page)).toHaveCount(0);
  await page.reload();
  await expect(last(page)).toBeInViewport({ timeout: 15_000 });
  const reads = () => world.calls.filter(({ name }) => name === "machines.list").length;
  const before = reads();
  await expect.poll(reads, { timeout: 15_000 }).toBeGreaterThan(before + 3);
  await expect(stack(page)).toHaveCount(0);
});

test("フォーカスした要素を、トーストの下に隠さない", async ({ page }) => {
  await open(page, DOCKER);
  await expect(toast(page, "collector")).toBeVisible();
  const box = await boxOf(stack(page));
  // トーストの真下にある、押せる要素の代わり
  await page.evaluate(({ x, y, height }) => {
    const button = Object.assign(document.createElement("button"), { id: "under", textContent: "下の要素" });
    button.style.cssText = `position:fixed;left:${x + 20}px;top:${y + height / 2}px`;
    document.body.prepend(button);
  }, box);
  const under = page.locator("#under");
  await under.focus();
  await expect.poll(() => overlaps(stack(page), under)).toBe(false);
  expect((await boxOf(stack(page))).y).toBeGreaterThanOrEqual(0);
});

test("2 台の PC が同じバージョンへ更新している間は 1 つのトーストで、両方の名前と段階が読め、全部終わると「更新しました」に替わって消える", async ({ page }) => {
  const OTHER = "mch_01935b4e-7c2a-7d10-8f3e-00000000e202";
  const world = worldOf({ runtime_update: updateOf("fetching") });
  const other = machineRow({ machine_id: OTHER, name: "beta-pc", runtime_update: updateOf("restarting") });
  world.others.push(sessionRow({ machine_id: OTHER, session_id: "organizer-2", name: "beta-organizer" }));
  world.replies["machines.list"] = () => listOf([world.machine, other]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(toast(page, "update")).toContainText("0.5.0 を取得しています", { timeout: 15_000 });
  // 読み込み直さずに、もう 1 台の会話へ移る
  await page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, `/m/${OTHER}/c/dev-0/sessions/organizer-2`);
  const group = toast(page, "update:0.5.0");
  await expect(group).toContainText("PC 2 台を更新しています");
  await expect(stack(page).locator("[data-message]")).toHaveCount(1);
  await expect(more(page)).toHaveCount(0);
  for (const line of ["acme-pc: 0.5.0 を取得しています", "beta-pc: 0.5.0 で起動し直して、再接続しています"]) await expect(group.getByText(line)).toBeInViewport({ ratio: 1 });
  await expect.poll(() => smallTargets(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  world.machine["runtime_update"] = updateOf("succeeded");
  other["runtime_update"] = updateOf("succeeded");
  await expect(group).toContainText("PC 2 台を更新しました", { timeout: 15_000 });
  await expect(stack(page)).toHaveCount(0, { timeout: 15_000 });
});

import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, machineRow, newWorld, pushLines, receive, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// PC の知らせを、システムメッセージとしてトーストで出す（#2224・docs/nd-factory/detail/system-messages.md の「システムメッセージとトースト」）。
// 発言の多い会話を末尾で開いたまま確かめる。
// まとめ方・閉じ方・キーボード・避ける幅・複数の PC の更新は、単体テスト（toast-stack・system-messages・machine-messages）が見る

test.beforeEach(async ({ page }) => {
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
const flow = (page: Page) => page.locator(".nd-chat-flow");
const last = (page: Page) => flow(page).getByRole("article").last();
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

test("会話を末尾で開いたまま、更新の失敗と Docker の知らせがトーストで出て、入力欄に重ならず、ボタンと手順まで進める。会話の本文には出ない", async ({ page }) => {
  const world = await open(page, { ...FAILED, ...DOCKER });
  await expect(toast(page, "update")).toContainText("0.5.0 を取得できませんでした");
  await expect(toast(page, "update").getByRole("alert")).toBeVisible();
  await expect(toast(page, "collector")).toContainText("Docker が止まっています");
  await expect(page.locator(".nd-local-session")).not.toContainText("Docker が止まっています");
  await expect(page.locator(".nd-local-session")).not.toContainText("取得できませんでした");
  // 滑り込んでいる間は、大きさに端数が出る
  await expect.poll(() => smallTargets(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // 入力欄と下端の帯に重ならず、入力欄が伸びても離れる
  const composer = page.locator(".nd-composer");
  await expect.poll(async () => [await overlaps(stack(page), composer), await overlaps(stack(page), page.locator(".nd-bar"))]).toEqual([false, false]);
  await composer.locator("textarea").fill("行\n".repeat(12));
  await expect.poll(() => overlaps(stack(page), composer)).toBe(false);
  await toast(page, "update").getByRole("button", { name: "更新する" }).click();
  await expect.poll(() => world.calls.filter(({ name }) => name === "machine_runtime.update").length).toBe(1);
  await toast(page, "collector").getByRole("link", { name: "動作環境を開く" }).click();
  await expect(page).toHaveURL(/\/me\/machines\?machine=.*item=environment/);
  // ページを移っても、同じ場所に残る
  await expect(toast(page, "update")).toBeVisible();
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
  await receive(page);
  await expect(toast(page, "collector")).toBeVisible({ timeout: 15_000 });
  expect((await boxOf(read)).y).toBe(top);
  await expect(field).toBeFocused();
  world.machine["collector_state"] = "not_used";
  await receive(page);
  await expect(toast(page, "collector")).toHaveCount(0, { timeout: 15_000 });
  expect((await boxOf(read)).y).toBe(top);
  await expect(field).toBeFocused();
});

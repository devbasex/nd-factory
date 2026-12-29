import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話の入力欄の命令の候補（#1492。local-conversation.md の「命令の候補」）。
// 狭く低い窓での一覧の配置だけを見る。絞り込みとキーの動きは、単体テスト（command-candidates・command-menu）が見る

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const COMMANDS = {
  skills: [
    { name: "ndf:release", description: "Release a merged change." },
    { name: "ndf:cross-review", description: "Review a PR with several AIs." },
    { name: "ndf:backlog-refinement", description: "Tidy the issue list." },
  ],
  builtins: ["compact", "clear"],
};

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const box = (page: Page) => page.locator(".nd-composer-box");
const field = (page: Page) => box(page).locator("textarea");
const menu = (page: Page) => page.getByRole("listbox", { name: "命令の候補" });
const options = (page: Page) => menu(page).getByRole("option");

async function openChat(page: Page): Promise<void> {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "acme-app" }, state: { kind: "waiting", at: new Date().toISOString() }, commands: COMMANDS }) });
  world.replies["local_inputs.list"] = listOf([]);
  world.replies["session_queues.list"] = listOf([]);
  pushLines(world, [humanLine(0)]);
  await serveLocal(page, world);
  await signIn(page, urlOf().replace("/c/dev-0/", `/c/${SES}/`));
  await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 0");
}

test("スマートフォンの幅（360 px × 640 px）でも、一覧は欄と送るボタンを隠さず、押して選べる", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await openChat(page);
  await field(page).fill("/");
  await expect(menu(page)).toBeVisible();
  const [list, field_, send] = await Promise.all([menu(page).boundingBox(), field(page).boundingBox(), box(page).getByRole("button", { name: "送る", exact: true }).boundingBox()]);
  expect(list!.y + list!.height).toBeLessThanOrEqual(field_!.y);
  expect(list!.y + list!.height).toBeLessThanOrEqual(send!.y);
  expect(list!.y).toBeGreaterThanOrEqual(0);
  expect(list!.x).toBeGreaterThanOrEqual(0);
  expect(list!.x + list!.width).toBeLessThanOrEqual(360);
  expect(await smallTargets(page)).toEqual([]);
  for (const row of await options(page).all()) {
    const at = await row.boundingBox();
    if (at !== null && at.y >= list!.y && at.y + at.height <= list!.y + list!.height) expect(at.height).toBeGreaterThanOrEqual(44);
  }
  expect((await new AxeBuilder({ page }).include(".nd-composer").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  // 入りきらない行は、一覧の中で送って押す
  const last = menu(page).locator("[data-command='ndf:release']");
  await last.scrollIntoViewIfNeeded();
  await last.click();
  await expect(field(page)).toHaveValue("/ndf:release ");
});

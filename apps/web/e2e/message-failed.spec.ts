import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 渡せなかった文の送り直しと消す操作、入力欄のまわりの案内（#849）

type Row = Record<string, unknown>;
const inputOf = (n: number, over: Row): Row => ({ input_id: `inp_01935b4e-7c2a-7d10-8f3e-00000000e90${n}`, question_id: null, answers: [`文 ${n}`], state: "failed", created_at: new Date().toISOString(), ...over });

async function open(page: Page, over: Partial<LocalWorld> = {}, inputs: readonly Row[] = []): Promise<LocalWorld> {
  const world = newWorld(over);
  world.replies["local_inputs.list"] = listOf(inputs);
  pushLines(world, [humanLine(0)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(page.locator(".nd-composer textarea")).toBeVisible();
  return world;
}

const messages = (page: Page) => page.locator(".nd-sent-messages [data-message]");
const named = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === name).map((c) => c.item);

test("渡せなかった文を、欄へ戻して送り直せ、消せる。消した文は開き直しても出ない", async ({ page }) => {
  const rows = [inputOf(1, { failure: "not_delivered" }), inputOf(2, { failure: "unconfirmed" })];
  const world = await open(page, {}, rows);
  await expect(messages(page).nth(0)).toContainText("Claude に届いていません");
  await expect(messages(page).nth(1)).toContainText("届いたか確認できない");
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(".nd-composer").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  // 1 行には先の文とボタンだけを出し、押すと 2 つとも読める
  await page.locator(".nd-dock-line > details > summary").click();
  await expect(messages(page).nth(1)).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("failed.png") });

  // 操作が届いた時に、その文の状態を移す。先に移すと、押す前の読み直しで行が消える
  Object.defineProperty(world.replies, "local_inputs.withdraw", {
    enumerable: true,
    get: () => {
      const { input_id } = named(world, "local_inputs.withdraw").at(-1)!;
      rows.find((row) => row["input_id"] === input_id)!["state"] = "withdrawn";
      return { ok: true, item: { input_id } };
    },
  });
  await messages(page).filter({ hasText: "文 1" }).getByRole("button", { name: "もう一度送る" }).click();
  await expect(page.locator(".nd-composer textarea")).toHaveValue("文 1");
  await expect(page.locator(".nd-composer textarea")).toBeFocused();
  expect(named(world, "local_inputs.create")).toEqual([]);
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: inputOf(3, {})["input_id"] } };
  await page.keyboard.press("Enter");
  await expect(page.locator(".nd-composer textarea")).toHaveValue("");
  await expect.poll(() => named(world, "local_inputs.create").map((item) => item["answers"])).toEqual([["文 1"]]);

  await page.locator(".nd-composer").getByRole("button", { name: "消す", exact: true }).click();
  await expect(messages(page)).toHaveCount(0);
  expect(named(world, "local_inputs.withdraw").map((item) => item["input_id"])).toEqual(rows.map((row) => row["input_id"]));
  await page.reload();
  await expect(page.locator(".nd-composer textarea")).toBeVisible();
  await page.waitForTimeout(500);
  await expect(messages(page)).toHaveCount(0);
});

for (const locale of ["ja-JP", "en-US"]) {
  test.describe(locale, () => {
    test.use({ locale });
    test("渡る時の案内は欄の中の薄い文で出し、行を足さない。許可を待つ間に書き始めたときだけ、答えにならないことと行き先を 1 行で出す", async ({ page }) => {
      const at = new Date().toISOString();
      const world = await open(page, { session: sessionRow({ state: { kind: "waiting", at } }) });
      const box = page.locator(".nd-composer textarea");
      const before = await box.getAttribute("placeholder");
      world.session = sessionRow({ state: { kind: "working", at } });
      await expect(box).not.toHaveAttribute("placeholder", before!);
      await expect(page.locator(".nd-dock-line, .nd-dock-text")).toHaveCount(0);

      world.session = sessionRow({ state: { kind: "waiting", at, terminal_waiting: true } });
      await expect(page.locator('.nd-queue-band [data-group="answer"]')).toBeVisible({ timeout: 15_000 });
      const approval = page.locator('[data-part="not-approval"]');
      await expect(approval).toHaveCount(0);
      await box.fill("ok");
      await expect(approval.getByRole("link")).toHaveAttribute("href", /^\/approvals/);
      expect(await approval.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(44);
      expect(await smallTargets(page)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath("waiting.png") });
    });
  });
}

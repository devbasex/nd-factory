import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { containerRow, moveTo } from "./support/element-talk.ts";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// フロントで見つけた問題を自分のセッションへ伝えるダイアログ（docs/nd-factory/problem-report.md の「操作の流れ」）の配置。
// 添えるものの集め方・送る先の選び直し・送った後と送れなかったとき・描けなかったページからの入口は test/problem-report.test.tsx、
// 会話に出る「添えたもの」は test/local-render.test.tsx が見る

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

const WEB = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const dialog = (page: Page) => page.getByRole("dialog", { name: "問題を伝える" });

/** ダイアログがはみ出さず、押す所がどれも 44 px 以上 */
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
}

async function expectAccessible(page: Page): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).include(".nd-dialog").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
}

test("渡す文を開き、送れなかった理由が出ても、PC とスマートフォンの幅に収まる", async ({ page }) => {
  const container = "ses_01935b4e-7c2a-7d10-8f3e-00000000e454";
  const session = sessionRow({ container_id: container });
  const world = newWorld({ session });
  // プロジェクトの設定だけが読めない
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "problem_report", on: true }] } },
    "projects.get": { ok: false, status: 503, reason: "unavailable" },
    "session_containers.list": listOf([containerRow(container, { project_id: WEB, name: "ログインの改善", short_id: 4 })]),
    "local_inputs.create": { ok: false, status: 409, reason: "local_machine_read_only" },
  };
  pushLines(world, [humanLine(1)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${String(session["machine_id"])}/c/${container}/sessions/${String(session["session_id"])}`);
  await expect(page.getByRole("main")).toContainText("発言 1");
  await moveTo(page, `/p/${WEB}/settings`);
  await page.locator("main [data-state='error']").first().getByRole("button", { name: "問題を伝える" }).click();
  await expect(dialog(page).getByRole("combobox")).toHaveValue(new RegExp(container));
  await dialog(page).getByRole("textbox").fill("再読み込みしても直りません");
  await dialog(page).getByText("AI に渡す文をそのまま見る").click();
  await dialog(page).getByRole("button", { name: "伝える", exact: true }).click();
  await expect(dialog(page).getByRole("alert")).toContainText("送れませんでした");
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 780 });
    await expectFits(page);
  }
  await expectAccessible(page);
});

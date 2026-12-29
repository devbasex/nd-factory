import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, receive, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 欄の上の止めるボタンの配置（#765・#2374）。
// 状態に合わせてボタンが替わることと、押した後の結果は、単体テスト（local-session・message-composer-escape・response-stop）が見る

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";

const box = (page: Page) => page.locator(".nd-composer-box");
const field = (page: Page) => box(page).locator("textarea");
const composer = (page: Page) => page.locator(".nd-composer");
const button = (page: Page, name: string) => composer(page).getByRole("button", { name, exact: true });
const PENDING = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e301", question_id: null, answers: ["一つ目"], state: "pending", created_at: new Date().toISOString() };

/** 応答の途中で、渡す前の文が 1 つある会話を開く */
async function openChat(page: Page): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "acme-app" }, place_state: "running", state: { kind: "working", at: new Date().toISOString() } }) });
  world.replies["local_inputs.list"] = listOf([PENDING]);
  world.replies["session_queues.list"] = listOf([]);
  pushLines(world, [humanLine(0)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, urlOf().replace("/c/dev-0/", `/c/${SES}/`));
  await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 0");
  return world;
}

test("幅 360 px でも、止めるボタンの文字が切れず、欄と「送る」が隠れない", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  const world = await openChat(page);
  const fits = async (name: string) => {
    await field(page).fill("書きかけ");
    const halt = button(page, name);
    await expect(halt).toBeInViewport({ ratio: 1 });
    expect(await halt.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
    await expect(field(page)).toBeInViewport({ ratio: 1 });
    await expect(button(page, "送る")).toBeInViewport({ ratio: 1 });
    // 押せる範囲は欄の枠の余白へ重なるが、欄には掛からない
    const [at, below] = [(await halt.boundingBox())!, (await field(page).boundingBox())!];
    expect(at.y + at.height).toBeLessThanOrEqual(below.y + 0.5);
    expect((await field(page).boundingBox())!.width).toBeGreaterThanOrEqual(150);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
  };
  await fits("送信を取り消す");
  world.replies["local_inputs.list"] = listOf([]);
  await receive(page);
  await fits("応答を止める");
  await field(page).blur();
  // 動いていることの文は、止めるボタンと同じ行に並び、重ならず、していることが省かれない
  const doing = page.locator('.nd-activity [data-part="activity-doing"]');
  await expect(doing).toBeVisible();
  expect(await doing.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  const [line, halt] = [(await page.locator(".nd-activity").boundingBox())!, (await button(page, "応答を止める").boundingBox())!];
  expect(line.x + line.width).toBeLessThanOrEqual(halt.x + 0.5);
  expect(Math.abs(line.y - halt.y)).toBeLessThanOrEqual(1);
  expect(await page.locator(".nd-activity").evaluate((el) => [...el.querySelectorAll("span")].every((part) => part.getBoundingClientRect().right <= el.getBoundingClientRect().right + 0.5))).toBe(true);
});

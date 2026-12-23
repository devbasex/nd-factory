import AxeBuilder from "@axe-core/playwright";
import { inputMark } from "@nd-factory/contracts/hook-notice";
import { type NoticedSecret, secretsNoticeText } from "@nd-factory/contracts/secrets-notice";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 動いているセッションへシークレットを渡した知らせが、発言でなく 1 行で出て、押すと名前を見られること（#2032）。PC とスマートフォンの幅で確かめる

const secret = (name: string, again = false): NoticedSecret => ({ name, kind: "env", description: "見本の用途", again });
const FIRST = secretsNoticeText([secret("ACME_TOKEN"), secret("ACME_PROD")], []);
const AGAIN = secretsNoticeText([secret("ACME_TOKEN", true)], []);
const NO_CLI = secretsNoticeText([secret("ACME_TOKEN", true)], ["aws"]);

// 会話ログに載った知らせ（待つ hook が渡した形）
const noticeLine = (text: string, n: number): string => {
  const content = `<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "x": ${inputMark(null, "secrets_given")}\n${text}\n</system-reminder>`;
  return JSON.stringify({ type: "user", uuid: `n-${n}`, timestamp: `2026-01-02T00:00:0${n}.000Z`, origin: { kind: "task-notification" }, message: { role: "user", content } });
};
const flow = (page: Page) => page.locator("main .nd-chat-flow").first();
const notices = (page: Page) => flow(page).locator('.nd-unit[data-kind="secrets_notice"]');

async function open(page: Page, lines: readonly string[], inputs: readonly unknown[] = []): Promise<LocalWorld> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld();
  world.replies["local_inputs.list"] = listOf(inputs);
  pushLines(world, [humanLine(1), ...lines]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 1");
  return world;
}

test("渡した知らせは 1 行にたたみ、押すと名前を出す。渡し直した知らせは出さず、入れられなかった CLI は見える", async ({ page }) => {
  await open(page, [noticeLine(FIRST, 1), noticeLine(AGAIN, 2), noticeLine(NO_CLI, 3)]);
  await expect(notices(page)).toHaveCount(2);
  await expect(flow(page).locator('.nd-unit[data-kind="human"]')).toHaveCount(1);
  await expect(flow(page)).not.toContainText(/このセッションにシークレットが追加されました|ACME_/);
  const first = notices(page).first();
  // 押せる要素の最小の高さまで。2 行に折り返すと超える
  expect((await first.boundingBox())!.height).toBeLessThanOrEqual(48);
  await expect(notices(page).last()).toContainText("aws をインストールできませんでした");

  await first.getByRole("button", { name: "シークレットを受け取りました" }).click();
  await expect(first.getByRole("listitem")).toHaveText(["ACME_TOKEN", "ACME_PROD"]);
  const { violations } = await new AxeBuilder({ page }).include('main .nd-unit[data-kind="secrets_notice"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => v.id)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

test("会話ログに載る前の知らせも 1 行で出し、入力欄の取り下げの対象にしない", async ({ page }) => {
  const input = (n: number, text: string, state = "pending") => ({ input_id: `inp_01935b4e-7c2a-7d10-8f3e-00000000e30${n}`, question_id: null, answers: [text], origin: "secrets_given", state, created_at: new Date().toISOString() });
  const world = await open(page, [], [input(1, FIRST), input(2, AGAIN)]);
  await expect(notices(page)).toHaveCount(1);
  await expect(notices(page)).toHaveText(/シークレットを受け取りました/);
  await expect(flow(page).locator('[data-part="sent-state"]')).toHaveCount(0);
  await expect(page.locator(".nd-composer").getByRole("button", { name: "取り下げ" })).toHaveCount(0);
  // AI に渡せなかった知らせは、人にできることが無いので出さない。入れられなかった CLI は残す（#2043）
  world.replies["local_inputs.list"] = listOf([input(1, FIRST, "failed"), input(2, NO_CLI, "failed")]);
  await expect(notices(page)).toContainText("aws をインストールできませんでした");
  await expect(notices(page)).toHaveCount(1);
  await expect(notices(page)).not.toContainText("シークレットを受け取りました");
  await expect(page.locator("main")).not.toContainText("送れませんでした");
  await expect(page.locator(".nd-composer")).not.toContainText("このセッションにシークレットが追加されました");
});

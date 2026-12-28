import { expect, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
import { newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";

// R17 のページに XSS の見本（作り物の文）を、人の発言と応答の文として流しても、要素にも属性にもならないこと。
// 外へのリンクは確認のダイアログを通ってから新しいタブで開くこと（#399 の設計書のテスト設計。単体の描き方は local-render.test.tsx）

const PAYLOADS = [
  "<script>window.__xss = 1</script>",
  "<img src=x onerror=\"window.__xss = 2\">",
  "<svg onload=\"window.__xss = 3\"></svg>",
  "[押す](javascript:window.__xss=4)",
  "[押す](data:text/html,<script>window.__xss=5</script>)",
  '<a href="javascript:window.__xss=6">危ない</a>',
  '<iframe src="https://example.com"></iframe>',
];
const OUTER = "https://example.com/outer";

const humanLine = (text: string): string =>
  JSON.stringify({ type: "user", uuid: "u-x", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: text } });
const assistantLine = (text: string): string =>
  JSON.stringify({ type: "assistant", uuid: "a-x", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-x", role: "assistant", model: "example-model", content: [{ type: "text", text }] } });

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("XSS の見本が要素にも属性にもならず、外へのリンクは確認を通ってから開く", async ({ page, context }) => {
  const world = newWorld();
  pushLines(world, [humanLine(PAYLOADS.join("\n\n")), assistantLine([...PAYLOADS, `[外のサイト](${OUTER})`].join("\n\n"))]);
  await serveLocal(page, world);
  const dialogs: string[] = [];
  page.on("dialog", (d) => {
    dialogs.push(d.message());
    void d.dismiss();
  });
  await signIn(page, urlOf());
  const flow = page.locator("main .nd-chat-flow").first();
  await expect(flow).toContainText("外のサイト");

  // 文として出ている
  await expect(flow).toContainText("<script>window.__xss = 1</script>");
  // 描いた DOM に、スクリプトを動かせる要素・on の属性・危ない行き先が無い。
  // 自前の役のアイコンの svg だけは除く。本文の外の、まとまりの頭の行にある 1 つに限り、本文の中の svg は同じ形でも見つける
  await expect(flow.locator("svg")).toHaveCount(1);
  const bad = await flow.evaluate((root) => {
    const found: string[] = [];
    for (const el of root.querySelectorAll("script, iframe, svg, img, object, embed, style")) {
      if (!el.matches("li > article > .nd-speaker > .nd-role-icon > svg")) found.push(`element:${el.tagName}`);
    }
    for (const el of root.querySelectorAll("*")) {
      for (const name of el.getAttributeNames()) {
        if (name.toLowerCase().startsWith("on")) found.push(`${el.tagName}:${name}`);
        const value = (el.getAttribute(name) ?? "").replaceAll(/\s/g, "").toLowerCase();
        if ((name === "href" || name === "src") && (value.startsWith("javascript:") || value.startsWith("data:"))) found.push(`${el.tagName}:${name}`);
      }
    }
    return found;
  });
  expect(bad).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
  expect(dialogs).toEqual([]);

  // 外へのリンクは、押しただけでは開かず、確認に行き先の全体が出る。「開く」で新しいタブが開く
  const pagesBefore = context.pages().length;
  await flow.getByRole("button", { name: "外のサイト" }).or(flow.getByRole("link", { name: "外のサイト" })).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(OUTER);
  expect(context.pages().length).toBe(pagesBefore);
  const opened = context.waitForEvent("page");
  await dialog.getByRole("button", { name: "開く" }).click();
  await opened;
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

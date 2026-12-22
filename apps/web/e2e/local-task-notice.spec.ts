import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 裏の作業の行（<task-notification> の行）が、人の発言でなく 1 行で出て、幅と明暗で崩れないこと（#768）

const IDS = "<task-id>b0001</task-id>\n<tool-use-id>toolu_0001</tool-use-id>\n<output-file>/tmp/acme/b0001.output</output-file>";
const LONG = "見本の長い名前の作業を流して、終わるまで待つ ".repeat(8);
const REPORT = `## 見本の報告\n\n| 項目 | 結果 |\n| --- | --- |\n| 見本 | 成功 |\n\n\`\`\`\n${"long-output-".repeat(30)}\n\`\`\``;
const NOTICES = [
  `${IDS}\n<status>completed</status>\n<summary>Background command "${LONG}\n2 行目" completed (exit code 0)</summary>`,
  `${IDS}\n<status>failed</status>\n<summary>Background command "acme test" failed with exit code 1</summary>`,
  `${IDS}\n<status>killed</status>\n<summary>Background command "acme wait" was stopped</summary>\n<note>見本の注記</note>`,
  `<task-id>b0001</task-id>\n<summary>Monitor event: "acme watch"</summary>\n<event>3 件目が終わった</event>`,
  `${IDS}\n<status>completed</status>\n<summary>Agent "${LONG}" finished</summary>\n<note>見本の注記</note>\n<result>${REPORT}</result>\n<usage><tool_uses>19</tool_uses></usage>`,
];

const noticeLine = (body: string, n: number): string =>
  JSON.stringify({
    type: "user",
    uuid: `n-${n}`,
    timestamp: "2026-01-02T00:00:01.000Z",
    origin: { kind: "task-notification" },
    message: { role: "user", content: `<task-notification>\n${body}\n</task-notification>` },
  });

test("裏の作業の行は 1 行で出て、報告は押すと開く。明暗で崩れない", async ({ page }, testInfo) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld();
  pushLines(world, [humanLine(1), ...NOTICES.map(noticeLine)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  const flow = page.locator("main .nd-chat-flow").first();
  const notices = flow.locator('.nd-unit[data-kind="task_notice"]');
  await expect(notices).toHaveCount(NOTICES.length);
  await expect(flow.locator('.nd-unit[data-kind="human"]')).toHaveCount(1);
  await expect(flow).not.toContainText(/task-|toolu_|b0001|見本の注記|tool_uses/);
  for (const [i, mark] of ["✓", "✕", "■", "○", "✓"].entries()) {
    await expect(notices.nth(i)).toContainText(mark);
    // 押せる要素の最小の高さまで。2 行に折り返すと超える
    expect((await notices.nth(i).boundingBox())!.height, `${i} 件目の高さ`).toBeLessThanOrEqual(48);
  }

  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await flow.screenshot({ path: testInfo.outputPath(`closed-${colorScheme}.png`) });
  }
  await notices.last().getByRole("button", { name: "バックグラウンドの作業が終わりました" }).click();
  await expect(notices.last().getByRole("heading", { name: "見本の報告" })).toBeVisible();
  // 開いた中身の末尾が下の入力欄に重ならないよう、末尾へ送ってから測る。離れている間だけ浮く「最新の発言へ」も消える
  await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, (document.querySelector(".nd-panels .nd-body") ?? document.documentElement).scrollHeight));
  await expect(page.getByRole("button", { name: "最新の発言へ" })).toHaveCount(0);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).include('main .nd-unit[data-kind="task_notice"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), colorScheme).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), colorScheme).toBe(true);
    await flow.screenshot({ path: testInfo.outputPath(`open-${colorScheme}.png`) });
  }
  expect(await smallTargets(page)).toEqual([]);
});

test("左の一覧の行の説明は、知らせでなく最後の人の発言になる", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "desktop", "左の一覧を出したままにするのは広い幅だけ");
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const world = newWorld();
  pushLines(world, [humanLine(1), ...NOTICES.map(noticeLine)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  // 説明は、会話を開いたときに端末へ置いた写しから作る。一覧は写しを 1 度だけ読むので、開き直す
  await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 1");
  await expect.poll(() => snapshotKinds(page)).toContain("local-messages");
  await page.reload();
  await expect(page.locator("[data-local-session] .nd-session-last")).toHaveText(/^発言 1/);
  await page.screenshot({ path: testInfo.outputPath("list.png") });
});

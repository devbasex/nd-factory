import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 中継（ndf relay）が会話を切り替えても、1 本の会話の続きとして見える（#811）

const READ = { timeout: 15_000 };
const HANDOVER = "見本: ここまでの引継ぎ";
const flow = (page: Page) => page.locator("main .nd-chat-flow");
const row = (page: Page) => page.locator("[data-local-session]");
const divider = (page: Page) => flow(page).locator('[data-kind="relay_switch"]');

const handover = (n: number): string => humanLine(n).replace(`発言 ${n}`, HANDOVER);
const reply = (id: string, text: string): string =>
  JSON.stringify({ type: "assistant", uuid: id, timestamp: "2026-01-02T01:00:01.000Z", message: { id: `m-${id}`, role: "assistant", model: "example-model", content: [{ type: "text", text }] } });

/** 中継の切り替え。前の会話は終わり、新しい ID の会話が引継ぎの文から始まる */
function switchOver(world: LocalWorld, from: string, to: string, hour: number, lines: readonly string[]): void {
  const chunks = newWorld();
  pushLines(chunks, lines, `${String(hour).repeat(16)}-0`);
  world.chunksOf[to] = chunks.chunks;
  const at = `2026-01-02T0${hour}:00:00.000Z`;
  const ended = { state: { kind: "ended", at } };
  world.session = { ...world.session, ...(world.session?.["session_id"] === from ? ended : {}) };
  world.others = [...world.others.map((other) => (other["session_id"] === from ? { ...other, ...ended } : other)), sessionRow({ session_id: to, continues: from, started_at: at, last_chunk_at: at, title: null })];
}

async function open(page: Page, world: LocalWorld, url = urlOf()): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, url);
}

const started = (): LocalWorld => {
  const world = newWorld({ session: sessionRow({ title: "請求の直し" }) });
  pushLines(world, [humanLine(1), humanLine(2)]);
  return world;
};

test("開いたまま切り替わると、操作なしで区切りの 1 行と続きが出て、URL と名前は変わらず、一覧は 1 行のまま", async ({ page }) => {
  const world = started();
  await open(page, world);
  await expect(flow(page)).toContainText("発言 2");

  switchOver(world, "organizer-1", "next-1", 1, [handover(11), reply("a-1", "続きの応答")]);
  await expect(flow(page)).toContainText("続きの応答", READ);
  await expect(flow(page)).toContainText("発言 1");
  await expect(divider(page)).toHaveCount(1);
  await expect(divider(page)).toContainText("文脈を整理して続けています");
  await expect(page).toHaveURL(new RegExp(`${urlOf()}$`));
  await expect(page.locator("main h1", { hasText: "請求の直し" })).toBeVisible();
  // 今の会話へ送れる（終わったことにしない）
  await expect(page.locator(".nd-composer-box textarea")).toBeEnabled();

  // 引継ぎの文は、開くと読める
  await expect(divider(page).getByText(HANDOVER)).toBeHidden();
  await divider(page).getByText("引継ぎの内容").click();
  await expect(divider(page).getByText(HANDOVER)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include("main .nd-chat-flow").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);

  // 狭い幅では、一覧は別の画面になる
  if (page.viewportSize()!.width < 640) await page.getByRole("link", { name: "セッションの一覧" }).click();
  else await expect(page.locator(".nd-session[aria-current=page]")).toHaveCount(1);
  await expect(row(page)).toHaveCount(1);
  await expect(row(page)).toContainText("請求の直し");
});

test("前の ID の URL でも、切り替わった後の ID の URL でも、続けて切り替わった同じ会話が先頭まで開く", async ({ page }) => {
  const world = started();
  switchOver(world, "organizer-1", "next-1", 1, [handover(11), reply("a-1", "1 回目の続き")]);
  switchOver(world, "next-1", "next-2", 2, [handover(21), reply("a-2", "2 回目の続き")]);
  switchOver(world, "next-2", "next-3", 3, [handover(31), reply("a-3", "3 回目の続き")]);
  await open(page, world);
  for (const id of ["organizer-1", "next-3"]) {
    if (id !== "organizer-1") await page.goto(urlOf().replace("organizer-1", id));
    await expect(flow(page)).toContainText("3 回目の続き", READ);
    const older = page.getByRole("button", { name: "以前のメッセージを読み込む" });
    // 上の端へ送ると古い分を読む。読み終えるまで繰り返す
    await expect(async () => {
      if (await older.isVisible()) await older.click();
      await expect(flow(page)).toContainText("発言 1", { timeout: 500 });
    }).toPass(READ);
    await expect(divider(page)).toHaveCount(3);
    const text = (await flow(page).textContent())!;
    const order = ["発言 1", "1 回目の続き", "2 回目の続き", "3 回目の続き"].map((part) => text.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  }
});

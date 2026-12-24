import AxeBuilder from "@axe-core/playwright";
import { RELAY_PROMPT_MARK } from "@nd-factory/contracts/relay-prompt";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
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
  world.others = [...world.others.map((other) => (other["session_id"] === from ? { ...other, ...ended } : other)), sessionRow({ session_id: to, name: world.session?.["name"], continues: from, started_at: at, last_chunk_at: at })];
}

/** フロントから始めたセッションのコンテナ */
const container = (session_id: string, state: "running" | "stopped") => ({
  ...{ machine_id: newWorld().machine["machine_id"], session_id, state, project_id: "prj_01935b4e-7c2a-7d10-8f3e-000000000a01", repository: "acme/web", branch: null, name: null },
  ...{ short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, step: null, problem: null, unsaved: null },
  ...{ created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z" },
});

async function open(page: Page, world: LocalWorld, url = urlOf()): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, url);
}

const started = (): LocalWorld => {
  const world = newWorld({ session: sessionRow({ name: "請求の直し" }) });
  pushLines(world, [humanLine(1), humanLine(2)]);
  return world;
};

test("同じ会話へ中継が送った指示は 1 行に畳み、利用者が送った同じ文は吹き出しで出す（#911）", async ({ page }, testInfo) => {
  const world = started();
  const mark = JSON.stringify({ type: "attachment", uuid: "mark-1", attachment: { type: "hook_success", hookEvent: "SessionStart", stdout: `${RELAY_PROMPT_MARK}\n` } });
  pushLines(world, [mark, handover(3), reply("a-1", "引継ぎを書いた"), handover(4)]);
  await open(page, world);
  const relayed = flow(page).locator('[data-kind="relay_prompt"]');
  await expect(relayed).toHaveCount(1);
  await expect(flow(page).locator('[data-kind="human"]', { hasText: HANDOVER })).toHaveCount(1);
  await expect(relayed.getByText(HANDOVER)).toBeHidden();
  // 押せる要素の最小の高さまで。2 行に折り返すと超える
  expect((await relayed.boundingBox())!.height).toBeLessThanOrEqual(48);
  await flow(page).screenshot({ path: testInfo.outputPath("relay-prompt.png") });
  await relayed.getByRole("button", { name: "NDF が自動で指示を送りました" }).click();
  await expect(relayed.getByText(HANDOVER)).toBeVisible();
});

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

  // 狭い幅では、一覧は別のページになる
  if (page.viewportSize()!.width < 640) await page.locator('[data-nav="list"]').click();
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
    // 上の端へ送ると、押さなくても古い分を読み足す。前の会話まで読み終えるまで送り直す
    await expect(async () => {
      await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, 0));
      await expect(flow(page)).toContainText("発言 1", { timeout: 500 });
    }).toPass(READ);
    await expect(divider(page)).toHaveCount(3);
    const text = (await flow(page).textContent())!;
    const order = ["発言 1", "1 回目の続き", "2 回目の続き", "3 回目の続き"].map((part) => text.indexOf(part));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  }
});

test("前の会話へ巻き戻って起動し直されると、開いたままでも、どの ID の URL でも、今動いている会話が出る（#1901）", async ({ page }) => {
  const world = started();
  switchOver(world, "organizer-1", "next-1", 1, [handover(11), reply("a-1", "巻き戻る前の応答")]);
  await open(page, world);
  await expect(flow(page)).toContainText("巻き戻る前の応答", READ);

  // 同じ ID のまま --resume で起動し直され、続きを書く
  const at = "2026-01-02T03:00:00.000Z";
  world.session = { ...world.session, started_at: at, last_chunk_at: at, state: { kind: "working", at } };
  world.others = world.others.map((other) => ({ ...other, state: { kind: "ended", at } }));
  pushLines(world, [reply("a-2", "巻き戻った後の応答")]);
  await expect(flow(page)).toContainText("巻き戻った後の応答", READ);
  await expect(page).toHaveURL(new RegExp(`${urlOf()}$`));

  await page.goto(urlOf().replace("organizer-1", "next-1"));
  await expect(flow(page)).toContainText("巻き戻った後の応答", READ);
  await expect(page.locator(".nd-composer-box textarea")).toBeEnabled();
});

test("止まっているセッションでも、つながりの途中の会話の URL から、最後に動いていた会話が出る（#1901）", async ({ page }) => {
  const world = started();
  switchOver(world, "organizer-1", "next-1", 1, [handover(11), reply("a-1", "1 回目の続き")]);
  switchOver(world, "next-1", "next-2", 2, [handover(21), reply("a-2", "2 回目の続き")]);
  // 最初の会話へ巻き戻って続きを書いた後、置き場ごと止まった
  const at = "2026-01-02T03:00:00.000Z";
  const stopped = { place_state: "stopped", state: { kind: "ended", at } };
  world.session = { ...world.session, ...stopped, started_at: at, last_chunk_at: at };
  world.others = world.others.map((other) => ({ ...other, ...stopped }));
  // 最新のページから読まないと届かない数にする
  pushLines(world, Array.from({ length: 1200 }, (_, n) => reply(`b-${n}`, `巻き戻った後の応答 ${n}`)));
  // 止まった置き場の会話の最初の読み出しは、会話を出した後に失敗する
  let failed = 0;
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await page.route("**/v1/local_sessions/list", async (route) => {
    if (failed > 0 || !(route.request().postData() ?? "").includes('"ended"')) return route.fallback();
    failed += 1;
    await expect(flow(page)).toContainText("1 回目の続き", READ);
    return route.fulfill({ status: 503, headers: { "access-control-allow-origin": "*" }, json: {} });
  });
  await signIn(page, urlOf().replace("organizer-1", "next-1"));
  await expect(flow(page)).toContainText("巻き戻った後の応答 1199", READ);
  expect(failed).toBe(1);
  expect(world.calls.filter((c) => c.name === "local_messages.list" && c.item["session_id"] === "organizer-1" && c.item["direction"] === "older")).not.toEqual([]);
});

test("つながりの分からない会話を開くと、停止中や再開と出さず、同じセッションで動いている会話へ移れる（#885）", async ({ page }) => {
  const SES = "ses_01935b4e-7c2a-7d10-8f3e-000000000c01";
  const world = started();
  switchOver(world, "organizer-1", "next-1", 1, [handover(11), reply("a-1", "動いている会話の応答")]);
  world.session = { ...world.session, container_id: SES };
  world.others = world.others.map((other) => ({ ...other, container_id: SES, continues: null }));
  const input = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-000000000001", question_id: null, answers: ["待っている文"], state: "pending", created_at: new Date().toISOString() };
  world.replies["local_inputs.list"] = listOf([input]);
  world.replies["session_containers.list"] = listOf([container(SES, "running")]);
  await open(page, world, urlOf().replace("dev-0", SES));

  const main = page.locator("main");
  const composer = main.locator(".nd-composer");
  const link = composer.getByRole("link", { name: "動いている会話を開く" });
  await expect(link).toBeVisible(READ);
  await expect(composer).toContainText("待っている文");
  await expect(main.locator(".nd-local-head .nd-badge").first()).toContainText("会話は終了");
  await expect(composer).not.toContainText("停止中");
  await expect(composer).not.toContainText("再開");
  await expect(main.getByRole("button", { name: "再開" })).toHaveCount(0);

  await link.click();
  await expect(page).toHaveURL(/\/sessions\/next-1$/);
  await expect(flow(page)).toContainText("動いている会話の応答", READ);
  await expect(composer.locator("textarea")).toBeEnabled();

  // セッションごと止まっていれば、今までどおり再開を案内する
  world.replies["session_containers.list"] = listOf([container(SES, "stopped")]);
  await page.goto(urlOf().replace("dev-0", SES));
  await expect(composer).toContainText("停止中のセッションです", READ);
  await expect(link).toHaveCount(0);
});

test.describe("切り替わった会話のタブ（#1962）", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "会話のタブを並べられる幅だけで見る");

  const chatTabs = (page: Page) => page.locator('.nd-panels [data-layout-tab="chat"]');
  const listed = (page: Page, id: string) => page.locator(`.nd-sessions [data-local-session="${id}"]`).getByRole("link");
  const composer = (page: Page) => page.locator("main .nd-composer-box textarea");

  test("前に開いたタブがあれば、一覧でも、前と今のどちらの会話の URL でも、そのタブへ移るだけで、固定・位置・書きかけが残る。進捗のパネルも同じ会話を出す", async ({ page }) => {
    const world = started();
    world.others = [sessionRow({ session_id: "other-1", name: "別の仕事" })];
    await open(page, world);
    await composer(page).fill("書きかけの指示");
    await listed(page, "other-1").click();
    await expect(chatTabs(page)).toHaveText(["請求の直し", "別の仕事"]);

    switchOver(world, "organizer-1", "next-1", 1, [handover(11), reply("a-1", "続きの応答")]);
    await expect(listed(page, "next-1")).toBeVisible(READ);
    await listed(page, "next-1").click();
    await expect(page).toHaveURL(/\/sessions\/next-1$/);
    await expect(flow(page)).toContainText("続きの応答", READ);
    await expect(composer(page)).toHaveValue("書きかけの指示");
    await expect(chatTabs(page)).toHaveText(["請求の直し", "別の仕事"]);
    await expect(chatTabs(page).first()).not.toHaveAttribute("data-preview");

    // 開き直しても、どちらの会話の URL でも、覚えた配置の同じタブに出る
    for (const id of ["next-1", "organizer-1"]) {
      await page.goto(urlOf().replace("organizer-1", id));
      await expect(flow(page)).toContainText("続きの応答", READ);
      await expect(chatTabs(page)).toHaveText(["請求の直し", "別の仕事"], READ);
      await expect(composer(page)).toHaveValue("書きかけの指示");
    }
    // 今の会話の URL で開いた進捗も、同じタブの会話が描く
    await page.goto(`${urlOf().replace("organizer-1", "next-1")}?panel=queue`);
    await expect(page.locator('[data-part="progress-of"]')).toContainText("請求の直し", READ);
    await expect(chatTabs(page)).toHaveText(["請求の直し", "別の仕事"]);
  });
});

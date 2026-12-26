import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, receive, serveLocal, sessionRow } from "./support/local-server.ts";
import { menuOutside } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 進捗のパネルの「自分のIssue / Ticket」のカードから、計画に入れる（#2616）。作り物のサーバーが、受けた頼みをコンテナの行とキューに返す。
// 読めない理由・件数・Redmine のチケット・計画から外したリポジトリは単体テスト（test/own-issues.test.tsx）が確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const ADD = "01935b4e-7c2a-7d10-8f3e-000000000d02";
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const TITLES: Record<string, string> = { "#11": "一覧を直す", "#12": "手順を足す", "#13": "検索を速くする", "#21": "通知を直す", "#22": "色を直す" };

type Add = { number: number; how: { kind: string; before?: string | null }; state: string; problem: string | null; [key: string]: unknown };
/** 作り物のサーバーの様子。order は NDF の計画の順番待ちの並び、adds はコンテナの行に並ぶ頼み */
type Fake = { order: string[]; adds: Add[] };

const queued = (name: string, position: number) => ({ kind: "issue", repo: "web", github: "acme/web", name, result: "queued", reason: null, title: TITLES[name] ?? null, position, waits: [{ kind: "slot", issues: [] }] });
const queueOf = (fake: Fake) => ({ command: "supervisor", status_version: "1", state: "running", concurrency: 1, running: 0, order: true, items: fake.order.map((name, i) => queued(name, i + 1)), runs: [] });
const containerOf = (fake: Fake) => ({
  machine_id: MACHINE,
  session_id: SES,
  project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001",
  repository: "acme/web",
  branch: "main",
  name: null,
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  short_id: null,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: null,
  queue_adds: fake.adds,
  created_at: ago(9000),
  updated_at: ago(9000),
});
const issueOf = (number: number) => ({ github: "acme/web", number, title: TITLES[`#${number}`], url: `https://github.com/acme/web/issues/${number}`, updated_at: ago(number), reason: "out_of_scope" });

async function open(page: Page): Promise<{ world: LocalWorld; fake: Fake }> {
  const fake: Fake = { order: ["#11", "#12", "#13"], adds: [] };
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", state: { kind: "waiting", at: ago(0) } }) });
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([containerOf(fake)]) });
  Object.defineProperty(world.replies, "session_queues.list", { enumerable: true, get: () => listOf([{ machine_id: MACHINE, session_id: SES, received_at: ago(1), queue: queueOf(fake) }]) });
  world.replies["session_own_issues.get"] = { ok: true, item: { machine_id: MACHINE, session_id: SES, reading: false, read_at: ago(1), problem: null, repositories: [{ github: "acme/web" }], issues: [issueOf(21), issueOf(22)] } };
  world.replies["session_queue_issues.add"] = ({ github, tracker, number, how }: Record<string, unknown>) => {
    fake.adds.push({ add_id: ADD, github, tracker, number: number as number, how: how as Add["how"], state: "pending", problem: null, at: ago(0) });
    return { ok: true, item: { session_id: SES, add_id: ADD } };
  };
  pushLines(world, Array.from({ length: 5 }, (_, i) => humanLine(i)));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 4");
  await expect(page.locator(".nd-queue-band")).toContainText("順番待ち");
  if (!isWide(page) || !(await panel(page).isVisible())) await page.locator(".nd-queue-open").click();
  await expect(panel(page).locator('[data-part="queue"]')).toBeVisible();
  return { world, fake };
}

const isWide = (page: Page) => page.viewportSize()!.width >= 1024;
const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });
const beforeCard = (page: Page) => panel(page).locator('section[data-card="before"]');
const ownCard = (page: Page) => panel(page).getByRole("region", { name: "自分のIssue / Ticket" });
const ownRow = (page: Page, number: number) => ownCard(page).locator(`[data-own="acme/web#${number}"]`);
const placing = (page: Page) => beforeCard(page).locator("[data-placing]");
const rowOf = (page: Page, name: string) => beforeCard(page).locator(`li[data-entry="web/${name}"]`);
const shown = (page: Page) => beforeCard(page).locator("li[data-entry], li[data-placing]").evaluateAll((all) => all.map((li) => (li.getAttribute("data-entry") ?? li.getAttribute("data-placing"))?.replace(/^.*(?=#)/, "")));
const callsOf = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name);

/** NDF が頼みに答えた後の様子にする。受けたら、頼んだ位置で計画に入る */
async function answer(page: Page, fake: Fake, problem: string | null): Promise<void> {
  await expect.poll(() => fake.adds.at(-1)?.state).toBe("pending");
  const add = fake.adds.at(-1)!;
  Object.assign(add, { state: problem === null ? "applied" : "failed", problem, at: ago(0) });
  if (problem === null) fake.order.splice(add.how.before == null ? fake.order.length : fake.order.indexOf(add.how.before), 0, `#${add.number}`);
  await receive(page);
}

async function drag(page: Page, from: Locator, to: Locator): Promise<void> {
  await from.scrollIntoViewIfNeeded();
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  const [x, y] = [a.x + a.width / 2, a.y + a.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i += 1) await page.mouse.move(x + ((b.x + b.width / 2 - x) * i) / 12, y + ((b.y + b.height / 2 - y) * i) / 12);
}

test("カードは閉じて始まり、開くまで読まない。着手前へドラッグすると落とした位置に入り、断られると元へ戻って理由が出る", async ({ page }) => {
  test.skip(!isWide(page), "ドラッグは PC の幅で確かめる");
  const { world, fake } = await open(page);
  await expect(ownCard(page)).toBeVisible();
  // 進捗の読み直しが 1 回済んでも、自分の Issue は読まない
  const before = callsOf(world, "session_queues.list").length;
  await receive(page);
  await expect.poll(() => callsOf(world, "session_queues.list").length).toBeGreaterThan(before);
  expect(callsOf(world, "session_own_issues.get")).toEqual([]);
  await ownCard(page).locator("summary").click();
  await expect(ownRow(page, 21)).toContainText("通知を直す");
  expect(callsOf(world, "session_own_issues.get")).toHaveLength(1);
  expect((await new AxeBuilder({ page }).include('section[data-card="own"]').analyze()).violations).toEqual([]);

  await drag(page, ownRow(page, 21).locator('[data-part="own-grip"]'), rowOf(page, "#12"));
  await expect(rowOf(page, "#12")).toHaveAttribute("data-dropping", "true");
  await page.mouse.up();
  await expect(placing(page)).toContainText("計画に入れています");
  await expect.poll(() => shown(page)).toEqual(["#11", "#21", "#12", "#13"]);
  await expect(ownRow(page, 21)).toHaveCount(0);
  expect(callsOf(world, "session_queue_issues.add").map(({ item }) => item)).toEqual([expect.objectContaining({ github: "acme/web", tracker: "github", number: 21, how: { kind: "plan", before: "#12" } })]);
  await answer(page, fake, null);
  await expect(rowOf(page, "#21")).toBeVisible();
  await expect(placing(page)).toHaveCount(0);
  expect(await shown(page)).toEqual(["#11", "#21", "#12", "#13"]);

  // 順番待ちの行でない所（カードの見出し）に落とすと、末尾に入る
  await drag(page, ownRow(page, 22).locator('[data-part="own-grip"]'), beforeCard(page).locator("summary").first());
  await page.mouse.up();
  await expect.poll(() => shown(page)).toEqual(["#11", "#21", "#12", "#13", "#22"]);
  await answer(page, fake, "計画が中断しています");
  await expect(ownRow(page, 22)).toContainText("計画に入れられませんでした。理由: 計画が中断しています");
  await expect(placing(page)).toHaveCount(0);
  // 入れた後も、順番待ちの行はドラッグで並べ替えられる
  await expect(rowOf(page, "#21").locator('[data-part="order-handle"]')).toBeVisible();
});

test("キーボードだけで「計画に入れる」を選んで、計画に入れられる", async ({ page }) => {
  test.skip(!isWide(page), "キーボードは PC の幅で確かめる");
  const { fake } = await open(page);
  await ownCard(page).locator("summary").focus();
  await page.keyboard.press("Enter");
  await ownRow(page, 21).locator(".nd-menu-button").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await expect(ownRow(page, 21).getByRole("button", { name: "計画に入れる" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(placing(page)).toContainText("計画に入れています");
  // 押した行は着手前へ移るので、フォーカスはカードの見出しに残る
  await expect(ownCard(page).locator("summary")).toBeFocused();
  await answer(page, fake, null);
  await expect.poll(() => shown(page)).toEqual(["#11", "#12", "#13", "#21"]);
  await expect(placing(page)).toHaveCount(0);
});

test.describe("タッチの端末", () => {
  test.use({ hasTouch: true });

  test("390 px の幅で、「⋯」の「計画に入れる」で計画に入れられ、断られると元へ戻る", async ({ page }) => {
    test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅で確かめる");
    await page.setViewportSize({ width: 390, height: 780 });
    const { fake } = await open(page);
    await ownCard(page).locator("summary").tap();
    await expect(ownRow(page, 21).locator('[data-part="own-grip"]')).toHaveCount(0);
    await ownRow(page, 21).locator(".nd-menu-button").tap();
    expect(await menuOutside(ownRow(page, 21).locator(".nd-menu-panel"))).toEqual([]);
    await ownRow(page, 21).getByRole("button", { name: "計画に入れる" }).tap();
    await expect(placing(page)).toContainText("計画に入れています");
    await answer(page, fake, null);
    await expect.poll(() => shown(page)).toEqual(["#11", "#12", "#13", "#21"]);
    await ownRow(page, 22).locator(".nd-menu-button").tap();
    await ownRow(page, 22).getByRole("button", { name: "計画に入れる" }).tap();
    await expect(placing(page)).toContainText("#22");
    await answer(page, fake, "計画が中断しています");
    await expect(ownRow(page, 22)).toContainText("計画が中断しています");
  });
});

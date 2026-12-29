import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { menuOutside } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 進捗のパネルの順番待ちの並び順を、ドラッグで入れ替える動きと、持ち手のメニューの位置（#1580・#2274）。作り物のサーバーが、受けた並び順をキューと
// コンテナの行に返す。メニューから動かす操作・渡せなかったとき・動かせないとき・確認の Issue の扱いは単体テスト（test/queue-order.test.ts・test/queue-order-result.test.tsx・test/queue-panel.test.tsx）が確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const ORDER = "01935b4e-7c2a-7d10-8f3e-000000000d01";
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const TITLES: Record<string, string> = { "#11": "一覧を直す", "#12": "手順を足す", "#13": "検索を速くする", "#14": "ログインを直す" };

const queued = (name: string, position: number) => ({
  kind: "issue",
  repo: "web",
  github: "acme/web",
  name,
  result: "queued",
  reason: null,
  title: TITLES[name] ?? null,
  position,
  waits: [{ kind: "slot", issues: [] }],
});

/** 作り物のサーバーの様子。order は NDF の計画の順番待ちの並び、last は最後に受けた並び順の指示の結果 */
type Fake = { order: string[]; last: Record<string, unknown> | null; receivedAt: string };

const queueOf = (fake: Fake) => ({
  command: "supervisor",
  status_version: "1",
  state: "running",
  concurrency: 1,
  running: 1,
  order: true,
  items: [
    { kind: "issue", repo: "web", github: "acme/web", name: "#10", result: "running", reason: null, title: "CSV で書き出す", position: null, waits: null },
    ...fake.order.map((name, i) => queued(name, i + 1)),
  ],
  runs: [],
});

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
  ...(fake.last === null ? {} : { queue_order: fake.last }),
  created_at: ago(9000),
  updated_at: ago(9000),
});

async function open(page: Page): Promise<{ world: LocalWorld }> {
  const fake: Fake = { order: ["#11", "#12", "#13", "#14"], last: null, receivedAt: ago(5) };
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", state: { kind: "waiting", at: ago(0) } }) });
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([containerOf(fake)]) });
  Object.defineProperty(world.replies, "session_queues.list", { enumerable: true, get: () => listOf([{ machine_id: MACHINE, session_id: SES, received_at: fake.receivedAt, queue: queueOf(fake) }]) });
  // nd ランタイムが打って NDF が答えた後の様子を、すぐに返す
  world.replies["session_queue_order.update"] = (item: Record<string, unknown>) => {
    const names = item["names"] as string[];
    const at = new Date(Date.now() - 1000).toISOString();
    fake.order = [...names];
    fake.receivedAt = new Date().toISOString();
    fake.last = { order_id: ORDER, repo: "web", github: "acme/web", names, state: "applied", problem: null, at };
    return { ok: true, item: { session_id: SES, order_id: ORDER } };
  };
  pushLines(world, Array.from({ length: 5 }, (_, i) => humanLine(i)));
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText("発言 4");
  await openPanel(page);
  return { world };
}

const panel = (page: Page) => page.getByRole("complementary", { name: "進捗" });
const beforeCard = (page: Page) => panel(page).locator('section[data-card="before"]');
const rows = (page: Page) => beforeCard(page).locator("li[data-entry]");
const rowOf = (page: Page, name: string) => beforeCard(page).locator(`li[data-entry^="web/${name}"]`);
const handleOf = (page: Page, name: string) => rowOf(page, name).locator('[data-part="order-handle"] .nd-menu-button');
const shownOrder = async (page: Page) => (await rows(page).evaluateAll((all) => all.map((li) => li.getAttribute("data-entry")))).map((key) => key?.replace(/^web\//, ""));
const isPhone = (page: Page) => page.viewportSize()!.width < 640;
/** 会話の横にパネルが並ぶ幅か */
const isWide = (page: Page) => page.viewportSize()!.width >= 1024;

/** 進捗のパネルを開く。広い幅では順番待ちがあれば初めから開いている */
async function openPanel(page: Page): Promise<void> {
  await expect(page.locator(".nd-queue-band")).toContainText("順番待ち");
  if (!isWide(page) || !(await panel(page).isVisible())) await page.locator(".nd-queue-open").click();
  await expect(panel(page).locator('[data-part="queue"]')).toBeVisible();
}

/** 順番待ちの先頭と末尾の行のメニューの面と項目が、窓の中に収まる（#2274） */
async function menusInside(page: Page): Promise<void> {
  for (const name of ["#11", "#14"]) {
    await handleOf(page, name).click();
    expect(await menuOutside(rowOf(page, name).locator(".nd-menu-panel")), name).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(handleOf(page, name)).toBeFocused();
  }
}

async function dragTo(page: Page, from: Locator, to: Locator): Promise<void> {
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  for (let i = 1; i <= 10; i += 1) await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2 + ((b.y - a.y) * i) / 10 - 4);
  await page.mouse.up();
}

test("PC の幅で、順番待ちの行をドラッグで動かすと順が変わる", async ({ page }) => {
  test.skip(!isWide(page), "ドラッグは PC の幅で確かめる");
  const { world } = await open(page);
  expect(await shownOrder(page)).toEqual(["#11", "#12", "#13", "#14"]);
  await menusInside(page);
  await dragTo(page, handleOf(page, "#13"), rowOf(page, "#11"));
  await expect.poll(() => shownOrder(page)).toEqual(["#13", "#11", "#12", "#14"]);
  await expect.poll(() => world.calls.filter((c) => c.name === "session_queue_order.update").map((c) => c.item)).toEqual([{ machine_id: MACHINE, session_id: SES, repo: "web", names: ["#13", "#11", "#12", "#14"] }]);
});

test.describe("タッチの端末", () => {
  test.use({ hasTouch: true });

  test("スマートフォンの幅で、持ち手は指で押せる幅を持ち、メニューが窓に収まり、行を押す操作とぶつからない", async ({ page }) => {
    test.skip(!isPhone(page), "スマートフォンの幅で確かめる");
    await page.setViewportSize({ width: 390, height: 780 });
    await open(page);
    await menusInside(page);
    expect((await handleOf(page, "#11").boundingBox())!.width).toBeGreaterThanOrEqual(44);
    // 持ち手の隣の題を押すと、メニューでなく実行の詳細が開く
    await rowOf(page, "#11").locator(".nd-run-line").tap();
    await expect(page.locator('[data-part="run-detail"]')).toContainText("一覧を直す");
  });
});

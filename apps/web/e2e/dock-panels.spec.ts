import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { layoutTab, paneled, waitingRows } from "./support/panel.ts";

// 進捗のパネルと問い合わせのパネル（docs/nd-factory/detail/panel-layout.md の「進捗と問い合わせのパネル」、#1645）。1024 px 以上で、
// 会話の資料と一覧がそれぞれのパネルで開き、進捗がフォーカスした会話に合わせ、固定すると変わらない。
// 640〜1023 px は会話と同じ組のタブになり（panel-layout.spec.ts）、640 px 未満は 1 つずつ出す。承認待ちの一覧は、640 px 以上のサイドバーにも出し（#2107）、ベルからも開く（#2169）

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
// 承認・質問・検証依頼は、フロントから始めたセッションのコンテナの中で待つ
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-000000001645";
const inSession = (row: Row): Row => (row["place"] === null ? row : { ...row, place: { ...(row["place"] as Row), container_id: CONTAINER } });
const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => inSession(sample.item));
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items.map(inSession);
const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const MERGE = DETAILS[2]!;
const { machine_id: MACHINE } = MERGE["place"] as { machine_id: string };
const PROJECT = String(MERGE["project_id"]);
const idOf = (gate: string) => String(DETAILS.find((item) => item["gate"] === gate)!["approval_id"]);
const IDS = { approval: String(MERGE["approval_id"]), question: idOf("ask"), verification: idOf("verify") } as const;
const OPEN: readonly string[] = Object.values(IDS);

const NAMES = { "organizer-1": "acme-organizer", "organizer-2": "beta-organizer" } as const;
type Id = keyof typeof NAMES;
// 承認などを待つのは 1 つ目の会話だけ
const PLACE: Record<Id, string> = { "organizer-1": CONTAINER, "organizer-2": "dev-2" };
const pathOf = (id: Id) => `/m/${MACHINE}/c/${PLACE[id]}/sessions/${id}`;
const FIRST = pathOf("organizer-1");
const SECOND = pathOf("organizer-2");
const at = "2026-01-02T00:00:00.000Z";

function twoSessions(): LocalWorld {
  const rowOf = (id: Id) => sessionRow({ container_id: PLACE[id], place: { name: "dev" }, session_id: id, name: NAMES[id] });
  const world = newWorld({ session: rowOf("organizer-1"), others: [rowOf("organizer-2")] });
  (Object.keys(NAMES) as Id[]).forEach((id, i) => {
    const lines = newWorld();
    pushLines(lines, [humanLine(i + 1)]);
    world.chunksOf[id] = lines.chunks;
  });
  const run = { repo: "-", issue: 569, title: "請求の一覧", result: "running", step: "code", reason: null, pr: null, usd: 0.4, started_at: at, updated_at: at, steps: null };
  world.replies = {
    "projects.list": listOf(PROJECTS.filter((row) => row["project_id"] === PROJECT)),
    "session_queues.list": listOf([{ machine_id: MACHINE, session_id: CONTAINER, queue: { status_version: "1", state: "running", concurrency: 1, running: 1, items: [], runs: [run] }, received_at: at }]),
    "approvals.list": listOf(ROWS.filter((row) => OPEN.includes(String(row["approval_id"])))),
    "notices.list": listOf([]),
    // 件数は、チームとセッションのコンテナも読み終えてから決まる
    "session_containers.list": listOf([]),
    "teams.list": (sampleOf("teams.list") as { normal: unknown[] }).normal[0],
  };
  Object.defineProperty(world.replies, "approvals.get", {
    enumerable: true,
    configurable: true,
    get: () => ({ ok: true, item: DETAILS.find((item) => item["approval_id"] === world.calls.findLast((c) => c.name === "approvals.get")?.item["approval_id"]) }),
  });
  return world;
}

async function open(page: Page, path: string, world = twoSessions()): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const host = (page: Page, kind: string) => page.locator(`.nd-panels [data-panel-host="${kind}"]`);
const flow = (page: Page) => page.locator("main .nd-chat-flow");
const progressOf = (page: Page) => page.locator('[data-part="progress-of"]');
const pin = (page: Page) => page.locator('[data-part="progress-pin"]');
const listed = (page: Page, id: Id) => page.locator(`.nd-sessions [data-local-session="${id}"]`).getByRole("link");
// アクティビティバーのアイコンと、サイドバー（か、動かした先のパネル）の承認待ちの一覧
const waitingIcon = (page: Page) => page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "承認待ち・問い合わせ", exact: true });
const bell = (page: Page) => page.locator('.nd-header [data-nav="waiting"]');
const groupOf = (page: Page, kind: string) => page.locator(`.dv-groupview:has([data-layout-panel^="${kind}"])`);
// その組の「⋯」の操作を選ぶ
async function choose(page: Page, kind: string, control: string): Promise<void> {
  await groupOf(page, kind).locator(".nd-layout-menu > .nd-menu-button").click();
  await groupOf(page, kind).locator(`[data-control="${control}"]`).click();
}
const MERGE_TITLE = "請求の API の本番へのマージ";
const chatTab = (page: Page, id: Id) => page.locator(`.nd-panels [data-layout-tab="chat"][data-layout-panel$="/${id}"]`);

test.describe("会話の横にパネルが並ぶ幅", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "1024 px 以上の幅だけで見る");

  for (const [search, kind, name] of [
    ["?panel=queue", "progress", "進捗"],
    ["?panel=run&repo=-&issue=569", "progress", "実行の詳細"],
    [`?panel=approval&id=${IDS.approval}`, "waiting", "承認資料"],
    [`?panel=question&id=${IDS.question}`, "waiting", "判断資料"],
    [`?panel=verification&id=${IDS.verification}`, "waiting", "検証依頼"],
  ] as const) {
    test(`会話の URL の ${search.split("&")[0]} は、${kind === "progress" ? "進捗" : "問い合わせ"}のパネルで開き、会話も見えたまま`, async ({ page }) => {
      await open(page, `${FIRST}${search}`);
      await expect(host(page, kind).getByRole("complementary", { name, exact: true })).toBeVisible();
      await expect(layoutTab(page, kind)).toHaveClass(/dv-active-tab/);
      await expect(flow(page)).toContainText("発言 1");
      expect(new URL(page.url()).search).toBe(search);
    });
  }

  test("セッションの無い承認の URL は、問い合わせのパネルで開く", async ({ page }) => {
    const world = twoSessions();
    Object.defineProperty(world.replies, "approvals.get", { enumerable: true, value: { ok: true, item: { ...MERGE, place: null } } });
    await open(page, `/p/${PROJECT}/approvals/${IDS.approval}`, world);
    await expect(host(page, "waiting").locator("[data-material]")).toContainText("請求の一覧を、月で絞り込める");
    await expect(page).toHaveURL(`/p/${PROJECT}/approvals/${IDS.approval}`);
    // 会話を開いていなければ、会話の横に置く空きを作らず、問い合わせを真ん中に出す
    await expect(page.locator('.nd-panels [data-layout-tab="page"], .nd-panels [data-layout-tab="chat"]')).toHaveCount(0);
  });

  test("一覧の URL を直に開くと、覚えた配置のままサイドバーに一覧を出し、問い合わせのパネルは開かない", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await expect(flow(page)).toContainText("発言 1");
    // 問い合わせのパネルを開いたまま、サイドバーを畳んだ配置を覚えさせる
    await bell(page).click();
    await waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link").click();
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();
    await page.keyboard.press("Control+b");
    await expect(page.locator("#side")).toHaveCount(0);

    await page.goto("/approvals");
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(waitingIcon(page)).toHaveAttribute("aria-pressed", "true");
    await expect(flow(page)).toContainText("発言 1");
    await expect(progressOf(page)).toBeVisible();
    await expect(layoutTab(page, "waiting").filter({ visible: true })).toHaveCount(0);
    await expect(page.locator('.nd-panels [data-layout-tab="page"]')).toHaveCount(0);
    await expect(page).toHaveURL("/approvals");
    // 開いた後は、ほかの中身に替えられる
    await page.locator('[data-activity-item="session"]').click();
    await expect(waitingRows(page)).toHaveCount(0);
    await expect(listed(page, "organizer-2")).toBeVisible();
  });

  test("一覧を別の組へ動かしていれば、一覧の URL を直に開くとその組のタブへ移り、サイドバーは畳んだまま", async ({ page }) => {
    await open(page, FIRST);
    await bell(page).click();
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await choose(page, "side", "detach");
    await expect(groupOf(page, "approvals").locator("[data-row]")).toHaveCount(OPEN.length);
    await groupOf(page, "approvals").locator(".nd-layout-menu > .nd-menu-button").click();
    await groupOf(page, "approvals").locator('[data-control="move-to"]').filter({ hasText: NAMES["organizer-1"] }).click();
    await layoutTab(page, "chat").click();
    await expect(waitingRows(page)).toHaveCount(0);
    await page.keyboard.press("Control+b");
    await expect(page.locator("#side")).toHaveCount(0);
    await page.goto("/approvals");
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(page.locator('.dv-tab:has([data-layout-panel="approvals"])')).toHaveClass(/dv-active-tab/);
    await expect(page.locator("#side")).toHaveCount(0);
  });

  test("会話も材料も開いていなければ、一覧の URL では一覧から選ぶ案内を出し、材料を閉じるとまた出す", async ({ page }) => {
    await open(page, "/approvals");
    const guide = host(page, "page").locator('[data-guide="choose"]');
    await expect(guide).toHaveText("サイドバーの一覧から、回答や対処をするものを選んでください");
    await expect(layoutTab(page, "waiting")).toHaveCount(0);
    await waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link").click();
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();
    await expect(layoutTab(page, "page")).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL("/approvals");
    await layoutTab(page, "waiting").locator(".dv-default-tab-action").click();
    await expect(guide).toBeVisible();
  });

  test("ベルから、会話を見たまま一覧をサイドバーに出し、行の材料を問い合わせのパネルに開く。閉じた後も会話はそのまま", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await expect(flow(page)).toContainText("発言 1");
    const composer = page.locator(".nd-composer textarea");
    await composer.fill("書きかけの指示");
    await bell(page).click();
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(page).toHaveURL(`${FIRST}?panel=queue`);
    await expect(flow(page)).toBeVisible();
    await expect(composer).toHaveValue("書きかけの指示");

    // 問い合わせのパネルは材料だけを出し、一覧はサイドバーに見えたまま
    await waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link").click();
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();
    await expect(host(page, "waiting").locator("[data-row]")).toHaveCount(0);
    await expect(host(page, "waiting").getByRole("link", { name: "一覧に戻る" })).toHaveCount(0);
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(flow(page)).toBeVisible();
    expect(await smallTargets(page)).toEqual([]);
    const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);

    // 進捗のタブへ移ると URL が進捗を指し、問い合わせは選んだ行のまま残る
    await layoutTab(page, "progress").click();
    await expect(page).toHaveURL(`${FIRST}?panel=queue`);
    await layoutTab(page, "waiting").click();
    await expect(page).toHaveURL(`/approvals?item=approval%3A${IDS.approval}`);
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();

    await layoutTab(page, "waiting").locator(".dv-default-tab-action").click();
    await expect(page).toHaveURL(FIRST);
    await expect(layoutTab(page, "waiting")).toHaveCount(0);
    await expect(flow(page)).toContainText("発言 1");
  });

  test("一覧を別の組へ動かしても、アイコンとベルでその組へ移り、行を押すと材料を問い合わせのパネルに出す", async ({ page }) => {
    await open(page, FIRST);
    await waitingIcon(page).click();
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await choose(page, "side", "detach");
    await expect(groupOf(page, "approvals").locator(".nd-side-approvals [data-row]")).toHaveCount(OPEN.length);
    await expect(page.locator("#side .nd-side-approvals")).toHaveCount(0);
    for (const from of [waitingIcon, bell]) {
      await layoutTab(page, "chat").click();
      await from(page).click();
      await expect(page.locator('.dv-tab:has([data-layout-panel="approvals"])')).toBeFocused();
      await expect(page).toHaveURL(FIRST);
    }
    await waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link").click();
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
  });

  test("ほかの組を最大化していても、ベルでサイドバーの一覧を見せる。畳んでいても同じ", async ({ page }) => {
    await open(page, FIRST);
    await bell(page).click();
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    for (const folded of [false, true]) {
      if (folded) await page.keyboard.press("Control+b");
      await choose(page, "chat:", "maximize");
      await expect(waitingRows(page).first()).not.toBeInViewport();
      await bell(page).click();
      await expect(waitingRows(page).first()).toBeInViewport();
      await expect(flow(page)).toBeVisible();
    }
  });

  test("進捗はフォーカスした会話に合わせ、固定するとほかの会話へ移っても、読み直しても変わらない。固定を外すと今の会話に合わせる", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await expect(progressOf(page)).toHaveText(`今見ている会話: ${NAMES["organizer-1"]}`);
    await chatTab(page, "organizer-1").dblclick();
    await listed(page, "organizer-2").click();
    await expect(page).toHaveURL(SECOND);
    await expect(progressOf(page)).toHaveText(`今見ている会話: ${NAMES["organizer-2"]}`);
    await chatTab(page, "organizer-1").click();
    await expect(page).toHaveURL(FIRST);
    await expect(progressOf(page)).toHaveText(`今見ている会話: ${NAMES["organizer-1"]}`);

    await pin(page).click();
    await expect(pin(page)).toHaveAttribute("aria-pressed", "true");
    await expect(progressOf(page)).toHaveText(`固定中: ${NAMES["organizer-1"]}`);
    await chatTab(page, "organizer-2").click();
    await expect(page).toHaveURL(SECOND);
    await expect(flow(page)).toContainText("発言 2");
    await expect(progressOf(page)).toHaveText(`固定中: ${NAMES["organizer-1"]}`);
    // 固定した進捗の中を進んでも、見ている会話は替わらない
    await host(page, "progress").locator(".nd-run-fold > summary").click();
    await host(page, "progress").locator('[data-part="row-detail"]').click();
    await expect(host(page, "progress").getByRole("complementary", { name: "実行の詳細" })).toBeVisible();
    await expect(flow(page)).toContainText("発言 2");
    await chatTab(page, "organizer-2").click();
    await expect(page).toHaveURL(SECOND);

    await page.reload();
    await expect(flow(page)).toContainText("発言 2");
    await expect(progressOf(page)).toHaveText(`固定中: ${NAMES["organizer-1"]}`);

    await pin(page).click();
    await expect(pin(page)).toHaveAttribute("aria-pressed", "false");
    await expect(progressOf(page)).toHaveText(`今見ている会話: ${NAMES["organizer-2"]}`);
  });

  test("固定したセッションの会話のタブを閉じると、固定を外して残った会話に合わせる", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await pin(page).click();
    // 固定したセッションの会話は、次に選んだ会話と入れ替わらない
    await expect(chatTab(page, "organizer-1")).not.toHaveAttribute("data-preview");
    await listed(page, "organizer-2").click();
    await expect(flow(page)).toContainText("発言 2");
    await expect(progressOf(page)).toHaveText(`固定中: ${NAMES["organizer-1"]}`);
    await chatTab(page, "organizer-1").click({ button: "middle" });
    await expect(progressOf(page)).toHaveText(`今見ている会話: ${NAMES["organizer-2"]}`);
    await expect(page).toHaveURL(SECOND);
  });

  test("設定を開いても進捗と問い合わせのパネルは残り、選ぶと URL がそのパネルへ移る。設定を閉じると前に見ていた所へ戻る", async ({ page }) => {
    const detail = "?panel=run&repo=-&issue=569";
    await open(page, `${FIRST}${detail}`);
    await expect(host(page, "progress").getByRole("complementary", { name: "実行の詳細" })).toBeVisible();
    const openSettings = async () => {
      // サイドバーが承認待ちの一覧の間も押せる、アクティビティバーの人のマークから開く
      await page.locator('[data-activity-item="account"]').click();
      await page.locator('.nd-account a[href="/me"]').click();
      await expect(page).toHaveURL("/me");
      await expect(host(page, "settings").locator(".nd-settings")).toBeVisible();
    };
    const closeSettings = () => layoutTab(page, "settings").locator(".dv-default-tab-action").click();
    // 設定の間も、進捗のパネルは開いていた実行の詳細のまま残る
    await openSettings();
    await expect(host(page, "progress").getByRole("complementary", { name: "実行の詳細" })).toBeVisible();
    await expect(page.locator("#main")).toHaveCount(1);
    await layoutTab(page, "progress").click();
    await expect(page).toHaveURL(`${FIRST}${detail}`);
    await expect(layoutTab(page, "settings")).toHaveCount(1);
    await layoutTab(page, "settings").click();
    await expect(page).toHaveURL("/me");
    await closeSettings();
    await expect(page).toHaveURL(FIRST);
    await expect(flow(page)).toContainText("発言 1");

    // 会話を開かず一覧だけを見ていたときは、設定を閉じると一覧の URL へ戻る
    await page.evaluate(() => window.localStorage.removeItem("nd-panel-layout"));
    await page.goto("/approvals");
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(layoutTab(page, "chat")).toHaveCount(0);
    await openSettings();
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await closeSettings();
    await expect(page).toHaveURL("/approvals");
    await expect(page.locator('[data-guide="choose"]')).toBeVisible();
    await expect(layoutTab(page, "settings")).toHaveCount(0);
  });
});

test("アイコンで会話を見たまま承認待ちの一覧をサイドバーに出し、行を押すと材料を開く。もう一度押すと畳む", async ({ page }, testInfo) => {
  const width = page.viewportSize()!.width;
  test.skip(width < 640, "640 px 以上だけで見る");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, FIRST);
  await expect(flow(page)).toContainText("発言 1");
  // 件数は、ヘッダーのベルと同じ値
  await expect(bell(page).locator("[data-count]")).toHaveText(String(OPEN.length));
  await expect(waitingIcon(page).locator("[data-count]")).toHaveText((await bell(page).locator("[data-count]").textContent())!);
  await expect(waitingIcon(page)).toHaveAccessibleDescription(`承認待ち・問い合わせ 回答や対処を待っているもの ${OPEN.length} 件`);

  await waitingIcon(page).click();
  await expect(waitingIcon(page)).toHaveAttribute("aria-pressed", "true");
  await expect(waitingRows(page)).toHaveCount(OPEN.length);
  await expect(flow(page)).toBeVisible();
  await expect(page).toHaveURL(FIRST);
  // 行はサイドバーの幅で折り返し、横へはみ出さない
  expect(await page.locator(".nd-side-approvals").evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);

  const row = waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link");
  await row.click();
  await expect(page).toHaveURL(`/approvals?item=approval%3A${IDS.approval}`);
  await expect(page.locator("main [data-material]")).toBeVisible();
  await expect(row).toHaveAttribute("aria-current", "true");
  await expect(waitingRows(page)).toHaveCount(OPEN.length);
  if (width >= 1024) {
    const [chat, material] = [(await flow(page).boundingBox())!, (await host(page, "waiting").locator("[data-material]").boundingBox())!];
    expect(material.x).toBeGreaterThanOrEqual(chat.x + chat.width);
  }
  const { violations } = await new AxeBuilder({ page }).include(".nd-frame").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  await testInfo.attach("waiting-side", { body: await page.screenshot(), contentType: "image/png" });

  await waitingIcon(page).click();
  await expect(waitingRows(page)).toHaveCount(0);
  await expect(waitingIcon(page)).toHaveAttribute("aria-pressed", "false");
});

test("ベルで会話を見たまま一覧をサイドバーに出す。もう一度押しても畳まず、畳んだ所からも開く。URL と履歴は変えない", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 640, "640 px 以上だけで見る");
  await open(page, FIRST);
  await expect(flow(page)).toContainText("発言 1");
  await expect(bell(page)).toHaveAccessibleName("承認待ち・問い合わせ");
  const before = await page.evaluate(() => history.length);
  const shown = async () => {
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(waitingRows(page).first()).toBeVisible();
    await expect(waitingIcon(page)).toHaveAttribute("aria-pressed", "true");
    await expect(flow(page)).toBeVisible();
    await expect(page).toHaveURL(FIRST);
  };
  await bell(page).click();
  await shown();
  await bell(page).click();
  await shown();
  // 一覧を畳んだ所から
  await waitingIcon(page).click();
  await expect(waitingRows(page)).toHaveCount(0);
  await bell(page).click();
  await shown();
  // ほかの中身を選んで畳んだ所から
  await page.locator('[data-activity-item="session"]').click();
  await page.locator('[data-activity-item="session"]').click();
  await expect(page.locator("#side")).toBeHidden();
  await bell(page).click();
  await shown();
  expect(await page.evaluate(() => history.length)).toBe(before);
});

test("スマートフォンの幅では、ベルで承認待ちの一覧を 1 つのページで開く", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅だけで見る");
  await open(page, FIRST);
  await bell(page).click();
  await expect(page).toHaveURL("/approvals");
  await expect(waitingRows(page)).toHaveCount(OPEN.length);
  await page.goBack();
  await expect(page).toHaveURL(FIRST);
});

test("待つものが無ければ、アイコンにもベルにも件数を出さず、一覧は 0 件と伝える", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 640, "640 px 以上だけで見る");
  const world = twoSessions();
  world.replies["approvals.list"] = listOf([]);
  await open(page, FIRST, world);
  await waitingIcon(page).click();
  await expect(page.locator(".nd-side-approvals")).toContainText("回答や対処を待っているものはありません");
  await expect(bell(page)).toHaveAccessibleDescription(/ 0 件/);
  await expect(bell(page).locator("[data-count]")).toHaveCount(0);
  await expect(waitingIcon(page).locator("[data-count]")).toHaveCount(0);
});

test("スマートフォンの幅では、承認待ちの一覧を選んだ値を覚えていても、セッションの一覧のまま出す", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅だけで見る");
  await page.addInitScript(() => localStorage.setItem("nd-panel-layout", JSON.stringify({ version: 3, side: { open: true, width: 300, kind: "approvals" } })));
  await open(page, FIRST);
  await page.locator('[data-nav="list"]').click();
  await expect(page.locator(".nd-sessions")).toBeVisible();
  await expect(page.locator(".nd-side-approvals [data-row]")).toHaveCount(0);
});

test("640 px 未満では、進捗も資料も会話の中に 1 つずつ開き、「承認待ち・問い合わせ」はページで開く", async ({ page }) => {
  test.skip(paneled(page.viewportSize()!), "スマートフォンの幅だけで見る");
  await open(page, `${FIRST}?panel=approval&id=${IDS.approval}`);
  const tabs = page.locator("main .nd-panel-head").getByRole("tab");
  await expect(page.locator("main .nd-panel")).toHaveCount(1);
  await expect(tabs).toHaveText(["進捗", "承認資料"]);
  await tabs.filter({ hasText: "進捗" }).click();
  await expect(page).toHaveURL(`${FIRST}?panel=queue`);
  await expect(page.locator("main .nd-panel")).toHaveCount(1);
  // どのセッションの進捗かと固定の切り替えは、会話を 1 つずつ出す幅には出さない
  await expect(pin(page)).toHaveCount(0);
  await page.goto("/approvals");
  await expect(waitingRows(page)).toHaveCount(OPEN.length);
  await expect(page.locator(".nd-chat-flow, .nd-panels")).toHaveCount(0);
});

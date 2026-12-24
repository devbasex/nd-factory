import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { layoutTab, paneled, waitingRows } from "./support/panel.ts";

// 進捗のパネルと承認待ちの詳細のタブ（docs/nd-factory/detail/panel-layout.md の「進捗と承認待ちの詳細」、#1645・#2330）。1024 px 以上で、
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
const detailOf = (page: Page) => host(page, "waiting").locator('[data-part="detail"]');
const progressOf = (page: Page) => page.locator('[data-part="progress-of"]');
const pin = (page: Page) => page.locator('[data-part="progress-pin"]');
const listed = (page: Page, id: Id) => page.locator(`.nd-sessions [data-local-session="${id}"]`).getByRole("link");
// アクティビティバーのアイコンと、サイドバーの承認待ちの一覧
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

  for (const [search, name] of [
    ["?panel=queue", "進捗"],
    ["?panel=run&repo=-&issue=569", "実行の詳細"],
  ] as const) {
    test(`会話の URL の ${search.split("&")[0]} は、進捗のパネルで開き、会話も見えたまま`, async ({ page }) => {
      await open(page, `${FIRST}${search}`);
      await expect(host(page, "progress").getByRole("complementary", { name, exact: true })).toBeVisible();
      await expect(layoutTab(page, "progress")).toHaveClass(/dv-active-tab/);
      expect(new URL(page.url()).search).toBe(search);
      await expect(groupOf(page, "progress").locator('[data-layout-tab="chat"]')).toHaveCount(0);
      await expect(flow(page)).toContainText("発言 1");
    });
  }

  test("セッションの無い承認の URL は、承認待ちの詳細で開き、URL を詳細の形にそろえる", async ({ page }) => {
    const world = twoSessions();
    Object.defineProperty(world.replies, "approvals.get", { enumerable: true, value: { ok: true, item: { ...MERGE, place: null } } });
    await open(page, `/p/${PROJECT}/approvals/${IDS.approval}`, world);
    await expect(host(page, "waiting").locator("[data-material]")).toContainText("請求の一覧を、月で絞り込める");
    await expect(page).toHaveURL(`/approvals?item=approval%3A${IDS.approval}`);
    // 会話を開いていなければ、会話の横に置く空きを作らず、詳細を真ん中に出す
    await expect(page.locator('.nd-panels [data-layout-tab="page"], .nd-panels [data-layout-tab="chat"]')).toHaveCount(0);
  });

  test("一覧の URL を直に開くと、覚えた配置のままサイドバーに一覧を出し、開いていた詳細は会話の後ろのタブに残る", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await expect(flow(page)).toContainText("発言 1");
    // 詳細を開いたまま、サイドバーを畳んだ配置を覚えさせる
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
    await expect(layoutTab(page, "waiting")).toHaveText(MERGE_TITLE);
    await expect(layoutTab(page, "waiting")).not.toHaveClass(/dv-active-tab/);
    await expect(page.locator('.nd-panels [data-layout-tab="page"]')).toHaveCount(0);
    await expect(page).toHaveURL("/approvals");
    // 開いた後は、ほかの中身に替えられる
    await page.locator('[data-activity-item="session"]').click();
    await expect(waitingRows(page)).toHaveCount(0);
    await expect(listed(page, "organizer-2")).toBeVisible();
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

  test("ベルから、会話を見たまま一覧をサイドバーに出し、行の材料を会話と同じペインのタブに開く。会話のタブを 1 回押すと戻り、閉じた後も会話はそのまま", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await expect(flow(page)).toContainText("発言 1");
    const composer = page.locator(".nd-composer textarea");
    await composer.fill("書きかけの指示");
    await bell(page).click();
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(page).toHaveURL(`${FIRST}?panel=queue`);
    await expect(flow(page)).toBeVisible();
    await expect(composer).toHaveValue("書きかけの指示");

    // 詳細は材料だけを出し、一覧はサイドバーに見えたまま
    await waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link").click();
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();
    await expect(host(page, "waiting").locator("[data-row]")).toHaveCount(0);
    await expect(host(page, "waiting").getByRole("link", { name: "一覧に戻る" })).toHaveCount(0);
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(groupOf(page, "waiting").locator('[data-layout-tab="chat"]')).toHaveCount(1);
    expect(await smallTargets(page)).toEqual([]);
    const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);

    // 進捗のタブへ移ると URL が進捗を指し、詳細は選んだ行のまま、見えたまま残る
    await layoutTab(page, "progress").click();
    await expect(page).toHaveURL(`${FIRST}?panel=queue`);
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();
    // 会話のタブを押すと、書きかけのまま会話へ戻る
    await layoutTab(page, "chat").click();
    await expect(composer).toHaveValue("書きかけの指示");
    await layoutTab(page, "progress").click();
    await layoutTab(page, "waiting").click();
    await expect(page).toHaveURL(`/approvals?item=approval%3A${IDS.approval}`);
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();

    await layoutTab(page, "waiting").locator(".dv-default-tab-action").click();
    await expect(page).toHaveURL(FIRST);
    await expect(layoutTab(page, "waiting")).toHaveCount(0);
    await expect(flow(page)).toContainText("発言 1");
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

  test("設定を開いても進捗のパネルは残り、選ぶと URL がそのパネルへ移る。設定を閉じると前に見ていた所へ戻る", async ({ page }) => {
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

for (const [search, id, shown] of [
  [`?panel=approval&id=${IDS.approval}`, IDS.approval, "請求の一覧を、月で絞り込める"],
  [`?panel=question&id=${IDS.question}&tab=evidence&ev=0`, IDS.question, "src/env.ts:10-12"],
  [`?panel=verification&id=${IDS.verification}`, IDS.verification, "こうなれば正しい"],
] as const) {
  test(`会話の URL の ${search.split("&")[0]} は、メインペインの承認待ちの詳細で開く。会話のタブを 1 回押すと会話へ戻り、会話のタブを閉じても詳細は残る`, async ({ page }) => {
    test.skip(page.viewportSize()!.width < 640, "640 px 以上だけで見る");
    await open(page, `${FIRST}${search}`);
    await expect(detailOf(page)).toContainText(shown);
    await expect(page.locator('main [data-part="detail"]')).toHaveCount(1);
    await expect(layoutTab(page, "waiting")).toHaveClass(/dv-active-tab/);
    // 会話と同じメインペイン。資料のタブと根拠も、詳細の URL に引き継ぐ
    await expect(groupOf(page, "waiting").locator('[data-layout-tab="chat"]')).toHaveCount(1);
    const rest = search.split("&").slice(2).map((part) => `&${part}`).join("");
    await expect(page).toHaveURL(`/approvals?item=approval%3A${id}${rest}`);
    if (rest !== "") await expect(detailOf(page).locator('[data-evidence="0"]')).toHaveAttribute("aria-current", "true");

    await layoutTab(page, "chat").click();
    await expect(flow(page)).toContainText("発言 1");
    await expect(page).toHaveURL(FIRST);
    await layoutTab(page, "waiting").click();
    await expect(detailOf(page)).toContainText(shown);

    // 会話のタブを選ばずに閉じる
    await layoutTab(page, "chat").click({ button: "middle" });
    await expect(layoutTab(page, "chat")).toHaveCount(0);
    await expect(detailOf(page)).toContainText(shown);
    await expect(page).toHaveURL(`/approvals?item=approval%3A${id}${rest}`);
  });
}

test("会話のタブを閉じても、書きかけの理由が残る。「質問する」は会話のタブを開き直して移り、下書きを入力欄に入れて、送らない", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 640, "640 px 以上だけで見る");
  const world = twoSessions();
  await open(page, `${FIRST}?panel=approval&id=${IDS.approval}`, world);
  await detailOf(page).getByRole("button", { name: "却下", exact: true }).click();
  const reason = detailOf(page).getByLabel("理由", { exact: true });
  await reason.fill("書きかけの理由");
  await layoutTab(page, "chat").click({ button: "middle" });
  await expect(layoutTab(page, "chat")).toHaveCount(0);
  await expect(reason).toHaveValue("書きかけの理由");

  const composer = page.locator(".nd-composer textarea");
  const draft = `「${MERGE_TITLE}」の承認資料について質問です。`;
  await detailOf(page).getByRole("button", { name: "質問する", exact: true }).click();
  await expect(page).toHaveURL(FIRST);
  await expect(layoutTab(page, "chat")).toHaveClass(/dv-active-tab/);
  await expect(composer).toHaveValue(draft);
  await expect(composer).toBeFocused();
  // 会話のタブが開いていれば、そのタブへ移り、書きかけの後ろに足す
  await layoutTab(page, "waiting").click();
  await expect(reason).toHaveValue("書きかけの理由");
  await detailOf(page).getByRole("button", { name: "質問する", exact: true }).click();
  await expect(composer).toBeFocused();
  expect((await composer.inputValue()).split(draft)).toHaveLength(3);
  await expect(layoutTab(page, "chat")).toHaveCount(1);
  expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(false);
});

test("答え済みで一覧に無い依頼も、会話の資料の URL から開くと、答えを出す", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 640, "640 px 以上だけで見る");
  const world = twoSessions();
  world.replies["approvals.list"] = listOf([]);
  const answer = { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" };
  Object.defineProperty(world.replies, "approvals.get", { enumerable: true, value: { ok: true, item: { ...MERGE, state: "answered", delivery: "delivered", answer } } });
  await open(page, `${FIRST}?panel=approval&id=${IDS.approval}`, world);
  await expect(detailOf(page).locator("[data-answered]")).toContainText("acme");
  await expect(detailOf(page)).toContainText(MERGE_TITLE);
});

test("見られない依頼の URL では、題も材料も出さず、もう待っていないとだけ出す", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 640, "640 px 以上だけで見る");
  const world = twoSessions();
  world.replies["approvals.list"] = listOf([]);
  Object.defineProperty(world.replies, "approvals.get", { enumerable: true, value: { ok: false, status: 404, reason: "not_found" } });
  await open(page, `${FIRST}?panel=approval&id=${IDS.approval}`, world);
  await expect(detailOf(page)).toHaveText("もう回答や対処を待っていません");
  await expect(page.locator(".nd-frame")).not.toContainText(MERGE_TITLE);
  await expect(layoutTab(page, "waiting")).toHaveText("承認待ちの詳細");
  // ほかのタブへ移ると、見られない依頼のタブは残さない
  await layoutTab(page, "chat").click();
  await expect(layoutTab(page, "waiting")).toHaveCount(0);
  await expect(flow(page)).toContainText("発言 1");
});

// 承認待ちの詳細の、行ごとのタブ（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」、#2330）
test.describe("承認待ちの詳細のタブ", () => {
  test.skip(({ viewport }) => viewport!.width < 640, "640 px 以上だけで見る");

  const TITLES = Object.fromEntries(Object.entries(IDS).map(([kind, id]) => [kind, String(DETAILS.find((item) => item["approval_id"] === id)!["title"])])) as Record<keyof typeof IDS, string>;
  const detailTab = (page: Page, kind: keyof typeof IDS) => page.locator(`.nd-panels [data-layout-panel="waiting:approval:${IDS[kind]}"]`);
  const rowOf = (page: Page, kind: keyof typeof IDS) => page.locator(`.nd-side-approvals [data-row="${IDS[kind]}"]`).getByRole("link");
  const shownDetail = (page: Page, kind: keyof typeof IDS) => detailOf(page).locator('[data-part="detail-head"]').filter({ hasText: TITLES[kind] });

  test("次の行を選ぶとプレビューのタブが入れ替わり、題はその行の題。行かタブのダブルクリックで固定すると、並んで残る", async ({ page }) => {
    await open(page, FIRST);
    await bell(page).click();
    await rowOf(page, "approval").click();
    await expect(layoutTab(page, "waiting")).toHaveText(MERGE_TITLE);
    await expect(detailTab(page, "approval")).toHaveAttribute("data-preview", "true");
    // フォーカスは詳細へ移り、続けて資料を読める
    await expect(detailOf(page)).toBeFocused();
    await rowOf(page, "question").click();
    await expect(shownDetail(page, "question")).toBeVisible();
    await expect(layoutTab(page, "waiting")).toHaveText(TITLES.question);
    await expect(rowOf(page, "question")).toHaveAttribute("aria-current", "true");
    await expect(rowOf(page, "approval")).not.toHaveAttribute("aria-current");
    // 「戻る」で前の行の詳細へ戻る
    await page.goBack();
    await expect(shownDetail(page, "approval")).toBeVisible();
    await expect(layoutTab(page, "waiting")).toHaveText(MERGE_TITLE);

    await detailTab(page, "approval").dblclick();
    await expect(detailTab(page, "approval")).not.toHaveAttribute("data-preview");
    await rowOf(page, "question").dblclick();
    await expect(detailTab(page, "question")).toBeVisible();
    await expect(detailTab(page, "question")).not.toHaveAttribute("data-preview");
    await rowOf(page, "verification").click();
    await expect(shownDetail(page, "verification")).toBeVisible();
    await expect(layoutTab(page, "waiting")).toHaveText([MERGE_TITLE, TITLES.question, TITLES.verification]);
    // 開いている行をもう一度選ぶと、増やさずにそのタブへ移り、フォーカスも移す。印はその行へ移る
    await rowOf(page, "approval").click();
    await expect(shownDetail(page, "approval")).toBeVisible();
    await expect(detailOf(page)).toBeFocused();
    await expect(layoutTab(page, "waiting")).toHaveCount(3);
    await expect(rowOf(page, "approval")).toHaveAttribute("aria-current", "true");
    const { violations } = await new AxeBuilder({ page }).include(".nd-frame").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
    // 閉じると、その行の印を外す
    await detailTab(page, "approval").locator(".dv-default-tab-action").click();
    await expect(detailTab(page, "approval")).toHaveCount(0);
    await expect(rowOf(page, "approval")).not.toHaveAttribute("aria-current");
  });

  test("理由を書くか、検証依頼の手順に印を付けると固定し、書きかけは次の行を選んでも残る。選択肢を選ぶだけでは固定しない", async ({ page }) => {
    await open(page, FIRST);
    await bell(page).click();
    await rowOf(page, "question").click();
    await detailOf(page).getByRole("radio").first().check();
    await expect(detailTab(page, "question")).toHaveAttribute("data-preview", "true");
    await rowOf(page, "approval").click();
    await expect(detailTab(page, "question")).toHaveCount(0);
    await detailOf(page).getByRole("button", { name: "却下", exact: true }).click();
    await expect(detailTab(page, "approval")).toHaveAttribute("data-preview", "true");
    const reason = detailOf(page).getByLabel("理由", { exact: true });
    await reason.fill("書きかけの理由");
    await expect(detailTab(page, "approval")).not.toHaveAttribute("data-preview");
    await rowOf(page, "verification").click();
    await detailOf(page).locator(".nd-verify-mark input").first().check();
    await expect(detailTab(page, "verification")).not.toHaveAttribute("data-preview");
    await rowOf(page, "question").click();
    await expect(layoutTab(page, "waiting")).toHaveCount(3);
    await detailTab(page, "approval").click();
    await expect(reason).toHaveValue("書きかけの理由");
  });

  test("R16・R6・会話の資料の 3 通りの URL は、同じ 1 つのタブを開く", async ({ page }) => {
    const item = `/approvals?item=approval%3A${IDS.approval}`;
    await open(page, item);
    // 固定して、入れ替わりでなく同じタブに開くことを見る
    await detailTab(page, "approval").dblclick();
    for (const url of [item, `/p/${PROJECT}/approvals/${IDS.approval}`, `${FIRST}?panel=approval&id=${IDS.approval}`]) {
      await page.goto(url);
      await expect(shownDetail(page, "approval"), url).toBeVisible();
      await expect(page, url).toHaveURL(item);
      await expect(layoutTab(page, "waiting"), url).toHaveText([MERGE_TITLE]);
      await expect(detailTab(page, "approval"), url).not.toHaveAttribute("data-preview");
    }
  });

  test("通知のリンクで詳細を直に開いても、サイドバーの中身も、畳んだかも変わらない", async ({ page }) => {
    const notice = `/approvals?item=approval%3A${IDS.approval}&notice=ntc_01935b4e-7c2a-7d10-8f3e-000000000001`;
    await open(page, notice);
    await expect(shownDetail(page, "approval")).toBeVisible();
    await expect(page.locator('[data-activity-item="session"]')).toHaveAttribute("aria-pressed", "true");
    await expect(listed(page, "organizer-1")).toBeVisible();
    await expect(waitingRows(page)).toHaveCount(0);
    await page.keyboard.press("Control+b");
    await expect(page.locator("#side")).toHaveCount(0);
    await page.goto(notice);
    await expect(shownDetail(page, "approval")).toBeVisible();
    await expect(page.locator("#side")).toHaveCount(0);
  });

  test("答えても、結果を出したままタブに残り、一覧の行だけが消える。答えるだけでは固定せず、次の行と入れ替わる", async ({ page }) => {
    const world = twoSessions();
    const answered = () => world.calls.some((c) => c.name === "approvals.answer");
    const answer = { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" };
    world.replies["approvals.answer"] = { ok: true, item: { approval_id: IDS.approval } };
    Object.defineProperty(world.replies, "approvals.list", { enumerable: true, get: () => listOf(ROWS.filter((row) => OPEN.includes(String(row["approval_id"])) && !(answered() && row["approval_id"] === IDS.approval))) });
    Object.defineProperty(world.replies, "approvals.get", {
      enumerable: true,
      get: () => {
        const item = DETAILS.find((detail) => detail["approval_id"] === world.calls.findLast((c) => c.name === "approvals.get")?.item["approval_id"])!;
        return { ok: true, item: answered() && item === MERGE ? { ...item, state: "answered", delivery: "delivered", answer } : item };
      },
    });
    await open(page, FIRST, world);
    await bell(page).click();
    await rowOf(page, "approval").click();
    await detailOf(page).getByRole("button", { name: "承認", exact: true }).click();
    await expect(rowOf(page, "approval")).toHaveCount(0);
    await expect(waitingRows(page)).toHaveCount(OPEN.length - 1);
    await expect(detailOf(page).locator("[data-answered]")).toContainText("acme");
    await expect(layoutTab(page, "waiting")).toHaveText([MERGE_TITLE]);
    await expect(detailTab(page, "approval")).toHaveAttribute("data-preview", "true");
    // 会話へ移って戻っても、結果が残る
    await layoutTab(page, "chat").click();
    await expect(flow(page)).toContainText("発言 1");
    await layoutTab(page, "waiting").click();
    await expect(detailOf(page).locator("[data-answered]")).toContainText("acme");
    await rowOf(page, "question").click();
    await expect(layoutTab(page, "waiting")).toHaveText([TITLES.question]);
  });

  test("読み直すと、開いていた詳細のタブと固定が残る。題は端末に覚えず、隠れたタブの依頼は、見るまで読まない", async ({ page }) => {
    const world = twoSessions();
    await open(page, FIRST, world);
    await bell(page).click();
    await rowOf(page, "approval").dblclick();
    await expect(detailTab(page, "approval")).not.toHaveAttribute("data-preview");
    await rowOf(page, "question").click();
    await expect(shownDetail(page, "question")).toBeVisible();
    await layoutTab(page, "chat").click();
    await expect(page).toHaveURL(FIRST);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("nd-panel-layout"))).toContain(`waiting:approval:${IDS.question}`);
    expect(await page.evaluate(() => localStorage.getItem("nd-panel-layout"))).not.toContain(MERGE_TITLE);

    const before = world.calls.length;
    await page.reload();
    await expect(flow(page)).toContainText("発言 1");
    await expect(layoutTab(page, "waiting")).toHaveText([MERGE_TITLE, TITLES.question]);
    await expect(detailTab(page, "approval")).not.toHaveAttribute("data-preview");
    await expect(detailTab(page, "question")).toHaveAttribute("data-preview", "true");
    expect(world.calls.slice(before).filter((c) => c.name === "approvals.get")).toEqual([]);
    await detailTab(page, "approval").click();
    await expect(shownDetail(page, "approval")).toBeVisible();
    await expect(page).toHaveURL(`/approvals?item=approval%3A${IDS.approval}`);
  });

  test("承認待ちの材料を 1 つだけのパネルで持つ前の配置を読み直すと、そのタブだけを外し、会話のタブ・ペイン・幅が残る", async ({ page }) => {
    test.skip(page.viewportSize()!.width < 1024, "4 つのペインの形で見る");
    await open(page, `${FIRST}?panel=queue`);
    await expect(progressOf(page)).toBeVisible();
    await chatTab(page, "organizer-1").dblclick();
    await listed(page, "organizer-2").click();
    await expect(flow(page)).toContainText("発言 2");
    const widthOf = async (kind: string) => Math.round((await groupOf(page, kind).boundingBox())!.width);
    await page.evaluate(() => {
      type Leaf = { size: number; data: { id: string; views: string[]; activeView: string } };
      type Kept = { desktop: { grid: { root: { data: Leaf[] } }; panels: Record<string, object> } };
      const kept = JSON.parse(localStorage.getItem("nd-panel-layout")!) as Kept;
      const [, main, sub] = kept.desktop.grid.root.data as [Leaf, Leaf, Leaf];
      main.data.views.push("waiting");
      main.data.activeView = "waiting";
      kept.desktop.panels["waiting"] = { id: "waiting", contentComponent: "waiting" };
      main.size -= 40;
      sub.size += 40;
      localStorage.setItem("nd-panel-layout", JSON.stringify(kept));
    });
    await page.reload();
    await expect(flow(page)).toContainText("発言 2");
    await expect(layoutTab(page, "waiting")).toHaveCount(0);
    await expect(chatTab(page, "organizer-1")).toBeVisible();
    await expect(chatTab(page, "organizer-2")).toBeVisible();
    await expect(groupOf(page, "progress").locator('[data-layout-tab="chat"]')).toHaveCount(0);
    expect([await widthOf("side"), await widthOf("progress")]).toEqual([270, 400]);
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
  // 材料は、どの幅でも会話と同じペインのタブに開く
  await expect(groupOf(page, "waiting").locator('[data-layout-tab="chat"]')).toHaveCount(1);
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

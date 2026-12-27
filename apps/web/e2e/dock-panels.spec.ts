import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";
import { layoutTab, paneled, waitingRows } from "./support/panel.ts";

// 進捗のパネルと、承認待ちの詳細・実行の詳細のタブ（docs/nd-factory/detail/panel-layout.md の「進捗と承認待ちの詳細」、#1645・#2330・#2109）。1024 px 以上で、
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
  const runs = [run, { ...run, issue: 570, title: "請求の締め" }];
  world.replies = {
    "projects.list": listOf(PROJECTS.filter((row) => row["project_id"] === PROJECT)),
    "session_queues.list": listOf([{ machine_id: MACHINE, session_id: CONTAINER, queue: { status_version: "1", state: "running", concurrency: 1, running: 2, items: [], runs }, received_at: at }]),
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

// 「承認」の依頼に答えると、一覧から消えて答え済みになる
function answeringWorld(): LocalWorld {
  const world = twoSessions();
  const answered = () => world.calls.some((c) => c.name === "approvals.answer");
  const answer = { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", developer_mode: null, answered_at: "2026-01-02T03:10:00.000Z" };
  world.replies["approvals.answer"] = { ok: true, item: { approval_id: IDS.approval } };
  Object.defineProperty(world.replies, "approvals.list", { enumerable: true, get: () => listOf(ROWS.filter((row) => OPEN.includes(String(row["approval_id"])) && !(answered() && row["approval_id"] === IDS.approval))) });
  Object.defineProperty(world.replies, "approvals.get", {
    enumerable: true,
    get: () => {
      const item = DETAILS.find((detail) => detail["approval_id"] === world.calls.findLast((c) => c.name === "approvals.get")?.item["approval_id"])!;
      return { ok: true, item: answered() && item === MERGE ? { ...item, state: "answered", delivery: "delivered", answer } : item };
    },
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
// 実行の詳細の URL の後ろの値と、開いているパネル・タブ・進捗の一覧の行
const RUN = "?panel=run&repo=-&issue=569";
const runOf = (page: Page, issue: number) => host(page, "run").getByRole("complementary", { name: `実行の詳細: #${issue}` });
const runTab = (page: Page, issue: number) => page.locator(`.nd-panels [data-layout-panel="run:${CONTAINER}/-/%23${issue}"]`);
const runRow = (page: Page, issue: number) => host(page, "progress").locator(`[data-entry="-/#${issue}"]`);
// 動いている実行の行は、開いた中の「詳細」から開く
async function openRun(page: Page, issue: number): Promise<void> {
  const link = runRow(page, issue).locator('[data-part="row-detail"]');
  const fold = runRow(page, issue).locator("summary");
  // 進捗のタブへ替わる途中は、開いた行の中も見えない。行が見えてから、開いているかを決める
  await fold.waitFor();
  if (!(await link.isVisible())) await fold.click();
  await link.click();
}
const MERGE_TITLE = "請求の API の本番へのマージ";
const chatTab = (page: Page, id: Id) => page.locator(`.nd-panels [data-layout-tab="chat"][data-layout-panel$="/${id}"]`);

test.describe("会話の横にパネルが並ぶ幅", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "1024 px 以上の幅だけで見る");

  for (const [search, kind, name] of [
    ["?panel=queue", "progress", "進捗"],
    [RUN, "run", "実行の詳細: #569 請求の一覧"],
  ] as const) {
    test(`会話の URL の ${search.split("&")[0]} は、${name.split(":")[0]}のパネルで開き、会話も見えたまま`, async ({ page }) => {
      await open(page, `${FIRST}${search}`);
      await expect(host(page, kind).getByRole("complementary", { name, exact: true })).toBeVisible();
      await expect(layoutTab(page, kind)).toHaveClass(/dv-active-tab/);
      expect(new URL(page.url()).search).toBe(search);
      await expect(groupOf(page, kind).locator('[data-layout-tab="chat"]')).toHaveCount(0);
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
    // 固定した進捗から実行の詳細を開いても、見ている会話も固定も替わらない
    await openRun(page, 569);
    await expect(runOf(page, 569)).toBeVisible();
    await expect(flow(page)).toContainText("発言 2");
    await layoutTab(page, "progress").click();
    await expect(progressOf(page)).toHaveText(`固定中: ${NAMES["organizer-1"]}`);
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

  test("設定を開いても実行の詳細のパネルは残り、選ぶと URL がそのパネルへ移る。設定を閉じると前に見ていた所へ戻る", async ({ page }) => {
    await open(page, `${FIRST}${RUN}`);
    await expect(runOf(page, 569)).toBeVisible();
    const openSettings = async () => {
      // サイドバーが承認待ちの一覧の間も押せる、アクティビティバーの人のマークから開く
      await page.locator('[data-activity-item="account"]').click();
      await page.locator('.nd-account a[href="/me"]').click();
      await expect(page).toHaveURL("/me");
      await expect(host(page, "settings").locator(".nd-settings")).toBeVisible();
    };
    const closeSettings = () => layoutTab(page, "settings").locator(".dv-default-tab-action").click();
    // 設定の間も、実行の詳細は開いたまま残る
    await openSettings();
    await expect(runOf(page, 569)).toBeVisible();
    await expect(page.locator("#main")).toHaveCount(1);
    await layoutTab(page, "run").click();
    await expect(page).toHaveURL(`${FIRST}${RUN}`);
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
  const answer = { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", developer_mode: null, answered_at: "2026-01-02T03:10:00.000Z" };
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
    const world = twoSessions();
    world.replies["notices.mark_read"] = { ok: true, item: { notice_id: "ntc_01935b4e-7c2a-7d10-8f3e-000000000001", read_at: "2026-01-02T03:10:00.000Z" } };
    const notice = `/approvals?item=approval%3A${IDS.approval}&notice=ntc_01935b4e-7c2a-7d10-8f3e-000000000001&via=slack`;
    await open(page, notice, world);
    await expect(shownDetail(page, "approval")).toBeVisible();
    // どの種類の通知から開いたかを、既読の要求に 1 回だけ添える
    await expect.poll(() => world.calls.filter((c) => c.name === "notices.mark_read").map((c) => c.item)).toEqual([{ notice_id: "ntc_01935b4e-7c2a-7d10-8f3e-000000000001", via: "slack" }]);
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
    const world = answeringWorld();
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

// 実行の詳細の、実行ごとのタブ（docs/nd-factory/panel-layout-waiting.md の「詳細のタブ」、#2109）
test.describe("実行の詳細のタブ", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "1024 px 以上の幅だけで見る");

  test("行を押すとサブペインのプレビューのタブで開き、題はその実行の題。次の実行と入れ替わり、ダブルクリックで固定すると並んで残る", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await openRun(page, 569);
    await expect(runOf(page, 569)).toBeVisible();
    await expect(runOf(page, 569)).toBeFocused();
    await expect(page).toHaveURL(`${FIRST}${RUN}`);
    await expect(layoutTab(page, "run")).toHaveText("#569 請求の一覧");
    await expect(runTab(page, 569)).toHaveAttribute("data-preview", "true");
    await expect(host(page, "run").locator('[data-part="run-session"]')).toHaveText(`セッション: ${NAMES["organizer-1"]}`);
    // 進捗と同じサブペイン。会話は見えたまま
    await expect(groupOf(page, "run:").locator('[data-layout-tab="progress"]')).toHaveCount(1);
    await expect(groupOf(page, "run:").locator('[data-layout-tab="chat"]')).toHaveCount(0);
    await expect(flow(page)).toContainText("発言 1");
    const { violations } = await new AxeBuilder({ page }).include(".nd-panels-root").withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);

    // 進捗は一覧のまま残り、最後に見た実行の行に印が付く
    await layoutTab(page, "progress").click();
    await expect(runRow(page, 569).locator('[data-part="row-detail"]')).toHaveAttribute("aria-current", "true");
    await openRun(page, 570);
    await expect(runOf(page, 570)).toBeVisible();
    await expect(layoutTab(page, "run")).toHaveText(["#570 請求の締め"]);
    // 「戻る」で前の実行へ戻る（間の、進捗のタブへ移ったことは履歴に積まない）
    await page.goBack();
    await expect(page).toHaveURL(`${FIRST}?panel=queue`);
    await page.goForward();
    await expect(runOf(page, 570)).toBeVisible();

    await runTab(page, 570).dblclick();
    await expect(runTab(page, 570)).not.toHaveAttribute("data-preview");
    await layoutTab(page, "progress").click();
    await openRun(page, 569);
    await expect(layoutTab(page, "run")).toHaveText(["#570 請求の締め", "#569 請求の一覧"]);
    // 開いている実行をもう一度選ぶと、増やさずにそのタブへ移り、フォーカスも移す
    await layoutTab(page, "progress").click();
    await openRun(page, 570);
    await expect(runOf(page, 570)).toBeFocused();
    await expect(layoutTab(page, "run")).toHaveCount(2);
    // 閉じると、その行の印を外す
    await runTab(page, 570).locator(".dv-default-tab-action").click();
    await layoutTab(page, "progress").click();
    await expect(runRow(page, 570).locator('[data-part="row-detail"]')).not.toHaveAttribute("aria-current");
  });

  test("進捗だけをメインペインへ動かすと、一覧と詳細が並ぶ。読み直しても同じ", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await openRun(page, 569);
    await expect(runOf(page, 569)).toBeVisible();
    await layoutTab(page, "progress").click();
    await choose(page, "progress", "move-to-main");
    const shown = async () => {
      await expect(groupOf(page, "progress").locator('[data-layout-tab="chat"]')).toHaveCount(1);
      await expect(groupOf(page, "run:").locator('[data-layout-tab="progress"]')).toHaveCount(0);
      await expect(runRow(page, 569)).toBeVisible();
      await expect(runOf(page, 569)).toBeVisible();
    };
    await shown();
    // 次の実行も、進捗を見たままサブペインの詳細に開く
    await openRun(page, 570);
    await expect(runOf(page, 570)).toBeVisible();
    await expect(runRow(page, 570)).toBeVisible();
    await expect(layoutTab(page, "run")).toHaveText(["#570 請求の締め"]);
    await openRun(page, 569);
    await shown();
    await page.reload();
    await shown();
    await expect(layoutTab(page, "run")).toHaveText(["#569 請求の一覧"]);
  });

  test("会話を替えても、会話のタブを閉じても、詳細の実行は替わらない。タブを選んでも会話は開き直さない", async ({ page }) => {
    await open(page, `${FIRST}${RUN}`);
    await expect(runOf(page, 569)).toBeVisible();
    await listed(page, "organizer-2").click();
    await expect(page).toHaveURL(SECOND);
    await expect(flow(page)).toContainText("発言 2");
    await expect(chatTab(page, "organizer-1")).toHaveCount(0);
    await expect(runOf(page, 569)).toBeVisible();
    await expect(host(page, "run").locator('[data-part="run-session"]')).toHaveText(`セッション: ${NAMES["organizer-1"]}`);
    await layoutTab(page, "run").click();
    await expect(page).toHaveURL(`${FIRST}${RUN}`);
    await expect(flow(page)).toContainText("発言 2");
    // URL が詳細を指したまま、最後の会話のタブを閉じる
    await layoutTab(page, "chat").click({ button: "middle" });
    await expect(layoutTab(page, "chat")).toHaveCount(0);
    await expect(runOf(page, 569)).toBeVisible();
    await expect(page).toHaveURL(`${FIRST}${RUN}`);
    await expect(page.locator("#main")).toHaveCount(1);
    // 詳細も閉じると、残るものが無いので一覧へ移る
    await layoutTab(page, "run").locator(".dv-default-tab-action").click();
    await expect(layoutTab(page, "run")).toHaveCount(0);
    await expect(page).toHaveURL("/");
  });

  test("承認待ちの詳細を開いても実行の詳細と入れ替わらず、実行を替えても承認待ちの詳細は残る", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    await openRun(page, 569);
    await expect(runTab(page, 569)).toHaveAttribute("data-preview", "true");
    await bell(page).click();
    await waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link").click();
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();
    await expect(runOf(page, 569)).toBeVisible();
    await expect(layoutTab(page, "run")).toHaveText(["#569 請求の一覧"]);
    await layoutTab(page, "progress").click();
    await openRun(page, 570);
    await expect(layoutTab(page, "run")).toHaveText(["#570 請求の締め"]);
    await expect(layoutTab(page, "waiting")).toHaveText([MERGE_TITLE]);
    await expect(host(page, "waiting").locator("[data-material]")).toBeVisible();
  });

  test("実行の詳細を開いても、同じセッションのキューを 2 度読まない", async ({ page }) => {
    const world = twoSessions();
    // 開いた実行を添えて読んだ回数。応答の実行の題に入れ、フロントに届いた回数をタブの題で見る
    const own = () => world.calls.filter((c) => c.name === "session_queues.list" && c.item["session_id"] === CONTAINER && c.item["run"] !== undefined).length;
    const [queued] = (world.replies["session_queues.list"] as { items: { queue: { runs: Row[] } }[] }).items;
    const { queue } = queued!;
    world.replies["session_queues.list"] = (item: Row) =>
      listOf([item["run"] === undefined ? queued! : { ...queued!, queue: { ...queue, runs: queue.runs.map((run) => ({ ...run, title: `読み出し ${own()}` })) } }]);
    const arrived = async () => Number(/読み出し (\d+)$/.exec((await layoutTab(page, "run").textContent()) ?? "")?.[1] ?? 0);
    await page.clock.install();
    await open(page, `${FIRST}?panel=queue`, world);
    await openRun(page, 569);
    await expect(runOf(page, 569)).toBeVisible();
    await expect.poll(arrived).toBeGreaterThanOrEqual(1);
    const before = own();
    // 会話・進捗・詳細の 3 つが見えていても、10 秒の間隔ごとに 1 回だけ読む。
    // 前の読み出しが終わるまで次を読まないので、時計は 1 間隔ずつ、応答がフロントに届いてから進める
    for (const count of [1, 2, 3]) {
      await page.clock.runFor(10_000);
      await expect.poll(arrived).toBeGreaterThanOrEqual(before + count);
    }
    expect(own()).toBeLessThanOrEqual(before + 4);
  });
});

test("英語でも、実行の詳細のタブと、セッションの名前が英語で出る", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 1024, "1024 px 以上の幅だけで見る");
  const world = twoSessions();
  world.replies["users.get"] = { ok: true, item: { ...SELF, locale: "en" } };
  await open(page, `${FIRST}${RUN}`, world);
  await expect(host(page, "run").getByRole("complementary", { name: "Run details: #569 請求の一覧", exact: true })).toBeVisible();
  await expect(host(page, "run").locator('[data-part="run-session"]')).toHaveText(`Session: ${NAMES["organizer-1"]}`);
  await groupOf(page, "run:").locator(".nd-layout-menu > .nd-menu-button").click();
  await expect(page.locator('[data-part="panel-home"]')).toHaveText("Run details opens in Sub pane");
});

// 狭い幅の一覧と詳細（docs/nd-factory/panel-layout-waiting.md の「狭い幅の承認待ち」、#2110）
const bandItems = (page: Page) => page.locator(".nd-band > *").filter({ visible: true });
const backTo = (page: Page, name: string) => page.locator("main").getByRole("link", { name, exact: true });
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth);
// リンクが、見出しと同じ行の左にあるか
async function expectLeftOf(page: Page, name: string, heading: string): Promise<void> {
  const [link, title] = [(await backTo(page, name).boundingBox())!, (await page.locator("main").locator(heading).first().boundingBox())!];
  expect(link.x + link.width).toBeLessThanOrEqual(title.x);
  expect(Math.min(link.y + link.height, title.y + title.height)).toBeGreaterThan(Math.max(link.y, title.y));
}

test.describe("800 px の一覧と詳細", () => {
  test.skip(({ viewport }) => viewport!.width !== 768, "タブレットの幅だけで見る");

  test("一覧と詳細が 2 列に並び、ペインは増えない。動かす項目は無く、開いても 1280 px の出現場所は変わらない", async ({ page }) => {
    const homes = () => page.evaluate(() => (JSON.parse(localStorage.getItem("nd-panel-layout") ?? "{}") as { homes?: object }).homes ?? {});
    const panes = page.locator(".nd-panels .dv-groupview").filter({ visible: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, FIRST);
    await bell(page).click();
    await waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link").click();
    await choose(page, "waiting", "move-to-sub");
    await expect.poll(homes).toEqual({ waiting: "sub" });
    await layoutTab(page, "waiting").locator(".dv-default-tab-action").click();
    await expect(layoutTab(page, "waiting")).toHaveCount(0);

    await page.setViewportSize({ width: 800, height: 800 });
    await expect(panes).toHaveCount(2);
    await waitingRows(page).filter({ hasText: MERGE_TITLE }).getByRole("link").click();
    await expect(detailOf(page)).toBeVisible();
    await expect(waitingRows(page)).toHaveCount(OPEN.length);
    await expect(panes).toHaveCount(2);
    const [list, detail] = [(await page.locator(".nd-side-approvals").boundingBox())!, (await detailOf(page).boundingBox())!];
    expect(detail.x).toBeGreaterThanOrEqual(list.x + list.width - 1);
    expect(await fits(page)).toBe(true);
    // 会話も同じペインのタブ。一覧が見えているので、戻るリンクは出さない
    await expect(groupOf(page, "waiting").locator('[data-layout-tab="chat"]')).toHaveCount(1);
    await expect(backTo(page, "一覧へ戻る")).toHaveCount(0);
    await groupOf(page, "waiting").locator(".nd-layout-menu > .nd-menu-button").click();
    await expect(page.locator('.nd-menu-panel [data-control="close"]').filter({ visible: true })).toHaveCount(1);
    await expect(page.locator('[data-control^="move-to"], [data-part="panel-home"]')).toHaveCount(0);
    await page.keyboard.press("Escape");

    // 実行の詳細も、同じペインのタブになる
    await page.goto(`${FIRST}?panel=queue`);
    await openRun(page, 569);
    await expect(runOf(page, 569)).toBeVisible();
    await expect(panes).toHaveCount(2);
    await expect(backTo(page, "進捗へ戻る")).toHaveCount(0);

    expect(await homes()).toEqual({ waiting: "sub" });
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(groupOf(page, "waiting").locator('[data-layout-tab="progress"]')).toHaveCount(1);
    await expect(groupOf(page, "waiting").locator('[data-layout-tab="chat"]')).toHaveCount(0);
    expect(await homes()).toEqual({ waiting: "sub" });
  });
});

test.describe("390 px の一覧と詳細", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "スマートフォンの幅だけで見る");
  test.use({ viewport: { width: 390, height: 844 } });

  const detail = (page: Page) => page.locator('main [data-part="detail"]');
  const row = (page: Page) => waitingRows(page).filter({ hasText: MERGE_TITLE });

  test("一覧から詳細を開いて答えると、結果を出したまま残り、「一覧へ戻る」で戻ると答えた行が無い。下端の帯は 3 つのまま", async ({ page }) => {
    await open(page, FIRST, answeringWorld());
    await bell(page).click();
    await row(page).getByRole("link").click();
    await expect(row(page)).toHaveCount(1);
    await expect(row(page)).toBeHidden();
    await expect(backTo(page, "一覧へ戻る")).toHaveText("← 一覧");
    await expectLeftOf(page, "一覧へ戻る", '[data-part="detail-head"]');
    await expect(bandItems(page)).toHaveCount(3);
    expect(await smallTargets(page)).toEqual([]);
    expect(await fits(page)).toBe(true);
    const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => v.id)).toEqual([]);

    await detail(page).getByRole("button", { name: "承認", exact: true }).click();
    await expect(page.locator('main [data-part="answered-notice"]')).toContainText("回答済み");
    await expect(detail(page).locator("[data-answered]")).toContainText("acme");
    await expect(page).toHaveURL(new RegExp(`/approvals\\?item=approval%3A${IDS.approval}$`));
    await expect(detail(page)).toBeFocused();
    await backTo(page, "一覧へ戻る").click();
    await expect(page).toHaveURL("/approvals");
    await expect(waitingRows(page)).toHaveCount(OPEN.length - 1);
    await expect(waitingRows(page).first()).toBeVisible();
    await expect(row(page)).toHaveCount(0);
    await expect(bandItems(page)).toHaveCount(3);
  });

  for (const [name, path] of [
    ["承認の URL", `/approvals?item=approval%3A${IDS.approval}`],
    ["会話の承認資料の URL", `${FIRST}?panel=approval&id=${IDS.approval}`],
    ["会話の判断資料の URL", `${FIRST}?panel=question&id=${IDS.question}`],
    ["会話の検証依頼の URL", `${FIRST}?panel=verification&id=${IDS.verification}`],
  ] as const) {
    test(`通知から${name}を直に開いても、「一覧へ戻る」で一覧へ行ける`, async ({ page }) => {
      await open(page, path);
      await expect(backTo(page, "一覧へ戻る")).toHaveText("← 一覧");
      expect(await smallTargets(page)).toEqual([]);
      expect(await fits(page)).toBe(true);
      await backTo(page, "一覧へ戻る").click();
      await expect(page).toHaveURL("/approvals");
      await expect(waitingRows(page)).toHaveCount(OPEN.length);
      await expect(waitingRows(page).first()).toBeVisible();
    });
  }

  test("進捗から実行の詳細を開き、「進捗へ戻る」で進捗へ戻る", async ({ page }) => {
    await open(page, `${FIRST}?panel=queue`);
    const entry = page.locator('main [data-entry="-/#569"]');
    await entry.locator("summary").click();
    await entry.locator('[data-part="row-detail"]').click();
    await expect(page).toHaveURL(`${FIRST}${RUN}`);
    await expect(backTo(page, "進捗へ戻る")).toHaveText("← 進捗");
    await expectLeftOf(page, "進捗へ戻る", '[data-part="run-detail"] h3');
    expect(await smallTargets(page)).toEqual([]);
    expect(await fits(page)).toBe(true);
    await backTo(page, "進捗へ戻る").click();
    await expect(page).toHaveURL(`${FIRST}?panel=queue`);
    await expect(entry).toBeVisible();
  });

  test("英語でも、一覧と進捗へ戻るリンクが英語で出て、幅からはみ出さない", async ({ page }) => {
    const world = twoSessions();
    world.replies["users.get"] = { ok: true, item: { ...SELF, locale: "en" } };
    await open(page, `${FIRST}?panel=approval&id=${IDS.approval}`, world);
    await expect(backTo(page, "Back to the list")).toHaveText("← List");
    expect(await fits(page)).toBe(true);
    await page.goto(`${FIRST}${RUN}`);
    await expect(backTo(page, "Back to progress")).toHaveText("← Progress");
    expect(await fits(page)).toBe(true);
  });
});

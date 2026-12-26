import { readFileSync } from "node:fs";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, type Page, test } from "@playwright/test";
import { type FakeWorkspace, serveEditorRelay, sha256 } from "./support/editor-relay.ts";
import { type LocalWorld, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { layoutTab, materialPanel, showChat } from "./support/panel.ts";

// ファイルのタブ（#682・#1738・#2678。docs/nd-factory/editor-tabs.md）。
// 開いたファイル 1 つがメインペインのタブ 1 つになること・会話と判断資料の根拠と承認資料の差分のファイルの名前からその行を開くこと・
// モックの 6 つの場面（開いて編集する・ファイルの中を探す・AI が同じファイルを変えた・差分を見て選ぶ・AI が作業中・停止中）が
// どの幅（phone・tablet・desktop の project）でもライトとダークで動き、はみ出さないこと・AI が変えたファイルを黙って上書きしないこと・
// 配色のトークンで色が変わること・開くファイルと行と接続チケットがページの URL に入らないことを見る。
// 中継は偽にし（support/editor-relay.ts）、nd ランタイムの側として鍵を交わし、作り物の作業場所でファイルの操作に答える

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e682";
const SESSION = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
const RELAY_URL = "wss://relay.example.com/acme-test-ws";
// もう 1 つのセッション。エディターの中継も作業場所も別にする
const OTHER_SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e683";
const OTHER = { container_id: OTHER_SES, session_id: "claude-2" };
const OTHER_SESSION = `/m/${MACHINE}/c/${OTHER_SES}/sessions/claude-2`;
const OTHER_RELAY_URL = "wss://relay.example.com/acme-other-ws";
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const EDITOR_ID = "edt_01935b4e-7c2a-7d10-8f3e-00000000ed82";
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map(({ item }) => item);
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const place = { machine_id: MACHINE, container_id: SES, repository: "acme/web" };
// 判断資料（根拠に src/env.ts:10-12）と、設計の承認資料（差分に docs/design.md。Issue は acme/web#12）
const ASK: Row = { ...DETAILS.find((item) => item["gate"] === "ask")!, place };
const DESIGN: Row = { ...DETAILS.find((item) => item["gate"] === "design")!, place };
const rowOf = (detail: Row): Row => ({ ...ROWS.find((row) => row["approval_id"] === detail["approval_id"])!, place, state: "waiting" });

const INPUT = { questions: [{ question: "請求書の一覧の並び順は", header: "並び順", multiSelect: false, options: [{ label: "新しい順", description: "src/invoice/list.ts:42 の今の実装に合わせる" }, { label: "古い順" }] }] };
const QUESTION = `${localQuestionDigest(localQuestionsOf(INPUT))}-1767000000000`;
const asked = JSON.stringify({
  type: "assistant",
  uuid: "a-1",
  timestamp: "2026-01-02T00:00:01.000Z",
  message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: "並び順が食い違っています。" }, { type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: INPUT }] },
});

const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!;
// コンテナのプロジェクトは、枠が読むプロジェクトの一覧にあるもの（無いプロジェクトのコンテナは、チームで絞ると外れる）
const containerOf = (state: string, session_id = SES) => ({
  machine_id: MACHINE, session_id, project_id: PROJECTS.items[0]!["project_id"], repository: "acme/web", branch: "main", name: null, state, step: null, problem: null,
  unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000),
});

// 作り物の作業場所。42 行目に並び順の行がある
const LIST = Array.from({ length: 60 }, (_, i) => (i === 0 ? "export function sortInvoices(rows: Invoice[]) {" : i === 41 ? '  return rows.sort(byNewest); // "newest"' : `  // line ${i + 1}`)).join("\n");
const FILES = { "src/invoice/list.ts": LIST, "src/env.ts": Array.from({ length: 20 }, (_, i) => `export const VALUE_${i + 1} = ${i + 1};`).join("\n"), "docs/design.md": "# 設計\n\n本文" };
const OTHER_LIST = Array.from({ length: 20 }, (_, i) => `  // other line ${i + 1}`).join("\n");
const LINE_42 = '  return rows.sort(byNewest); // "newest"';

type Opening = { readonly sessionState?: string; readonly containerState?: string; readonly path?: string; readonly design?: Row; readonly subFiles?: Record<string, string>; readonly talkRepository?: string };

// もう 1 つの会話には、同じファイルの別の行を指す質問を置く
const otherAsked = asked.replaceAll("list.ts:42", "list.ts:7").replace("a-1", "b-1");

async function open(page: Page, { sessionState = "waiting", containerState = "running", path = SESSION, design = DESIGN, subFiles, talkRepository = "acme/web-app" }: Opening = {}): Promise<{ world: LocalWorld; files: FakeWorkspace; otherFiles: FakeWorkspace }> {
  const world = newWorld({
    session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", open_questions: [QUESTION], state: { kind: sessionState, at: ago(0), since: ago(5) }, status: { schema: 1, workspace: { repository: talkRepository, commit: "4e1c9a7" } } }),
    others: [sessionRow({ ...OTHER, name: "beta-organizer", place: { name: "dev" }, open_questions: [QUESTION], state: { kind: "waiting", at: ago(0), since: ago(5) }, status: { schema: 1, workspace: { repository: "acme/web-app", commit: "4e1c9a7" } } })],
    machine: { ...newWorld().machine, free_memory_bytes: 8 * 1024 ** 3 },
    replies: {
      "session_containers.list": listOf([containerOf(containerState), containerOf("running", OTHER_SES)]),
      "projects.list": PROJECTS,
      "approvals.list": listOf([rowOf(ASK), rowOf(design)]),
      "approvals.get": (item: Row) => ({ ok: true, item: item["approval_id"] === ASK["approval_id"] ? ASK : design }),
      "local_inputs.list": listOf([]),
      "session_queues.list": listOf([]),
      "session_editors.open": (item: Row) => ({ ok: true, item: { editor_id: EDITOR_ID, session_id: item["session_id"], relay_url: item["session_id"] === OTHER_SES ? OTHER_RELAY_URL : RELAY_URL, ticket: TICKET, ticket_expires_at: ago(-60) } }),
      "session_editors.close": { ok: true, item: { editor_id: EDITOR_ID } },
      "session_editors.extend": { ok: true, item: { editor_id: EDITOR_ID, link_expires_at: ago(-900) } },
    },
  });
  pushLines(world, [asked]);
  const other = newWorld();
  pushLines(other, [otherAsked]);
  world.chunksOf[OTHER.session_id] = other.chunks;
  // 枠の一覧が読むほかの操作（チーム・リポジトリなど）は、契約の見本を返す
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  const files = await serveEditorRelay(page, RELAY_URL, { ...FILES, ...subFiles }, undefined, subFiles === undefined ? [] : [{ repo: "acme/ui", cloned: true }]);
  const otherFiles = await serveEditorRelay(page, OTHER_RELAY_URL, { "src/invoice/list.ts": OTHER_LIST });
  await signIn(page, path);
  // 資料の URL では、会話は同じペインの資料のタブの後ろに隠れている
  if (path !== SESSION) return { world, files, otherFiles };
  await expect(page.locator(".nd-question-card")).toContainText("src/invoice/list.ts:42");
  // セッションのコンテナを読んで、エディターを開けると決まるまで待つ（見出しのボタンはスマートフォンの幅では出さない）
  if (page.viewportSize()!.width >= 640) await expect(editorButton(page)).toBeVisible();
  return { world, files, otherFiles };
}

const editorButton = (page: Page) => page.locator('button[data-part="editor-open"]');
const panel = (page: Page) => page.getByRole("complementary", { name: "エディター" });
const code = (page: Page) => panel(page).locator('[data-part="editor-code"] .cm-content');
const stateText = (page: Page) => panel(page).locator('[data-part="editor-state"]');
const opens = (world: LocalWorld) => world.calls.filter((call) => call.name === "session_editors.open").length;
const reads = (files: FakeWorkspace) => files.requests.filter((request) => request.op === "read").map((request) => request.path);
const writes = (files: FakeWorkspace) => files.requests.filter((request) => request.op === "write");
const listButton = (page: Page) => page.locator(".nd-question-card").getByRole("button", { name: "src/invoice/list.ts:42" });
const isPhone = (page: Page) => page.viewportSize()!.width < 640;

/** 開いているファイルの名前を出す所。パネルの配置ではペインのタブ、スマートフォンの幅では題の行 */
const fileTabs = (page: Page) => (isPhone(page) ? page.locator(".nd-editor-title") : layoutTab(page, "editor"));
const listTab = (page: Page) => fileTabs(page).filter({ hasText: "list.ts" });
const tree = (page: Page) => page.getByRole("tree", { name: "作業場所のファイル" });
/** もう 1 つのセッションのファイルのタブと、そのタブのあるペイン。同じ名前のファイルが並ぶと、タブにセッションの名前を添える */
const tabIn = (page: Page, isOther: boolean) => layoutTab(page, "editor").filter(isOther ? { hasText: "beta-organizer" } : { hasNotText: "beta-organizer" });
const paneIn = (page: Page, isOther: boolean) => page.locator(".nd-panels .dv-groupview").filter({ has: page.locator('[data-layout-tab="editor"]').filter(isOther ? { hasText: "beta-organizer" } : { hasNotText: "beta-organizer" }) });
const closeDialog = (page: Page) => page.getByRole("dialog", { name: "「list.ts」に保存していない変更があります" });
/** ファイルのタブの閉じるボタンを押す */
const closeList = (page: Page) => (isPhone(page) ? panel(page).getByRole("button", { name: "list.ts を閉じる" }) : listTab(page).locator(".dv-default-tab-action")).click();
/** 最後のファイルを閉じた後に、会話からもう一度開く。スマートフォンの幅では作業場所のページに替わっている */
async function reopenList(page: Page): Promise<void> {
  if (isPhone(page)) {
    await expect(tree(page)).toBeVisible();
    await page.goBack();
  }
  await openList(page);
}

/** 会話のファイルの名前から、その行を開く */
async function openList(page: Page): Promise<void> {
  await listButton(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(code(page)).toContainText(LINE_42);
}

/** エディターを最大化するだけのボタンは出さない（ペインの最大化は、どのパネルにもある「⋯」で行う） */
async function expectNoWideButtons(page: Page): Promise<void> {
  for (const name of ["広げる", "戻す"]) await expect(panel(page).getByRole("button", { name, exact: true })).toHaveCount(0);
}

/** 保存する。広い幅は Ctrl S、スマートフォンの幅は下の「保存」 */
async function save(page: Page): Promise<void> {
  if (isPhone(page)) await panel(page).getByRole("button", { name: "保存", exact: true }).click();
  else {
    await code(page).focus();
    await page.keyboard.press("Control+s");
  }
}

/** 本文の末尾に打つ */
async function typeAtEnd(page: Page, text: string): Promise<void> {
  await code(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
}

/** そのセッションの会話のタブ */
const chatTab = (page: Page, container: string) => page.locator(`.nd-panels .dv-tab:has([data-layout-tab="chat"][data-layout-panel*="${container}"])`);

/** セッションの一覧から、もう 1 つのセッションの会話を開く */
async function openOther(page: Page): Promise<void> {
  await page.locator(`.nd-sessions [data-local-session="${OTHER.session_id}"]`).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`${OTHER_SESSION}$`));
  await expect(page.locator(".nd-question-card")).toContainText("src/invoice/list.ts:7");
}

/** そのセッションのエディターを 1 度だけ開き、閉じず、中継へつなぎ直していない */
function expectSameLink(world: LocalWorld, files: FakeWorkspace, session: string): void {
  const sessionsOf = (name: string) => world.calls.filter((call) => call.name === name && call.item["session_id"] === session).length;
  expect([sessionsOf("session_editors.open"), sessionsOf("session_editors.close"), files.connections()]).toEqual([1, 0, 1]);
}

/** 開くファイルと行・接続チケットが、ページの URL と、どの枠の URL にも入っていない */
function expectNothingInUrls(page: Page, words: readonly string[]): void {
  for (const url of [page.url(), ...page.frames().map((frame) => frame.url())]) for (const word of [TICKET, ...words]) expect(url, url).not.toContain(word);
}

/** パネルとその中身が、ページの幅とパネルの外へはみ出さない。本文・差分は、自分の枠の中で送る */
async function expectInside(page: Page): Promise<void> {
  const faults = await page.evaluate(() => {
    const out: string[] = [];
    const root = document.querySelector('[data-part="editor"]');
    if (root === null) return ["パネルが無い"];
    const box = root.getBoundingClientRect();
    if (document.documentElement.scrollWidth > innerWidth) out.push(`ページの横幅 ${document.documentElement.scrollWidth} > ${innerWidth}`);
    if (box.right > innerWidth + 1 || box.left < -1) out.push(`パネル ${box.left}..${box.right}`);
    for (const e of root.querySelectorAll<HTMLElement>("*")) {
      if (e.parentElement?.closest(".cm-scroller, .nd-editor-merge-body") || !e.checkVisibility()) continue;
      const one = e.getBoundingClientRect();
      if (one.width <= 1 || one.height <= 1) continue;
      if (one.right > box.right + 1 || one.left < box.left - 1) out.push(`${e.tagName}.${e.className} ${(e.textContent ?? "").slice(0, 20)}`);
    }
    return out;
  });
  expect(faults).toEqual([]);
}

/** トークンの変数の、今の配色での色（rgb の形） */
const tokenColor = (page: Page, name: string) =>
  page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);

/** 本文の色（地の色と、42 行目のキーワードの return の色） */
const editorColors = (page: Page) =>
  page.evaluate(() => {
    const editor = document.querySelector('[data-part="editor-code"] .cm-editor')!;
    const keyword = [...editor.querySelectorAll(".cm-line span")].find((span) => span.textContent === "return");
    if (keyword === undefined) return { ground: getComputedStyle(editor).backgroundColor, keyword: `色分けが無い ${editor.querySelector(".cm-line")?.innerHTML ?? ""}` };
    return { ground: getComputedStyle(editor).backgroundColor, keyword: getComputedStyle(keyword).color };
  });

test.describe("4 つのペインを並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "1024 px 以上で見る");

  test("開いているファイルが無いとき、見出しの「エディター」も ?panel=editor も、空のエディターを出さずに作業場所のツリーを出す。ファイルがあれば最後に見たファイルのタブへ移る", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, { path: `${SESSION}?panel=editor` });
    await expect(tree(page)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${SESSION}$`));
    await expect(layoutTab(page, "editor")).toHaveCount(0);
    await page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "セッション", exact: true }).click();
    await expect(tree(page)).toHaveCount(0);
    await editorButton(page).click();
    await expect(tree(page)).toBeVisible();
    await expect(layoutTab(page, "editor")).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${SESSION}$`));

    await tree(page).locator('[data-file="docs"]').click();
    await tree(page).locator('[data-file="docs/design.md"]').dblclick();
    await expect(code(page)).toContainText("# 設計");
    await showChat(page);
    await openList(page);
    await fileTabs(page).filter({ hasText: "design.md" }).click();
    await expect(code(page)).toContainText("# 設計");
    await showChat(page);
    await expect(panel(page)).toBeHidden();
    await editorButton(page).click();
    await expect(code(page)).toContainText("# 設計");
    await expect(page).toHaveURL(/\?panel=editor$/);

    // エディターのオリジンの枠は開かず、パネルのタブのすぐ下から本文が始まる
    await expect(panel(page).locator("iframe")).toHaveCount(0);
    await expectNoWideButtons(page);
    const [aside, body] = [(await panel(page).boundingBox())!, (await panel(page).locator('[data-part="editor"]').boundingBox())!];
    expect(Math.round(body.y)).toBe(Math.round(aside.y));
    expectNothingInUrls(page, ["design.md", "list.ts"]);
  });

  test("会話のタブを閉じても、ファイルのタブと書きかけは残り、そのまま保存できる", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { world, files } = await open(page);
    await openList(page);
    await typeAtEnd(page, "// 書きかけ");
    await chatTab(page, SES).locator(".dv-default-tab-action").click({ force: true });
    await expect(layoutTab(page, "chat")).toHaveCount(0);
    await expect(listTab(page)).toContainText("●");
    await expect(code(page)).toContainText("// 書きかけ");
    await save(page);
    await expect(stateText(page)).toHaveText("保存済み");
    expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST}// 書きかけ`);
    expectSameLink(world, files, SES);
  });

  test("読み直すとファイルのタブは戻らず、会話のタブは戻る。端末に覚えた配置に、ファイルの名前も場所も入らない", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page);
    await openList(page);
    const stored = () => page.evaluate(() => JSON.stringify({ ...localStorage }));
    await expect.poll(stored).toContain("claude-1");
    const kept = await stored();
    for (const word of ["list.ts", "invoice", "editor:"]) expect(kept).not.toContain(word);
    await page.reload();
    await expect(chatTab(page, SES)).toHaveCount(1);
    await expect(tree(page)).toBeVisible();
    await expect(layoutTab(page, "editor")).toHaveCount(0);
  });

  test("セッションを削除すると、書きかけがあっても聞かずにファイルのタブを外す", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { world } = await open(page);
    await openList(page);
    await typeAtEnd(page, "// 書きかけ");
    world.replies["session_containers.list"] = listOf([containerOf("running", OTHER_SES)]);
    await expect(layoutTab(page, "editor")).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("ファイルのタブは、会話と同じメインペインに開き、サブペインへ動かしても書きかけを失わず、閉じて開き直すとサブペインに開く", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { world } = await open(page);
    await openList(page);
    const pane = (kind: string) => page.locator(`.nd-panels .dv-groupview:has([data-layout-tab="${kind}"])`);
    await expect(pane("editor").locator('[data-layout-tab="chat"]')).toHaveCount(1);
    await typeAtEnd(page, "// 書きかけ");
    await pane("editor").locator(".nd-layout-menu > .nd-menu-button").click();
    await pane("editor").locator('[data-control="move-to-sub"]').click();
    await expect(pane("editor").locator('[data-layout-tab="chat"]')).toHaveCount(0);
    const [side, sub] = [(await pane("side").boundingBox())!, (await pane("editor").boundingBox())!];
    expect([sub.y, sub.height]).toEqual([side.y, side.height]);
    expect(Math.round(sub.x + sub.width)).toBe(1440);
    await expect(code(page)).toContainText("// 書きかけ");
    expect(opens(world)).toBe(1);
    await pane("editor").locator('.dv-tab:has([data-layout-tab="editor"]) .dv-default-tab-action').click();
    await closeDialog(page).getByRole("button", { name: "保存せずに閉じる" }).click();
    await expect(pane("editor")).toHaveCount(0);
    await openList(page);
    await expect(pane("editor").locator('[data-layout-tab="chat"]')).toHaveCount(0);
    expect(Math.round((await pane("editor").boundingBox())!.x)).toBe(Math.round(sub.x));
  });

  test("ファイルのタブを開いて会話が隠れていても、作業中になったことが届く", async ({ page }) => {
    const { world, files } = await open(page);
    await openList(page);
    await expect(page.locator(".nd-local-main")).toBeHidden();
    await expect(panel(page).locator('[data-part="editor-readonly"]')).toHaveCount(0);
    world.session = { ...world.session, state: { kind: "working", at: ago(0), since: ago(5) } };
    await expect(panel(page).locator('[data-part="editor-readonly"]')).toBeVisible({ timeout: 15_000 });
    expectSameLink(world, files, SES);
  });

  test("2 つのセッションの同じ名前のファイルを同時に開くと、タブにセッションの名前を添え、それぞれ開いたセッションのファイルを読み書きする", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { world, files, otherFiles } = await open(page);
    await openList(page);
    await expect(listTab(page).locator('[data-part="file-label"]')).toHaveText("list.ts");

    // もう 1 つのセッションのファイルを開き、サブペインへ動かして、2 つを並べる
    await showChat(page);
    await openOther(page);
    await page.locator(".nd-question-card").getByRole("button", { name: "src/invoice/list.ts:7" }).click();
    await expect(tabIn(page, true).locator('[data-part="file-label"]')).toHaveText("list.ts beta-organizer");
    await expect(layoutTab(page, "editor")).toHaveCount(2);
    await paneIn(page, true).locator(".nd-layout-menu > .nd-menu-button").click();
    await page.locator('[data-control="move-to-sub"]').click();
    await tabIn(page, false).click();
    await expect(page).toHaveURL(new RegExp(`${SESSION}\\?panel=editor$`));
    await expect(panel(page)).toHaveCount(2);
    const [mine, others] = [paneIn(page, false), paneIn(page, true)];
    await expect(mine.locator(".cm-content")).toContainText(LINE_42);
    await expect(others.locator(".cm-activeLine")).toHaveText("  // other line 7");

    // 片方を保存しても、もう片方のセッションには書かない
    await others.locator(".cm-content").click();
    await expect(page).toHaveURL(new RegExp(`${OTHER_SESSION}\\?panel=editor$`));
    await page.keyboard.press("Control+End");
    await page.keyboard.type("// 追記");
    await page.keyboard.press("Control+s");
    await expect(others.locator('[data-part="editor-state"]')).toHaveText("保存済み");
    expect(otherFiles.files.get("src/invoice/list.ts")).toBe(`${OTHER_LIST}// 追記`);
    expect(writes(files)).toEqual([]);
    expectSameLink(world, files, SES);
    expectSameLink(world, otherFiles, OTHER_SES);

    // 片方を閉じても、もう片方は残る
    await tabIn(page, true).locator(".dv-default-tab-action").click();
    await expect(layoutTab(page, "editor")).toHaveCount(1);
    await expect(mine.locator(".cm-content")).toContainText(LINE_42);
    expectSameLink(world, files, SES);
  });

  test("別のタブと別のセッションの会話へ移って戻っても、サブペインへ動かしても、書きかけを保ち、接続を張り直さない", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { world, files } = await open(page);
    await openList(page);
    await typeAtEnd(page, "// 書きかけ");
    await showChat(page);
    await expect(panel(page)).toBeHidden();
    await openOther(page);
    await listTab(page).click();
    await expect(page).toHaveURL(new RegExp(`${SESSION}\\?panel=editor$`));
    await expect(code(page)).toContainText("// 書きかけ");
    await paneIn(page, false).locator(".nd-layout-menu > .nd-menu-button").click();
    await page.locator('[data-control="move-to-sub"]').click();
    await expect(paneIn(page, false).locator('[data-layout-tab="chat"]')).toHaveCount(0);
    await expect(code(page)).toContainText("// 書きかけ");
    // 今の接続で、そのまま保存できる
    await save(page);
    await expect(stateText(page)).toHaveText("保存済み");
    expect(writes(files)).toHaveLength(1);
    expectSameLink(world, files, SES);
  });

  test("窓の幅が 1024 px か 640 px を跨いでも、書きかけが残り、そのまま保存できる", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { files } = await open(page);
    await openList(page);
    await typeAtEnd(page, "// 書きかけ");
    for (const width of [1000, 600, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(code(page)).toContainText("// 書きかけ");
      await expect(listTab(page)).toContainText("●");
    }
    await expect(async () => {
      await save(page);
      await expect(stateText(page)).toHaveText("保存済み", { timeout: 1000 });
    }).toPass();
    expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST}// 書きかけ`);
  });

  test("パネルを開いている間は 10 分ごとに接続の期限を延ばし、開き直さない。セッションの一覧を読み直しても、中継へつなぎ直さない", async ({ page }) => {
    await page.clock.install();
    const { world, files } = await open(page);
    const extends_ = () => world.calls.filter((call) => call.name === "session_editors.extend");
    await openList(page);
    await expect.poll(() => opens(world)).toBe(1);
    await page.clock.runFor("09:59");
    expect(extends_()).toEqual([]);
    await page.clock.runFor("00:01");
    await expect.poll(() => extends_().map((call) => call.item)).toEqual([{ machine_id: MACHINE, session_id: SES, editor_id: EDITOR_ID }]);
    await page.clock.runFor("10:00");
    await expect.poll(() => extends_().length).toBe(2);
    expect(world.calls.filter((call) => call.name === "session_containers.list").length).toBeGreaterThan(1);
    expect(opens(world)).toBe(1);
    expect(files.connections()).toBe(1);
  });

  test("会話のファイル名:行からパネルでその行を開き、開いていれば開き直さずに移る。GitHub へのリンクは会話に残す", async ({ page }) => {
    const { world, files } = await open(page);
    const card = page.locator(".nd-question-card");
    await expect(card.getByRole("button", { name: "GitHub" })).toBeVisible();
    await openList(page);
    // カーソルは 42 行目にあり、その行が見えている
    await expect(panel(page).locator(".nd-editor-cursor")).toHaveText("42:1");
    await expect(panel(page).locator(".cm-activeLine")).toHaveText(LINE_42);
    await expect(listTab(page)).toHaveClass(/dv-active-tab/);
    expect(reads(files)).toEqual(["src/invoice/list.ts"]);
    await showChat(page);
    await listButton(page).click();
    await expect(panel(page).locator(".nd-editor-cursor")).toHaveText("42:1");
    // 開いているファイルは読み直さない
    expect(reads(files)).toEqual(["src/invoice/list.ts"]);
    await expect.poll(() => files.requests.filter((request) => request.op === "watch")).toContainEqual({ op: "watch", paths: ["src/invoice/list.ts"] });
    expect(opens(world)).toBe(1);
    expectNothingInUrls(page, ["invoice", "list.ts"]);
    // GitHub へのリンクは、今までどおり確かめてから開く
    await showChat(page);
    await card.getByRole("button", { name: "GitHub" }).click();
    await expect(page.getByRole("dialog")).toContainText("https://github.com/acme/web-app/blob/4e1c9a7/src/invoice/list.ts#L42");
  });

  test("判断資料の根拠のファイルの名前から、パネルでその行を開く", async ({ page }) => {
    const { files } = await open(page, { path: `${SESSION}?panel=question&id=${String(ASK["approval_id"])}&tab=evidence` });
    await materialPanel(page, "判断資料").getByRole("button", { name: "src/env.ts:10-12" }).click();
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).locator(".cm-activeLine")).toHaveText("export const VALUE_10 = 10;");
    expect(reads(files)).toEqual(["src/env.ts"]);
    expectNothingInUrls(page, ["env.ts"]);
  });

  test("承認資料の差分のファイルの名前から、実行の Issue の作業場所を求めて開き、メインの作業場所を開いたら差分の版と違いうることを出す", async ({ page }) => {
    const { files } = await open(page, { path: `${SESSION}?panel=approval&id=${String(DESIGN["approval_id"])}` });
    const material = materialPanel(page, "承認資料");
    await material.getByRole("button", { name: /^差分/ }).click();
    await material.getByRole("button", { name: "+++ b/docs/design.md" }).click();
    await expect(panel(page)).toBeVisible();
    await expect(code(page)).toContainText("本文");
    expect(reads(files)).toEqual([".worktrees/run/12/docs/design.md", "docs/design.md"]);
    await expect(panel(page).locator('[data-part="editor-note"]')).toContainText("差分のバージョンと違う");
    expectNothingInUrls(page, ["design.md"]);
  });

  test("サブリポジトリで動く会話のファイル名:行から、そのリポジトリのファイルを開き、主リポジトリの同じ名前のファイルは開かない", async ({ page }) => {
    const { files } = await open(page, { talkRepository: "acme/ui", subFiles: { "/acme/ui/src/invoice/list.ts": OTHER_LIST } });
    await listButton(page).click();
    await expect(code(page)).toContainText("// other line 1");
    expect(reads(files)).toEqual(["/acme/ui/src/invoice/list.ts"]);
    await expect(panel(page).locator(".nd-editor-path")).toHaveText("acme/ui: src/invoice/list.ts");
  });

  test("サブリポジトリの実行の承認資料の差分のファイルの名前から、その実行のリポジトリのファイルを開き、主リポジトリの同じ名前のファイルは開かない", async ({ page }) => {
    const design = { ...DESIGN, issues: ["acme/ui#12"], pull_request: null };
    const { files } = await open(page, { path: `${SESSION}?panel=approval&id=${String(DESIGN["approval_id"])}`, design, subFiles: { "/acme/ui/.worktrees/run/12/docs/design.md": "# ui の設計" } });
    const material = materialPanel(page, "承認資料");
    await material.getByRole("button", { name: /^差分/ }).click();
    await material.getByRole("button", { name: "+++ b/docs/design.md" }).click();
    await expect(code(page)).toContainText("# ui の設計");
    expect(reads(files)).toEqual(["/acme/ui/.worktrees/run/12/docs/design.md"]);
    await expect(panel(page).locator(".nd-editor-path")).toHaveText("acme/ui: .worktrees/run/12/docs/design.md");
  });
});

test.describe("会話と同じ組のタブで開く幅", () => {
  test.skip(({ viewport }) => viewport!.width < 640 || viewport!.width >= 1024, "640 px 以上 1024 px 未満で見る");

  test("会話と同じ組のタブで開いて会話を隠し、「広げる」も「戻す」も出さない", async ({ page }) => {
    await open(page);
    await openList(page);
    await expect(page.locator(".nd-local-main")).toBeHidden();
    await expectNoWideButtons(page);
  });
});

test.describe("スマートフォンの幅", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "640 px 未満で見る");

  test("見出しのボタンは出さず、ファイルの名前でパネルを開き、本文と下の「保存」だけを出す", async ({ page }) => {
    const { world } = await open(page);
    await expect(editorButton(page)).toHaveCount(0);
    await openList(page);
    await expect(panel(page).getByRole("button", { name: "保存", exact: true })).toBeVisible();
    await expect(panel(page).locator(".nd-editor-cursor")).toBeHidden();
    expect(opens(world)).toBe(1);
  });

  test("開いているファイルが無い ?panel=editor は、空のエディターを出さずに、そのセッションの作業場所のページへ移る", async ({ page }) => {
    await open(page, { path: `${SESSION}?panel=editor` });
    await expect(tree(page)).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
  });

  test("390 px で、会話の中のファイルの名前から開いて閉じると、フォーカスがその名前へ戻る（#2656）", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    await openList(page);
    await expect(page.locator("main .nd-chat-flow")).toBeHidden();
    await panel(page).getByRole("button", { name: "戻る", exact: true }).click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page.locator("main .nd-chat-flow [data-editor-open]:focus")).toHaveCount(1);
  });
});

test.describe("ファイルのタブを閉じる", () => {
  test("変更の無いタブは聞かずに閉じる。変更があれば聞き、「やめる」は書きかけを残し、「保存せずに閉じる」は書かずに、「保存して閉じる」は書いてから閉じる", async ({ page }) => {
    const { files } = await open(page);
    await openList(page);
    await closeList(page);
    await expect(listTab(page)).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);

    await reopenList(page);
    await typeAtEnd(page, " // 書きかけ");
    await closeList(page);
    // 開いたときのフォーカスは、失うものの無い「やめる」にある
    await expect(closeDialog(page).getByRole("button", { name: "やめる" })).toBeFocused();
    await expect(closeDialog(page).getByRole("button")).toHaveText(["やめる", "保存せずに閉じる", "保存して閉じる"]);
    await closeDialog(page).getByRole("button", { name: "やめる" }).click();
    await expect(closeDialog(page)).toHaveCount(0);
    await expect(code(page)).toContainText("// 書きかけ");

    await closeList(page);
    await closeDialog(page).getByRole("button", { name: "保存せずに閉じる" }).click();
    await expect(listTab(page)).toHaveCount(0);
    expect(writes(files)).toEqual([]);

    await reopenList(page);
    await expect(code(page)).not.toContainText("// 書きかけ");
    await typeAtEnd(page, " // 追記");
    await closeList(page);
    await closeDialog(page).getByRole("button", { name: "保存して閉じる" }).click();
    await expect(listTab(page)).toHaveCount(0);
    expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST} // 追記`);
  });

  test("保存に失敗したら閉じず、書きかけと知らせを残す", async ({ page }) => {
    const { files } = await open(page);
    await openList(page);
    await typeAtEnd(page, " // 書きかけ");
    files.dropNextWriteReply();
    await closeList(page);
    await closeDialog(page).getByRole("button", { name: "保存して閉じる" }).click();
    await expect(panel(page).locator('[data-part="editor-note"]')).toContainText("保存できませんでした");
    await expect(listTab(page)).toContainText("●");
    await expect(code(page)).toContainText("// 書きかけ");
  });

  test("AI が先に変えたか作業中で保存できない間は、「保存して閉じる」を押せず、理由を出す", async ({ page }) => {
    const { world, files } = await open(page);
    await openList(page);
    await typeAtEnd(page, " // 書きかけ");
    await files.change("src/invoice/list.ts", `${LIST}\n// AI の変更`);
    await expect(panel(page).getByRole("alert")).toBeVisible();
    await closeList(page);
    const saveAndClose = closeDialog(page).getByRole("button", { name: "保存して閉じる" });
    await expect(saveAndClose).toBeDisabled();
    await expect(closeDialog(page).getByRole("status")).toContainText("AI が先にこのファイルを変更した");
    // 出している間に作業中になっても、理由が替わる
    world.session = { ...world.session, state: { kind: "working", at: ago(0), since: ago(5) } };
    await expect(closeDialog(page).getByRole("status")).toContainText("Claude が作業中", { timeout: 15_000 });
    await expect(saveAndClose).toBeDisabled();
    await closeDialog(page).getByRole("button", { name: "やめる" }).click();
    await expect(code(page)).toContainText("// 書きかけ");
    expect(writes(files)).toEqual([]);
  });

  test("セッションが停止しただけなら、タブと書きかけを残して「再開」を出し、動き出したらそのまま保存できる", async ({ page }) => {
    const { world, files } = await open(page);
    await openList(page);
    await typeAtEnd(page, " // 書きかけ");
    const containers = (state: string) => void (world.replies["session_containers.list"] = listOf([containerOf(state), containerOf("running", OTHER_SES)]));
    containers("stopped");
    await expect(panel(page).locator('[data-editor-block="stopped"]').getByRole("button", { name: "再開" })).toBeVisible({ timeout: 15_000 });
    await expect(listTab(page)).toContainText("●");
    await expect(code(page)).toContainText("// 書きかけ");
    containers("running");
    await expect(panel(page).locator("[data-editor-block]")).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => files.connections()).toBe(2);
    await expect.poll(() => files.requests.filter(({ op }) => op === "watch").length).toBe(2);
    await save(page);
    await expect(stateText(page)).toHaveText("保存済み");
    expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST} // 書きかけ`);
  });
});

// モックの 6 つの場面（docs/nd-factory/mock/editor/）。どの幅の project でも、ライトとダークで流す
for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`モックの場面（${colorScheme}）`, () => {
    test.beforeEach(async ({ page }) => {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    });

    test("開いて編集する: 打つと保存していない変更になり、保存すると読んだときの要約値を添えて書き、保存済みに戻る", async ({ page }) => {
      const { files } = await open(page);
      await openList(page);
      await expect(stateText(page)).toHaveText("保存済み");
      await typeAtEnd(page, " // 追記");
      await expect(stateText(page)).toHaveText("保存していない変更");
      await expect(listTab(page)).toContainText("●");
      await expect(listTab(page)).toContainText("保存していない変更");
      await expectInside(page);
      await save(page);
      await expect(stateText(page)).toHaveText("保存済み");
      expect(writes(files)).toEqual([{ op: "write", path: "src/invoice/list.ts", content: `${LIST} // 追記`, base: sha256(LIST) }]);
      await expect(listTab(page)).not.toContainText("●");
      expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST} // 追記`);
      await expectInside(page);
    });

    test("ファイルの中を探す: Ctrl F で本文の中の検索を開き、当たった所に印を付ける", async ({ page }) => {
      await open(page);
      await openList(page);
      await code(page).click();
      await page.keyboard.press("Control+f");
      const field = panel(page).locator(".cm-search input[name=search]");
      await expect(field).toBeFocused();
      await field.pressSequentially("newest");
      await expect(panel(page).locator(".cm-searchMatch").first()).toBeVisible();
      await expectInside(page);
    });

    test("AI が同じファイルを変えた: 書きかけがあれば読み直さず、保存もせずに知らせ、「自分の変更で上書き」で今の版に重ねて書く", async ({ page }) => {
      const { files } = await open(page);
      await openList(page);
      await typeAtEnd(page, " // 自分の変更");
      await expect(stateText(page)).toHaveText("保存していない変更");
      await expect.poll(() => files.requests.some((request) => request.op === "watch")).toBe(true);
      const theirs = `${LIST}\n// AI の変更`;
      await files.change("src/invoice/list.ts", theirs);
      const alert = panel(page).getByRole("alert");
      await expect(alert).toContainText("このファイルを AI が変更しました");
      // 書きかけは残り、AI の変更は黙って上書きされていない
      await expect(code(page)).toContainText("// 自分の変更");
      // 知らせが出ている間は保存しない（スマートフォンの幅の「保存」は押せない）
      if (isPhone(page)) await expect(panel(page).getByRole("button", { name: "保存", exact: true })).toBeDisabled();
      else await save(page);
      expect(writes(files)).toEqual([]);
      expect(files.files.get("src/invoice/list.ts")).toBe(theirs);
      await expectInside(page);
      await alert.getByRole("button", { name: "自分の変更で上書き" }).click();
      await expect(stateText(page)).toHaveText("保存済み");
      expect(writes(files)).toEqual([{ op: "write", path: "src/invoice/list.ts", content: `${LIST} // 自分の変更`, base: sha256(theirs) }]);
    });

    test("保存の答えが届く前に接続が切れた: 失敗を知らせ、つなぎ直した後の保存は、書けていた自分の中身を AI の変更と取り違えずに書く", async ({ page }) => {
      const { files } = await open(page);
      await openList(page);
      await typeAtEnd(page, " // 一");
      files.dropNextWriteReply();
      await save(page);
      await expect(panel(page).locator('[data-part="editor-note"]')).toContainText("保存できませんでした");
      expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST} // 一`);
      // つなぎ直すと、開いているファイルをもう一度見張らせる
      await expect.poll(() => files.requests.filter((request) => request.op === "watch").length).toBe(2);
      await typeAtEnd(page, " // 二");
      await save(page);
      await expect(stateText(page)).toHaveText("保存済み");
      await expect(panel(page).getByRole("alert")).toHaveCount(0);
      await expect(panel(page).locator('[data-part="editor-note"]')).toHaveCount(0);
      expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST} // 一 // 二`);
    });

    test("保存の答えが届く前に接続が切れ、その後に AI が変えた: 上書きせずに知らせる", async ({ page }) => {
      const { files } = await open(page);
      await openList(page);
      await typeAtEnd(page, " // 一");
      files.dropNextWriteReply();
      await save(page);
      await expect.poll(() => files.requests.filter((request) => request.op === "watch").length).toBe(2);
      const theirs = `${LIST} // 一\n// AI の変更`;
      files.files.set("src/invoice/list.ts", theirs);
      await save(page);
      await expect(panel(page).getByRole("alert")).toContainText("このファイルを AI が変更しました");
      expect(files.files.get("src/invoice/list.ts")).toBe(theirs);
    });

    test("差分を見て選ぶ: 保存しようとして AI の変更に当たったら書かずに知らせ、差分で左右を並べ、「AI の方を採る」で AI の変更を読む", async ({ page }) => {
      const { files } = await open(page);
      await openList(page);
      // 知らせが届く前に AI が変えた（見張りの前）。保存は要約値が合わないので書かない
      const theirs = LIST.replace("byNewest", "byOldest");
      files.files.set("src/invoice/list.ts", theirs);
      await typeAtEnd(page, " // 自分の変更");
      await save(page);
      const alert = panel(page).getByRole("alert");
      await expect(alert).toContainText("このファイルを AI が変更しました");
      expect(files.files.get("src/invoice/list.ts")).toBe(theirs);
      await alert.getByRole("button", { name: "差分を見る" }).click();
      const merge = panel(page).locator('[data-part="editor-merge"]');
      await expect(merge.locator(".cm-merge-a")).toContainText("byOldest");
      await expect(merge.locator(".cm-merge-b")).toContainText("// 自分の変更");
      await expect(panel(page).locator('[data-part="editor-diff"]')).toContainText("左が AI の変更、右があなたの変更です");
      await expectInside(page);
      await panel(page).getByRole("button", { name: "AI の方を採る" }).click();
      await expect(merge).toHaveCount(0);
      await expect(code(page)).toContainText("byOldest");
      await expect(code(page)).not.toContainText("// 自分の変更");
      await expect(stateText(page)).toHaveText("保存済み");
      expect(files.files.get("src/invoice/list.ts")).toBe(theirs);
    });

    test("差分を見て選ぶ: 「自分の方で保存」で、差分を見た時の AI の版に重ねて自分の方を書く", async ({ page }) => {
      const { files } = await open(page);
      await openList(page);
      const theirs = LIST.replace("byNewest", "byOldest");
      files.files.set("src/invoice/list.ts", theirs);
      await typeAtEnd(page, " // 自分の変更");
      await save(page);
      await panel(page).getByRole("alert").getByRole("button", { name: "差分を見る" }).click();
      await expect(panel(page).locator(".cm-merge-b")).toContainText("// 自分の変更");
      await panel(page).getByRole("button", { name: "自分の方で保存" }).click();
      await expect(panel(page).locator('[data-part="editor-merge"]')).toHaveCount(0);
      await expect(stateText(page)).toHaveText("保存済み");
      expect(files.files.get("src/invoice/list.ts")).toBe(`${LIST} // 自分の変更`);
      expect(writes(files).at(-1)).toEqual({ op: "write", path: "src/invoice/list.ts", content: `${LIST} // 自分の変更`, base: sha256(theirs) });
    });

    test("AI が作業中: 読むだけで、打っても変わらず、作業が終わると編集できることを出す", async ({ page }) => {
      const { files } = await open(page, { sessionState: "working" });
      await openList(page);
      await expect(panel(page).locator('[data-part="editor-readonly"]')).toHaveText("Claude が作業中です。終わると編集できます");
      await expect(stateText(page)).toHaveText("読むだけ");
      await expect(code(page)).toHaveAttribute("contenteditable", "false");
      await typeAtEnd(page, "x");
      await expect(stateText(page)).toHaveText("読むだけ");
      expect(writes(files)).toEqual([]);
      await expectInside(page);
    });

    test("開けない（セッションが停止中）: 理由を出し、中継へつながず、ファイルも読まない", async ({ page }) => {
      const { world, files } = await open(page, { containerState: "stopped" });
      await listButton(page).click();
      await expect(panel(page)).toBeVisible();
      await expect(panel(page).locator('[data-editor-block="stopped"]')).toContainText("セッションが停止中なので、エディターを開けません");
      expect(opens(world)).toBe(0);
      expect(files.requests).toEqual([]);
      await expectInside(page);
    });

    test("配色のトークンで色が変わる: 本文の地とキーワードの色はトークンの値で、テーマを替えると描き直さずに変わる", async ({ page }) => {
      await open(page);
      await openList(page);
      await expect.poll(async () => (await editorColors(page)).keyword).toBe(await tokenColor(page, "--color-code-keyword"));
      const before = await editorColors(page);
      expect(before.ground).toBe(await tokenColor(page, "--color-surface"));
      await page.evaluate(() => document.documentElement.setAttribute("data-theme", "monokai"));
      const after = await editorColors(page);
      expect(after.ground).toBe(await tokenColor(page, "--color-surface"));
      expect(after.keyword).toBe(await tokenColor(page, "--color-code-keyword"));
      expect(after).not.toEqual(before);
    });
  });
}

import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { type FakeWorkspace, serveEditorRelay } from "./support/editor-relay.ts";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// サイドバーのリポジトリのツリーと検索（#1742。docs/nd-factory/panel-layout.md の「リポジトリと検索」）。
// 今見ている会話のセッションに合わせること・ファイルを押すとファイルのタブのプレビューで開くこと・検索の結果の行を開くこと・
// Ctrl P・開けない理由・スマートフォンの幅の 1 つずつの形・1 本の接続を分け合うことを、偽の中継（support/editor-relay.ts）で見る

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const EDITOR_ID = "edt_01935b4e-7c2a-7d10-8f3e-00000000ed82";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

// リポジトリを開けるセッション 2 つと、開けないセッション 3 つ（停止中・自分の PC のコンテナに無い・nd-factory の外で始めた）
const ALPHA = { container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e741", session_id: "claude-1", name: "alpha" };
const BETA = { container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e742", session_id: "claude-2", name: "beta" };
const STOPPED = { container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e743", session_id: "claude-3", name: "gamma" };
const OTHERS = { container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e744", session_id: "claude-4", name: "delta" };
const OUTSIDE = { container_id: "dev-9", session_id: "claude-5", name: "epsilon" };
type Talk = typeof ALPHA;
const pathOf = (talk: Talk) => `/m/${MACHINE}/c/${talk.container_id}/sessions/${talk.session_id}`;
const relayOf = (id: unknown) => `wss://relay.example.com/${id === BETA.container_id ? "beta" : "alpha"}`;

const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!;
const containerOf = (session_id: string, state: string) => ({
  machine_id: MACHINE, session_id, project_id: PROJECTS.items[0]!["project_id"], repository: "acme/web", branch: "main", name: null, state, step: null, problem: null,
  unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000),
});
const rowOf = ({ container_id, session_id, name }: Talk) => sessionRow({ container_id, session_id, name, place: { name: "web" }, state: { kind: "waiting", at: ago(0) } });

const lines = (word: string, count: number) => Array.from({ length: count }, (_, i) => `// ${word} ${i + 1}`).join("\n");
const ALPHA_FILES = { "README.md": "# alpha", "src/invoice/list.ts": lines("list", 60), "src/env.ts": lines("env", 20), "docs/design.md": "# 設計" };
const BETA_FILES = { "beta-only.txt": "beta", "src/other.ts": lines("other", 5) };

type Opened = { world: LocalWorld; alpha: FakeWorkspace; beta: FakeWorkspace };

// サブリポジトリ 2 つと、まだ clone の無い 1 つ。同じ path のファイルを、主リポジトリにもサブリポジトリにも置く
const SUBS = [{ repo: "acme/api", cloned: true }, { repo: "acme/ui", cloned: true }, { repo: "acme/later", cloned: false }];
const SUB_FILES = { "/acme/api/README.md": "# api", "/acme/api/src/env.ts": lines("api-env", 3), "/acme/ui/README.md": "# ui" };

async function open(page: Page, path: string, { subs = [], freeMemory = 8 * 1024 ** 3 }: { subs?: typeof SUBS; freeMemory?: number } = {}): Promise<Opened> {
  const world = newWorld({
    session: rowOf(ALPHA),
    others: [BETA, STOPPED, OTHERS, OUTSIDE].map(rowOf),
    machine: { ...newWorld().machine, free_memory_bytes: freeMemory },
    replies: {
      "session_containers.list": listOf([containerOf(ALPHA.container_id, "running"), containerOf(BETA.container_id, "running"), containerOf(STOPPED.container_id, "stopped")]),
      "session_containers.resume": { ok: true, item: containerOf(STOPPED.container_id, "resuming") },
      "projects.list": PROJECTS,
      "approvals.list": listOf([]),
      "local_inputs.list": listOf([]),
      "session_queues.list": listOf([]),
      "session_editors.open": (item: Row) => ({ ok: true, item: { editor_id: EDITOR_ID, session_id: item["session_id"], relay_url: relayOf(item["session_id"]), ticket: TICKET, ticket_expires_at: ago(-60) } }),
      "session_editors.close": { ok: true, item: { editor_id: EDITOR_ID } },
      "session_editors.extend": { ok: true, item: { editor_id: EDITOR_ID, link_expires_at: ago(-900) } },
    },
  });
  pushLines(world, [humanLine(1)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  const alpha = await serveEditorRelay(page, relayOf(ALPHA.container_id), { ...ALPHA_FILES, ...(subs.length === 0 ? {} : SUB_FILES) }, undefined, subs);
  const beta = await serveEditorRelay(page, relayOf(BETA.container_id), BETA_FILES);
  await signIn(page, path);
  return { world, alpha, beta };
}

const icon = (page: Page, name: string) => page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name, exact: true });
const side = (page: Page) => page.locator("#side");
// どのセッションのリポジトリかの 1 行
const sideTitle = (page: Page) => side(page).locator(".nd-files-place");
const tree = (page: Page) => page.getByRole("tree", { name: "リポジトリのファイル" });
const node = (page: Page, path: string) => tree(page).locator(`[data-file="${path}"]`);
const names = (page: Page) => tree(page).getByRole("treeitem").evaluateAll((items) => items.map((item) => item.getAttribute("data-file")));
const panel = (page: Page) => page.getByRole("complementary", { name: "エディター" });
const code = (page: Page) => panel(page).locator('[data-part="editor-code"] .cm-content');
const fileTabs = (page: Page) => page.locator('.nd-panels [data-layout-tab="editor"] [data-part="file-label"]');
/** ペインのファイルのタブの、名前とプレビューか */
const tabs = (page: Page) => fileTabs(page).evaluateAll((all) => all.map((one) => [one.textContent, getComputedStyle(one).fontStyle === "italic"]));
const field = (page: Page, name: string) => page.getByRole("searchbox", { name, exact: true });
const pane = (page: Page, kind: string) => page.locator(`.nd-panels .dv-groupview:has([data-layout-tab="${kind}"])`);
const opsOf = (files: FakeWorkspace, op: string) => files.requests.filter((request) => request.op === op);
const callsOf = (world: LocalWorld, name: string, talk: Talk) => world.calls.filter((call) => call.name === name && call.item["session_id"] === talk.container_id).length;

/** 会話を開いた後、サイドバーをリポジトリに替える */
async function openWorkspace(page: Page): Promise<Opened> {
  const opened = await open(page, pathOf(ALPHA));
  await icon(page, "リポジトリ").click();
  await expect(tree(page)).toBeVisible();
  return opened;
}

/** セッションの一覧から会話を開き、サイドバーをリポジトリへ戻す */
async function see(page: Page, talk: Talk): Promise<void> {
  await icon(page, "セッション").click();
  await page.locator(`.nd-sessions [data-local-session="${talk.session_id}"]`).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`${pathOf(talk)}$`));
  await icon(page, "リポジトリ").click();
}

async function expectClean(page: Page, at: string): Promise<void> {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), `${at} ${colorScheme}`).toEqual([]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
}

test.describe("サイドバーを横に並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width < 640, "640 px 以上だけで見る");

  test("会話を替えると、ツリーがそのセッションのリポジトリに替わり、ツリーの上にセッションの名前を出す。すぐ戻ると、残した接続を使う", async ({ page }) => {
    const { world, alpha, beta } = await openWorkspace(page);
    await expect(sideTitle(page)).toHaveText("リポジトリ: alpha");
    // フォルダーを先に、名前の順に並べ、開いたフォルダーの中だけを読む
    await expect.poll(() => names(page)).toEqual(["docs", "src", "README.md"]);
    await node(page, "src").click();
    await expect.poll(() => names(page)).toEqual(["docs", "src", "src/invoice", "src/env.ts", "README.md"]);
    expect(opsOf(alpha, "list")).toEqual([{ op: "list", path: "" }, { op: "list", path: "src" }]);
    await expectClean(page, "リポジトリ");

    await see(page, BETA);
    await expect(sideTitle(page)).toHaveText("リポジトリ: beta");
    await expect.poll(() => names(page)).toEqual(["src", "beta-only.txt"]);

    // 戻ると、開いていたフォルダーを開いたまま、見えている所だけを読み直す
    const before = opsOf(alpha, "list").length;
    await see(page, ALPHA);
    await expect.poll(() => names(page)).toEqual(["docs", "src", "src/invoice", "src/env.ts", "README.md"]);
    await expect.poll(() => opsOf(alpha, "list").slice(before).map((request) => ("path" in request ? request.path : null))).toEqual(["", "src"]);
    expect([callsOf(world, "session_editors.open", ALPHA), callsOf(world, "session_editors.close", ALPHA), alpha.connections()]).toEqual([1, 0, 1]);
    expect(opsOf(beta, "list")).toEqual([{ op: "list", path: "" }]);
  });

  test("ツリーを下まで送っても、どのセッションのリポジトリかが上端に残る", async ({ page }) => {
    await openWorkspace(page);
    await node(page, "src").click();
    await expect(node(page, "src/env.ts")).toBeVisible();
    const top = (await sideTitle(page).boundingBox())!.y;
    // 見本のファイルは少ないので、欄を低くして送れるようにする
    const list = side(page).locator(".nd-side-files");
    await list.evaluate((element) => Object.assign(element.style, { flex: "none", blockSize: "100px" }));
    await list.evaluate((element) => element.scrollTo(0, element.scrollHeight));
    expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await expect(sideTitle(page)).toBeInViewport({ ratio: 1 });
    expect(Math.abs((await sideTitle(page).boundingBox())!.y - top)).toBeLessThanOrEqual(1);
    // 送った行が、名前の行の上に透けて重ならない
    const front = await sideTitle(page).evaluate((element) => {
      const box = element.getBoundingClientRect();
      return document.elementFromPoint(box.x + 12, box.y + box.height / 2) === element;
    });
    expect(front).toBe(true);
  });

  test("会話を開いていなければ、リポジトリにも検索にも選ぶ文を出し、「セッションを選ぶ」で一覧に替える", async ({ page }) => {
    await open(page, "/me");
    await icon(page, "リポジトリ").click();
    await expect(side(page)).toContainText("会話を開くと、そのセッションのリポジトリを出します");
    await expect(sideTitle(page)).toHaveCount(0);
    await icon(page, "検索").click();
    await expect(side(page)).toContainText("会話を開くと、そのセッションのリポジトリの中を探せます");
    await side(page).getByRole("button", { name: "セッションを選ぶ" }).click();
    await expect(page.locator(".nd-sessions")).toBeVisible();
    await expect(icon(page, "セッション")).toHaveAttribute("aria-pressed", "true");
  });

  test("空きのメモリが少ない PC でも、リポジトリ・検索・エディターが、知らせも確認も無く開く。「それでも開く」「広げる」「戻す」はどこにも出ない", async ({ page }) => {
    await open(page, pathOf(ALPHA), { freeMemory: 1024 ** 3 });
    const expectOpen = async () => {
      await expect(page.locator("[data-editor-block]")).toHaveCount(0);
      for (const name of ["それでも開く", "広げる", "戻す"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
    };
    await icon(page, "検索").click();
    await expect(field(page, "ファイルの名前")).toBeVisible();
    await expectOpen();
    await icon(page, "リポジトリ").click();
    await node(page, "README.md").click();
    await expect(code(page)).toContainText("# alpha");
    await expectOpen();
  });

  test("エディターの Ctrl P で、サイドバーが検索に替わり、名前の欄にフォーカスが移る。エディターのパネルにツリーも検索の欄も無い", async ({ page }) => {
    await openWorkspace(page);
    await node(page, "README.md").click();
    await expect(code(page)).toContainText("# alpha");
    await expect(panel(page).getByRole("tree")).toHaveCount(0);
    await expect(panel(page).getByRole("searchbox")).toHaveCount(0);
    await code(page).click();
    await page.keyboard.press("Control+p");
    await expect(field(page, "ファイルの名前")).toBeFocused();
    await expect(icon(page, "検索")).toHaveAttribute("aria-pressed", "true");
    // 検索を出したままでも、もう一度移れる
    await code(page).click();
    await expect(field(page, "ファイルの名前")).not.toBeFocused();
    await page.keyboard.press("Control+p");
    await expect(field(page, "ファイルの名前")).toBeFocused();
  });

  test("検索・コマンドの「ファイルの名前で開く」で、畳んだサイドバーを開いて、検索の名前の欄にフォーカスを移す", async ({ page }) => {
    await open(page, pathOf(ALPHA));
    await icon(page, "セッション").click();
    await expect(side(page)).toBeHidden();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox").fill("ファイルの名前");
    await page.getByRole("option", { name: "ファイルの名前で開く" }).click();
    await expect(field(page, "ファイルの名前")).toBeFocused();
  });

  for (const [talk, reason, text] of [[STOPPED, "stopped", "停止中"], [OTHERS, "others", "自分の PC のセッションではない"], [OUTSIDE, "outside", "nd-factory の外で始めたセッション"]] as const) {
    test(`開けないセッション（${reason}）では、リポジトリにも検索にも理由を出す。停止中なら「再開」を添える`, async ({ page }) => {
      const { world } = await open(page, pathOf(talk));
      const block = side(page).locator("[data-editor-block]");
      for (const name of ["リポジトリ", "検索"]) {
        await icon(page, name).click();
        await expect(block).toHaveAttribute("data-editor-block", reason);
        await expect(block).toContainText(text);
        await expect(sideTitle(page)).toHaveCount(name === "リポジトリ" ? 1 : 0);
        await expect(tree(page)).toHaveCount(0);
        await expect(field(page, "ファイルの名前")).toHaveCount(0);
      }
      expect(callsOf(world, "session_editors.open", talk)).toBe(0);
      const resume = block.getByRole("button", { name: "再開" });
      await expect(resume).toHaveCount(reason === "stopped" ? 1 : 0);
      if (reason !== "stopped") return;
      await resume.click();
      await expect.poll(() => callsOf(world, "session_containers.resume", talk)).toBe(1);
    });
  }

  test("外を指すリンクは出すが、押しても開かない", async ({ page }) => {
    const { alpha } = await open(page, pathOf(ALPHA));
    alpha.outside.add("linked");
    await icon(page, "リポジトリ").click();
    await expect(node(page, "linked")).toHaveAttribute("aria-disabled", "true");
    await node(page, "linked").click({ force: true });
    await node(page, "README.md").click();
    await expect(code(page)).toContainText("# alpha");
    expect(opsOf(alpha, "read")).toEqual([{ op: "read", path: "README.md" }]);
  });

  test("矢印でツリーを移り、右でフォルダーを開き、Enter でファイルを開く", async ({ page }) => {
    await openWorkspace(page);
    await node(page, "docs").focus();
    await page.keyboard.press("ArrowRight");
    await expect(node(page, "docs/design.md")).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(node(page, "docs/design.md")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(code(page)).toContainText("# 設計");
  });
});

test.describe("4 つのペインを並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "1024 px 以上で見る");

  test("ファイルを押すと、メインペインにプレビューのタブで開き、次のファイルで入れ替わる。ダブルクリックか編集で残る。サブペインへ動かした後はサブペインに開く", async ({ page }) => {
    const { world, alpha } = await openWorkspace(page);
    await node(page, "src").click();
    await node(page, "src/env.ts").click();
    await expect(code(page)).toContainText("// env 1");
    await expect(pane(page, "editor").locator('[data-layout-tab="chat"]')).toHaveCount(1);
    expect(await tabs(page)).toEqual([["env.ts", true]]);
    await node(page, "README.md").click();
    await expect(code(page)).toContainText("# alpha");
    expect(await tabs(page)).toEqual([["README.md", true]]);

    // ダブルクリックで残し、次のプレビューは別のタブになる。編集しても残る
    await node(page, "README.md").dblclick();
    await expect.poll(() => tabs(page)).toEqual([["README.md", false]]);
    await node(page, "src/env.ts").click();
    await expect.poll(() => tabs(page)).toEqual([["README.md", false], ["env.ts", true]]);
    await expect(code(page)).toContainText("// env 1");
    await code(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("// 追記");
    await expect.poll(() => tabs(page)).toEqual([["README.md", false], ["env.ts ● 保存していない変更", false]]);

    // ツリーとエディターは 1 本の接続を分け合い、サイドバーを替えても切らない
    await icon(page, "セッション").click();
    await icon(page, "リポジトリ").click();
    await expect(tree(page)).toBeVisible();
    expect([callsOf(world, "session_editors.open", ALPHA), callsOf(world, "session_editors.close", ALPHA), alpha.connections()]).toEqual([1, 0, 1]);

    // サブペインへ動かして閉じると、次はサブペインに開く
    await code(page).click();
    await page.keyboard.press("Control+s");
    await expect.poll(() => tabs(page)).toEqual([["README.md", false], ["env.ts", false]]);
    await pane(page, "editor").locator(".nd-layout-menu > .nd-menu-button").click();
    await pane(page, "editor").locator('[data-control="move-to-sub"]').click();
    // 動くのは選んでいるファイルだけで、もう 1 つはメインペインに残る
    const label = (name: string) => page.locator('[data-layout-tab="editor"]').filter({ hasText: name });
    const moved = page.locator(".nd-panels .dv-groupview").filter({ has: label("env.ts") });
    await expect(moved.locator('[data-layout-tab="chat"]')).toHaveCount(0);
    const sub = (await moved.boundingBox())!;
    for (const name of ["env.ts", "README.md"]) {
      const tab = page.locator(".nd-panels .dv-tab").filter({ has: label(name) });
      await tab.click();
      await tab.locator(".dv-default-tab-action").click();
    }
    await expect(pane(page, "editor")).toHaveCount(0);
    await node(page, "README.md").click();
    await expect(code(page)).toContainText("# alpha");
    await expect(pane(page, "editor").locator('[data-layout-tab="chat"]')).toHaveCount(0);
    expect(Math.round((await pane(page, "editor").boundingBox())!.x)).toBe(Math.round(sub.x));
    // 別のペインへ動かしても残る
    await expect.poll(() => tabs(page)).toEqual([["README.md", true]]);
    await pane(page, "editor").locator(".nd-layout-menu > .nd-menu-button").click();
    await pane(page, "editor").locator('[data-control="move-to-main"]').click();
    await expect.poll(() => tabs(page)).toEqual([["README.md", false]]);
    // 開くファイルの名前を URL に入れない
    expect(page.url()).not.toContain("README");
  });

  test("2 つのファイルをダブルクリックで開くと、メインペインのタブに 2 つ並んで段は 1 つで、それぞれ「×」で閉じられる。開いているファイルを押すと 2 つ目を出さずに移る", async ({ page }) => {
    await openWorkspace(page);
    await node(page, "src").click();
    await node(page, "README.md").dblclick();
    await expect.poll(() => tabs(page)).toEqual([["README.md", false]]);
    await node(page, "src/env.ts").dblclick();
    await expect.poll(() => tabs(page)).toEqual([["README.md", false], ["env.ts", false]]);
    const main = pane(page, "chat");
    await expect(main.locator('.dv-tab [data-layout-tab="editor"]')).toHaveCount(2);
    await expect(main.locator(".dv-tabs-and-actions-container")).toHaveCount(1);
    await expect(panel(page).getByRole("tab")).toHaveCount(0);
    await expectClean(page, "ファイルのタブ");

    await node(page, "README.md").click();
    await expect(code(page)).toContainText("# alpha");
    expect(await tabs(page)).toEqual([["README.md", false], ["env.ts", false]]);
    const closeOf = (name: string) => main.locator(".dv-tab").filter({ hasText: name }).locator(".dv-default-tab-action");
    await closeOf("README.md").click();
    await expect.poll(() => tabs(page)).toEqual([["env.ts", false]]);
    await expect(code(page)).toContainText("// env 1");
    await closeOf("env.ts").click();
    await expect.poll(() => tabs(page)).toEqual([]);
    await expect(page.locator(".nd-local-main")).toBeVisible();
  });

  test("サブリポジトリがあれば、リポジトリの行を並べて主リポジトリだけを開いて始め、同じ名前のファイルをリポジトリごとに開いて保存する。閉じているリポジトリは読まない", async ({ page }) => {
    const { alpha, world } = await open(page, pathOf(ALPHA), { subs: SUBS });
    await icon(page, "リポジトリ").click();
    await expect.poll(() => names(page)).toEqual(["/acme/web", "docs", "src", "README.md", "/acme/api", "/acme/ui", "/acme/later"]);
    // リポジトリが 1 つのときと同じく、1 度の一覧だけで出す
    expect(opsOf(alpha, "list")).toEqual([{ op: "list", path: "" }]);
    await expect(node(page, "/acme/later")).toContainText("まだ clone されていません");
    await expect(node(page, "/acme/later")).toHaveAttribute("aria-disabled", "true");
    await expectClean(page, "リポジトリの行");

    await node(page, "README.md").dblclick();
    await expect(code(page)).toContainText("# alpha");
    for (const name of ["api", "ui"]) {
      await node(page, `/acme/${name}`).click();
      await node(page, `/acme/${name}/README.md`).dblclick();
      await expect(code(page)).toContainText(`# ${name}`);
      await expect(panel(page).locator(".nd-editor-path")).toHaveText(`acme/${name}: README.md`);
    }
    expect(opsOf(alpha, "list")).toEqual([{ op: "list", path: "" }, { op: "list", path: "/acme/api" }, { op: "list", path: "/acme/ui" }]);
    await expect.poll(() => tabs(page)).toEqual([["README.md web", false], ["README.md api", false], ["README.md ui", false]]);
    for (const [tab, repo] of [["README.md web", "web"], ["README.md api", "api"], ["README.md ui", "ui"]] as const) {
      await fileTabs(page).filter({ hasText: tab }).click();
      await code(page).click();
      await page.keyboard.press("Control+End");
      await page.keyboard.type(` saved-${repo}`);
      await page.keyboard.press("Control+s");
      await expect(panel(page).locator('[data-part="editor-state"]')).toHaveText("保存済み");
    }
    expect(["README.md", "/acme/api/README.md", "/acme/ui/README.md"].map((path) => alpha.files.get(path))).toEqual(["# alpha saved-web", "# api saved-api", "# ui saved-ui"]);

    // AI の変更の印は、変わったリポジトリの行だけに付く
    await alpha.change("/acme/api/README.md", "# api by ai");
    await expect(node(page, "/acme/api/README.md")).toContainText("AI が変更");
    await expect(node(page, "README.md")).not.toContainText("AI が変更");
    expect([callsOf(world, "session_editors.open", ALPHA), alpha.connections()]).toEqual([1, 1]);

    // 閉じた主リポジトリは、会話を行き来して戻っても閉じたまま
    await node(page, "/acme/web").click();
    await see(page, BETA);
    await expect.poll(() => names(page)).toEqual(["src", "beta-only.txt"]);
    await see(page, ALPHA);
    await expect.poll(() => names(page)).toEqual(["/acme/web", "/acme/api", "/acme/api/src", "/acme/api/README.md", "/acme/ui", "/acme/ui/README.md", "/acme/later"]);
  });

  test("検索は、全部のリポジトリの結果をリポジトリごとに分けて出し、押すとそのリポジトリのファイルを開く", async ({ page }) => {
    await open(page, pathOf(ALPHA), { subs: SUBS });
    await icon(page, "検索").click();
    await field(page, "ファイルの名前").fill("env.ts");
    const results = page.locator('[data-results="find"]');
    await expect(results.getByRole("heading")).toHaveText(["web", "api"]);
    await expect(results.locator("li[data-file]")).toHaveText(["src/env.ts", "src/env.ts"]);
    await field(page, "中身").fill("// env 2");
    await expect(page.locator('[data-results="grep"]').getByRole("heading")).toHaveText(["web"]);
    await field(page, "中身").fill("api-env 2");
    await page.locator('[data-results="grep"]').getByRole("button", { name: "2: // api-env 2" }).click();
    await expect(panel(page).locator(".cm-activeLine")).toHaveText("// api-env 2");
    await expect(panel(page).locator(".nd-editor-path")).toHaveText("acme/api: src/env.ts");
    await expectClean(page, "リポジトリごとの検索");
  });

  test("サブリポジトリを答えない前の版の nd ランタイムでは、プロジェクトにサブリポジトリがあっても、今までどおり主リポジトリだけを出す", async ({ page }) => {
    await openWorkspace(page);
    await expect.poll(() => names(page)).toEqual(["docs", "src", "README.md"]);
    await node(page, "README.md").click();
    await expect(code(page)).toContainText("# alpha");
    await expect.poll(() => tabs(page)).toEqual([["README.md", true]]);
    await expect(panel(page).locator(".nd-editor-path")).toHaveText("README.md");
  });

  test("検索の結果をファイルごとにまとめ、行を押すと、エディターのその行を開く", async ({ page }) => {
    await open(page, pathOf(ALPHA));
    await icon(page, "検索").click();
    await expect(side(page)).toContainText("alpha のリポジトリの中だけを探します");
    await field(page, "中身").fill("list 4");
    const results = page.locator('[data-results="grep"]');
    // 4 行目と 40〜49 行目
    await expect(results.getByRole("status")).toHaveText("中身: 11 件");
    await expect(results.locator("li[data-file]")).toHaveCount(1);
    await results.getByRole("button", { name: "42: // list 42" }).click();
    await expect(panel(page).locator(".cm-activeLine")).toHaveText("// list 42");
    expect(await tabs(page)).toEqual([["list.ts", true]]);
    await field(page, "ファイルの名前").fill("design");
    await page.locator('[data-results="find"]').getByRole("button", { name: "docs/design.md" }).click();
    await expect(code(page)).toContainText("# 設計");
    // 前のファイルの行を、下の帯に残さない
    await expect(panel(page).locator(".nd-editor-cursor")).toHaveText("1:1");
    expect(await tabs(page)).toEqual([["design.md", true]]);
    await expectClean(page, "検索");
    await field(page, "ファイルの名前").fill("無い名前");
    await expect(page.locator('[data-results="find"]').getByRole("status")).toHaveText("ファイルの名前: 見つかりません");
  });

  test("開いているファイルを AI が変えると、ツリーに「AI が変更」の印が付き、そのファイルを押すと外れる", async ({ page }) => {
    const { alpha } = await openWorkspace(page);
    await node(page, "README.md").dblclick();
    await expect(code(page)).toContainText("# alpha");
    await expect.poll(() => opsOf(alpha, "watch").length).toBeGreaterThan(0);
    await alpha.change("README.md", "# AI の版");
    await expect(node(page, "README.md")).toContainText("AI が変更");
    await expect(code(page)).toContainText("# AI の版");
    await expectClean(page, "AI が変更");
    await node(page, "README.md").click();
    await expect(node(page, "README.md")).not.toContainText("AI が変更");
  });
});

test.describe("390 px", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "スマートフォンの幅だけで見る");
  test.use({ viewport: { width: 390, height: 844 } });
  const workspace = (page: Page) => page.locator(".nd-band").getByRole("link", { name: "リポジトリ", exact: true });

  test("下端の「リポジトリ」で、最後に開いた会話のツリーを 1 つで開き、ファイルを押すとエディターだけが出て、「戻る」でリポジトリへ戻る。検索はリポジトリの上から開く", async ({ page }) => {
    await open(page, pathOf(ALPHA));
    await expect(page.locator(".nd-chat-flow > li").first()).toBeVisible();
    await workspace(page).click();
    await expect(page.getByRole("heading", { level: 1, name: "リポジトリ: alpha" })).toBeVisible();
    await expect(page.locator(".nd-sessions")).toBeHidden();
    await node(page, "src").click();
    await expectClean(page, "リポジトリ");
    await node(page, "src/env.ts").click();
    await expect(code(page)).toContainText("// env 1");
    await expect(tree(page)).toHaveCount(0);
    await panel(page).getByRole("button", { name: "戻る" }).click();
    // 開いていたフォルダーは、開いたまま残る
    await expect(node(page, "src/env.ts")).toBeVisible();

    await page.locator("main").getByRole("link", { name: "検索" }).click();
    await field(page, "中身").fill("list 42");
    await page.getByRole("button", { name: "42: // list 42" }).click();
    await expect(panel(page).locator(".cm-activeLine")).toHaveText("// list 42");
    await panel(page).getByRole("button", { name: "戻る" }).click();
    await expect(field(page, "中身")).toHaveValue("list 42");
    await expectClean(page, "検索");
    await page.goBack();
    await expect(tree(page)).toBeVisible();
  });

  test("題の行の「ファイルの名前 ▾」から、開いているファイルを替え、「⋯」の「閉じる」で閉じる。最後の 1 つを閉じるとリポジトリへ戻る", async ({ page }) => {
    await open(page, pathOf(ALPHA));
    await expect(page.locator(".nd-chat-flow > li").first()).toBeVisible();
    await workspace(page).click();
    await node(page, "src").click();
    await node(page, "README.md").dblclick();
    await expect(code(page)).toContainText("# alpha");
    await panel(page).getByRole("button", { name: "戻る" }).click();
    await node(page, "src/env.ts").click();
    await expect(code(page)).toContainText("// env 1");

    const title = page.locator(".nd-editor-title");
    await title.getByRole("button", { name: "env.ts", exact: false }).first().click();
    await expectClean(page, "開いているファイルの一覧");
    await title.locator(".nd-menu-item").filter({ hasText: "README.md" }).click();
    await expect(code(page)).toContainText("# alpha");
    await expect(title.locator(".nd-menu-button").first()).toContainText("README.md");
    for (const button of await title.locator("button:visible").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await title.getByRole("button", { name: "メニュー", exact: true }).click();
    await title.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(code(page)).toContainText("// env 1");
    await title.getByRole("button", { name: "メニュー", exact: true }).click();
    await title.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(tree(page)).toBeVisible();
  });

  test("会話を開いたことが無ければ、選ぶ文を出し、「セッションを選ぶ」で一覧へ移る", async ({ page }) => {
    await open(page, "/approvals");
    await workspace(page).click();
    await expect(page.locator("main")).toContainText("会話を開くと、そのセッションのリポジトリを出します");
    await page.locator("main").getByRole("button", { name: "セッションを選ぶ" }).click();
    await expect(page.locator(".nd-sessions")).toBeVisible();
  });
});

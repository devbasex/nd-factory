import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { type FakeWorkspace, serveEditorRelay } from "./support/editor-relay.ts";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// サイドバーのリポジトリのツリーと検索（#1742。docs/nd-factory/panel-layout.md の「リポジトリと検索」）。
// ツリーと検索からファイルを開いて直す主な流れ・送っても残る見出し・スマートフォンの幅の 1 つずつの形とページの戻りを、偽の中継（support/editor-relay.ts）で見る。
// 開けない理由・リポジトリごとの行と結果・開き直したときのツリーは test/side-files.test.tsx が見る

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const EDITOR_ID = "edt_01935b4e-7c2a-7d10-8f3e-00000000ed82";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

// リポジトリを開けるセッション 2 つ
const ALPHA = { container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e741", session_id: "claude-1", name: "alpha" };
const BETA = { container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e742", session_id: "claude-2", name: "beta" };
type Talk = typeof ALPHA;
const pathOf = (talk: Talk) => `/m/${MACHINE}/c/${talk.container_id}/sessions/${talk.session_id}`;
const relayOf = (id: unknown) => `wss://relay.example.com/${id === BETA.container_id ? "beta" : "alpha"}`;

const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!;
const containerOf = (session_id: string) => ({
  machine_id: MACHINE, session_id, project_id: PROJECTS.items[0]!["project_id"], repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null,
  unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000),
});
const rowOf = ({ container_id, session_id, name }: Talk) => sessionRow({ container_id, session_id, name, place: { name: "web" }, state: { kind: "waiting", at: ago(0) } });

const lines = (word: string, count: number) => Array.from({ length: count }, (_, i) => `// ${word} ${i + 1}`).join("\n");
const ALPHA_FILES = { "README.md": "# alpha", "src/invoice/list.ts": lines("list", 60), "src/env.ts": lines("env", 20), "docs/design.md": "# 設計" };
const BETA_FILES = { "beta-only.txt": "beta", "src/other.ts": lines("other", 5) };

type Opened = { world: LocalWorld; alpha: FakeWorkspace };

// サブリポジトリ 2 つと、まだ clone の無い 1 つ。同じ path のファイルを、主リポジトリにもサブリポジトリにも置く
const SUBS = [{ repo: "acme/api", cloned: true }, { repo: "acme/ui", cloned: true }, { repo: "acme/later", cloned: false }];
const SUB_FILES = { "/acme/api/README.md": "# api", "/acme/api/src/env.ts": lines("api-env", 3), "/acme/ui/README.md": "# ui" };

async function open(page: Page, path: string, { subs = [] }: { subs?: typeof SUBS } = {}): Promise<Opened> {
  const world = newWorld({
    session: rowOf(ALPHA),
    others: [rowOf(BETA)],
    replies: {
      "session_containers.list": listOf([containerOf(ALPHA.container_id), containerOf(BETA.container_id)]),
      "projects.list": PROJECTS,
      "approvals.list": listOf([]),
      "local_inputs.list": listOf([]),
      "session_queues.list": listOf([]),
      // 見本の設定の案のカードを会話に出さない。読み終える順でスクロールの位置が変わり、上に張り付く「キュー」のリンクが重なると、押せる範囲の検査が揺れる
      "setting_plans.list": listOf([]),
      "session_editors.open": (item: Row) => ({ ok: true, item: { editor_id: EDITOR_ID, session_id: item["session_id"], relay_url: relayOf(item["session_id"]), ticket: TICKET, ticket_expires_at: ago(-60) } }),
      "session_editors.close": { ok: true, item: { editor_id: EDITOR_ID } },
      "session_editors.extend": { ok: true, item: { editor_id: EDITOR_ID, link_expires_at: ago(-900) } },
    },
  });
  pushLines(world, [humanLine(1)]);
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  const alpha = await serveEditorRelay(page, relayOf(ALPHA.container_id), { ...ALPHA_FILES, ...(subs.length === 0 ? {} : SUB_FILES) }, undefined, subs);
  await serveEditorRelay(page, relayOf(BETA.container_id), BETA_FILES);
  await signIn(page, path);
  return { world, alpha };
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
const callsOf = (world: LocalWorld, name: string, talk: Talk) => world.calls.filter((call) => call.name === name && call.item["session_id"] === talk.container_id).length;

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
  test.skip(({ viewport }) => viewport!.width < 1024, "1024 px 以上で見る");

  test("ツリーからキーボードとポインターでファイルを開いて直し、別のセッションから戻っても同じ接続で続き、Ctrl P から探して行を開く", async ({ page }) => {
    const { world, alpha } = await open(page, pathOf(ALPHA), { subs: SUBS });
    await icon(page, "リポジトリ").click();
    await expect(sideTitle(page)).toHaveText("リポジトリ: alpha");
    await expect.poll(() => names(page)).toEqual(["/acme/web", "docs", "src", "README.md", "/acme/api", "/acme/ui", "/acme/later"]);
    await expectClean(page, "リポジトリの行");

    // 矢印で移り、右でフォルダーを開き、Enter で開く。プレビューのタブは斜体で、次のファイルと入れ替わる
    await node(page, "/acme/web").focus();
    await page.keyboard.press("ArrowDown");
    await expect(node(page, "docs")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(node(page, "docs/design.md")).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(node(page, "docs/design.md")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(code(page)).toContainText("# 設計");
    await expect.poll(() => tabs(page)).toEqual([["design.md web", true]]);
    await node(page, "/acme/api").click();
    await node(page, "/acme/api/README.md").dblclick();
    await expect(code(page)).toContainText("# api");
    await expect.poll(() => tabs(page)).toEqual([["README.md api", false]]);
    await code(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" saved");
    await page.keyboard.press("Control+s");
    await expect(panel(page).locator('[data-part="editor-state"]')).toHaveText("保存済み");
    expect(["README.md", "/acme/api/README.md"].map((path) => alpha.files.get(path))).toEqual(["# alpha", "# api saved"]);

    await see(page, BETA);
    await expect(sideTitle(page)).toHaveText("リポジトリ: beta");
    await expect.poll(() => names(page)).toEqual(["src", "beta-only.txt"]);
    await see(page, ALPHA);
    await expect(node(page, "docs/design.md")).toBeVisible();
    expect([callsOf(world, "session_editors.open", ALPHA), callsOf(world, "session_editors.close", ALPHA), alpha.connections()]).toEqual([1, 0, 1]);

    await fileTabs(page).click();
    await code(page).click();
    await page.keyboard.press("Control+p");
    await expect(field(page, "ファイルの名前")).toBeFocused();
    await field(page, "中身").fill("env 2");
    const results = page.locator('[data-results="grep"]');
    await expect(results.getByRole("heading")).toHaveText(["web", "api"]);
    await expectClean(page, "リポジトリごとの検索");
    await results.getByRole("button", { name: "2: // api-env 2" }).click();
    await expect(panel(page).locator(".cm-activeLine")).toHaveText("// api-env 2");
    // 開くファイルの名前を URL に入れない
    expect(page.url()).not.toContain("env");
  });

  test("ツリーを下まで送っても、どのセッションのリポジトリかが上端に残る", async ({ page }) => {
    await open(page, pathOf(ALPHA));
    await icon(page, "リポジトリ").click();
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
});

test.describe("スマートフォンの幅", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "スマートフォンの幅だけで見る");
  const workspace = (page: Page) => page.locator(".nd-band").getByRole("link", { name: "リポジトリ", exact: true });

  test("下端の「リポジトリ」で、最後に開いた会話のツリーを 1 つで開き、ファイルを押すとエディターだけが出て、「戻る」でリポジトリへ戻る。検索はリポジトリの上から、開いているファイルは題の行から替える", async ({ page }) => {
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

    // 題の行の「ファイルの名前 ▾」から、開いているファイルを替える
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
  });
});

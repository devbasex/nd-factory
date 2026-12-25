import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { layoutTab } from "./support/panel.ts";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// サイドバーの文書の一覧（docs/nd-factory/panel-layout-documents.md、#2166）。640 px 以上で、会話を見たまま一覧を出し、一覧を見たまま文書を選ぶ

test.skip(({ viewport }) => viewport!.width < 640, "サイドバーを横に並べる幅だけで見る");

type Row = Record<string, unknown>;
const WEB = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const API = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
// 会話のセッションにはあるが、projects.list には無い、見られないプロジェクト
const HIDDEN = "prj_01935b4e-7c2a-7d10-8f3e-00000000a013";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const REPORT = "doc_01935b4e-7c2a-7d10-8f3e-00000000c001";
const COMMIT = "a".repeat(40);
const AT = new Date(Date.now() - 60_000).toISOString();
const NAMES: Record<string, string> = { [WEB]: "acme-web", [API]: "acme-api" };
const REPOSITORIES: Record<string, string[]> = { [WEB]: ["acme/web", "acme/ui"], [API]: ["acme/api"] };

const docs = (project: string, query = "") => `/p/${project}/docs${query === "" ? "" : `?${query}`}`;
const DESIGN = docs(WEB, "repo=acme%2Fweb&path=docs%2Fdesign.md");
const entry = (path: string, title: string, over: Row = {}): Row => ({ kind: "document", depth: 0, title, path, format: "markdown", size: 100, listed: true, changed: false, ...over });
const containerIdOf = (n: number) => `ses_01935b4e-7c2a-7d10-8f3e-00000000e40${n}`;
const talkOf = (n: number) => sessionRow({ container_id: containerIdOf(n), place: { name: `dev-${n}` }, session_id: `organizer-${n + 1}`, name: `会話 ${n + 1}` });
const containerOf = (n: number, project_id: string): Row => ({
  machine_id: sessionRow()["machine_id"], session_id: containerIdOf(n), project_id, repository: "acme/web", branch: null, name: `会話 ${n + 1}`, short_id: n + 1, repository_facts: null, consultation: null,
  continued_run: null, dismissed_runs: [], dismissed_items: [], state: "running", step: null, problem: null, unsaved: null, created_at: AT, updated_at: AT, approvals_mark: "0123456789abcdef",
});

const talkTo = (n: number) => `/m/${String(sessionRow()["machine_id"])}/c/${containerIdOf(n)}/sessions/organizer-${n + 1}`;

/** 会話 1 と 2 は acme-web、3 は acme-api、4 は見られないプロジェクトのセッション */
function worldOf(): LocalWorld {
  const world = newWorld({ session: talkOf(0), others: [talkOf(1), talkOf(2), talkOf(3)] });
  pushLines(world, [humanLine(1)]);
  const documentsOf = (repository: unknown, ref: unknown): Row[] => {
    if (repository === "acme/ui") return [entry("docs/button.md", "ボタン")];
    if (repository === "acme/api") return [entry("docs/api.md", "API の一覧")];
    if (ref === "tag:v1.0") return [entry("docs/design.md", "設計 v1.0")];
    return [entry("docs/plan.md", "計画"), entry("docs/design.md", "設計", { changed: ref === "pr:7" })];
  };
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "member" }]),
    "projects.list": listOf([WEB, API].map((project_id) => ({ project_id, team_id: TEAM, name: NAMES[project_id], shared_document_repository: null }))),
    "session_containers.list": listOf([containerOf(0, WEB), containerOf(1, WEB), containerOf(2, API), containerOf(3, HIDDEN)]),
    "repositories.list": ({ project_id }: Row) =>
      listOf((REPOSITORIES[String(project_id)] ?? []).map((github_repo, i) => ({ repo_id: `repo_01935b4e-7c2a-7d10-8f3e-0000000${String(project_id).slice(-3)}${i}0`, project_id, github_repo, primary: i === 0, added_at: AT, doc_branch: null, doc_paths: ["docs"] }))),
    "documents.list": ({ project_id, repository, ref }: Row) => {
      const set = { project_id, branch: ref === undefined ? "main" : null, commit: COMMIT, committed_at: AT, pull_request: null, outline_errors: [], truncated: false, untitled: 0 };
      if (repository === "shared_documents") return listOf([{ ...set, repository: "acme/shared-documents", private: true, documents: [entry(`${String(project_id)}/${REPORT}/index.md`, `${NAMES[String(project_id)]} の報告`, { updated_at: AT })] }]);
      return listOf([{ ...set, repository, documents: documentsOf(repository, ref), ...(ref === "pr:7" ? { pull_request: { number: 7, from_fork: false, changes_truncated: false } } : {}) }]);
    },
    "documents.get": ({ project_id, path, document_id, repository }: Row) => ({ ok: true, item: { project_id, repository: repository ?? "acme/shared-documents", commit: COMMIT, path: path ?? `${String(project_id)}/${REPORT}/index.md`, format: "markdown", text: `# ${String(path ?? "報告")} の本文`, ...(document_id === undefined ? {} : { title: "報告", updated_at: AT }) } }),
    "documents.history": ({ project_id }: Row) => ({ ok: true, item: { project_id, repository: "acme/shared-documents", document_id: REPORT, versions: [{ commit: COMMIT, committed_at: AT, deleted: false }] } }),
  };
  return world;
}

const list = (page: Page) => page.getByRole("navigation", { name: "文書の一覧" });
const rows = (page: Page) => list(page).locator('[data-section="repository"] li a');
const row = (page: Page, name: string) => list(page).getByRole("link", { name, exact: true });
const marked = (page: Page) => list(page).locator('a[aria-current="true"]');
const field = (page: Page) => list(page).getByLabel("プロジェクト", { exact: true });
const icon = (page: Page, name: string) => page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name, exact: true });
const tabs = (page: Page) => page.locator('.nd-panels [data-layout-tab="document"]');
const body = (page: Page) => page.locator(".nd-docs-body");
const flow = (page: Page) => page.locator("main .nd-chat-flow");
const listReads = (world: LocalWorld) => world.calls.filter(({ name }) => name === "documents.list").map(({ item }) => `${NAMES[String(item["project_id"])]} ${String(item["repository"])} ${String(item["ref"] ?? "")}`.trim());

async function open(page: Page, world: LocalWorld, path = talkTo(0)): Promise<void> {
  await serveLocal(page, world);
  await signIn(page, path);
}
/** サイドバーのセッションの一覧から会話を選び、文書の一覧へ戻す */
async function chooseTalk(page: Page, n: number): Promise<void> {
  await icon(page, "セッション").click();
  await page.locator(`.nd-sessions a[href^="${talkTo(n)}"]`).click();
  await expect(page).toHaveURL(new RegExp(`${talkTo(n)}$`));
  await icon(page, "文書").click();
}
async function chooseVersion(page: Page, kind: string, value: string): Promise<void> {
  const picker = list(page).locator(".nd-docs-ref");
  if ((await picker.getAttribute("open")) === null) await picker.locator("summary").click();
  await picker.getByLabel("指定方法").selectOption({ label: kind });
  if (value !== "") await picker.locator("input").fill(value);
  await picker.getByRole("button", { name: "このバージョンを読む" }).click();
}

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("アイコンで会話を見たまま一覧が出て、行を押すと一覧が見えたまま文書が開き、開いている文書の行に印が付く。タブを閉じると印が外れる", async ({ page }) => {
  await open(page, worldOf());
  await expect(flow(page)).toContainText("発言 1");
  const before = page.url();
  const length = await page.evaluate(() => history.length);
  await icon(page, "文書").click();
  await expect(rows(page)).toHaveText(["計画", "設計"]);
  await expect(row(page, "acme-web の報告")).toHaveCount(0);
  await expect(list(page).locator('[data-section="shared"]').getByRole("link")).toContainText("acme-web の報告");
  await expect(flow(page)).toContainText("発言 1");
  await expect(marked(page)).toHaveCount(0);
  // 一覧を開いても、URL も履歴も変えない
  expect(page.url()).toBe(before);
  expect(await page.evaluate(() => history.length)).toBe(length);

  await row(page, "設計").click();
  await expect(body(page)).toContainText("docs/design.md の本文");
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  await expect(rows(page)).toHaveText(["計画", "設計"]);
  await expect(marked(page)).toHaveText("設計");
  // 行を押すと、フォーカスは文書へ移る
  await expect.poll(() => page.evaluate(() => document.activeElement?.closest('[data-panel-host="document"]') !== null)).toBe(true);
  await row(page, "計画").click();
  await expect(marked(page)).toHaveText("計画");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).include(".nd-side").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // 会話のタブへ移っても、最後に見た文書の印は残る。その文書を閉じると外れる
  await layoutTab(page, "chat").click();
  await expect(flow(page)).toContainText("発言 1");
  await expect(marked(page)).toHaveText("計画");
  await tabs(page).filter({ hasText: "計画" }).click();
  await tabs(page).filter({ hasText: "計画" }).locator(".dv-default-tab-action").click();
  await expect(tabs(page).filter({ hasText: "計画" })).toHaveCount(0);
  await expect(list(page).getByRole("link", { name: "計画" })).not.toHaveAttribute("aria-current");
});

test("会話を替えると一覧のプロジェクトが替わり、同じプロジェクトの会話では読み直さない。プロジェクトを選ぶと、会話を替えても読み直しても留まる", async ({ page }) => {
  const world = worldOf();
  await open(page, world);
  await expect(flow(page)).toBeVisible();
  // 一覧を出すまでは読まない
  expect(listReads(world)).toEqual([]);
  await icon(page, "文書").click();
  await expect(rows(page)).toHaveText(["計画", "設計"]);
  await expect(field(page).locator("option")).toHaveText(["今見ている会話に合わせる（acme-web）", "acme-api", "acme-web"]);
  expect(listReads(world).sort()).toEqual(["acme-web acme/web", "acme-web shared_documents"]);

  // 一覧を出したまま、同じプロジェクトの会話へ移っても読み直さない
  await page.keyboard.press("Control+k");
  await page.getByRole("dialog").getByRole("combobox").fill("会話 2");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${talkTo(1)}$`));
  await expect(rows(page)).toHaveText(["計画", "設計"]);
  expect(listReads(world)).toHaveLength(2);

  await chooseTalk(page, 2);
  await expect(rows(page)).toHaveText(["API の一覧"]);
  await expect(field(page).locator("option:checked")).toHaveText("今見ている会話に合わせる（acme-api）");

  await field(page).selectOption({ label: "acme-api" });
  await chooseTalk(page, 0);
  await expect(rows(page)).toHaveText(["API の一覧"]);
  await page.reload();
  await expect(rows(page)).toHaveText(["API の一覧"]);
  await expect(field(page).locator("option:checked")).toHaveText("acme-api");
  await field(page).selectOption({ index: 0 });
  await expect(rows(page)).toHaveText(["計画", "設計"]);
});

test("会話が無いときは選ぶ文と欄だけを出し、見られないプロジェクトは欄に出さない。選んだプロジェクトが見られなくなったら、会話に合わせる", async ({ page }) => {
  const world = worldOf();
  await open(page, world, "/sessions");
  await icon(page, "文書").click();
  await expect(list(page).locator('[data-guide="project"]')).toHaveText("プロジェクトを選ぶと、その文書を出します");
  await expect(rows(page)).toHaveCount(0);
  await expect(field(page).locator("option")).toHaveText(["今見ている会話に合わせる", "acme-api", "acme-web"]);
  expect(listReads(world)).toEqual([]);
  await field(page).selectOption({ label: "acme-api" });
  await expect(rows(page)).toHaveText(["API の一覧"]);

  // 見られないプロジェクトのセッションの会話でも、そのプロジェクトは出さない
  await field(page).selectOption({ index: 0 });
  await chooseTalk(page, 3);
  await expect(list(page).locator('[data-guide="project"]')).toBeVisible();
  await expect(list(page)).not.toContainText(HIDDEN);

  await field(page).selectOption({ label: "acme-api" });
  await expect(rows(page)).toHaveText(["API の一覧"]);
  world.replies["projects.list"] = listOf([{ project_id: WEB, team_id: TEAM, name: NAMES[WEB], shared_document_repository: null }]);
  await page.goto(talkTo(0));
  await expect(rows(page)).toHaveText(["計画", "設計"]);
  await expect(field(page).locator("option")).toHaveText(["今見ている会話に合わせる（acme-web）", "acme-web"]);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("nd-panel-layout"))).not.toContain(API);
});

test("版を替えると、印の付いた文書が同じタブのままその版になり、フォーカスは一覧に残る。その版に無ければ理由を文書のタブに出す", async ({ page }) => {
  await open(page, worldOf(), DESIGN);
  await expect(body(page)).toContainText("docs/design.md の本文");
  await icon(page, "文書").click();
  // 会話を開いていないので、プロジェクトを欄で選ぶ
  await field(page).selectOption({ label: "acme-web" });
  await expect(marked(page)).toHaveText("設計");
  const length = await page.evaluate(() => history.length);
  await chooseVersion(page, "タグ", "v1.0");
  await expect(page).toHaveURL(/ref=tag%3Av1\.0&path=docs%2Fdesign\.md$/);
  await expect(tabs(page)).toHaveText(["設計 v1.0"]);
  await expect(page.locator(".nd-docs-version")).toContainText("v1.0");
  await expect(marked(page)).toHaveText("設計 v1.0");
  expect(await page.evaluate(() => history.length)).toBe(length);
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("このバージョンを読む");

  // 設定のブランチへ戻しても、フォーカスは残る
  await chooseVersion(page, "設定のブランチの最新", "");
  await expect(page).toHaveURL(new RegExp(`${DESIGN.replace("?", "\\?")}$`));
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("このバージョンを読む");

  // その版に無い文書は、理由を文書のタブに出す
  await row(page, "計画").click();
  await expect(body(page)).toContainText("docs/plan.md の本文");
  await chooseVersion(page, "タグ", "v1.0");
  await expect(page.locator('[data-panel-host="document"]:visible [data-state="error"]')).toBeVisible();
  // 設計はプレビューのタブだったので、計画と入れ替わっている
  await expect(tabs(page)).toHaveCount(1);

  // リポジトリを替えても、文書のタブと URL は変えない。選ぶ欄にフォーカスが残り、印は付かない
  const url = page.url();
  await list(page).getByLabel("リポジトリ", { exact: true }).selectOption("acme/ui");
  await expect(rows(page)).toHaveText(["ボタン"]);
  await expect(marked(page)).toHaveCount(0);
  expect(page.url()).toBe(url);
  await expect(list(page).getByLabel("リポジトリ", { exact: true })).toHaveValue("acme/ui");
});

test("会話のタブに隠れている文書は、版を替えても前に出さず、開いたときにその版で出す", async ({ page }) => {
  await open(page, worldOf());
  await icon(page, "文書").click();
  await row(page, "設計").click();
  await expect(body(page)).toContainText("docs/design.md の本文");
  await layoutTab(page, "chat").click();
  await expect(flow(page)).toBeVisible();
  await chooseVersion(page, "タグ", "v1.0");
  await expect(marked(page)).toHaveText("設計 v1.0");
  await expect(flow(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${talkTo(0)}$`));
  await tabs(page).click();
  await expect(page).toHaveURL(/ref=tag%3Av1\.0&path=docs%2Fdesign\.md$/);
  await expect(page.locator(".nd-docs-version")).toContainText("v1.0");
});

test("文書を指さない R22 の URL で、畳んだサイドバーに一覧が開き、プロジェクトとリポジトリと版が合う。文書は選ぶまで開かない", async ({ page }) => {
  await open(page, worldOf(), docs(API));
  await expect(rows(page)).toHaveText(["API の一覧"]);
  await expect(field(page).locator("option:checked")).toHaveText("acme-api");
  await expect(page.locator('main [data-guide="choose"]')).toHaveText("サイドバーの一覧から、読む文書を選んでください");
  await expect(page.getByRole("heading", { level: 1, name: "文書" })).toBeVisible();
  await expect(tabs(page)).toHaveCount(0);
  await page.keyboard.press("Control+b");
  await expect(list(page)).toHaveCount(0);
  await page.goto(docs(WEB, "repo=acme%2Fweb&ref=tag%3Av1.0"));
  await expect(rows(page)).toHaveText(["設計 v1.0"]);
  await expect(list(page).getByLabel("タグの名前")).toHaveValue("v1.0");
  // 選ぶと、その版の文書が開く
  await rows(page).click();
  await expect(page).toHaveURL(/ref=tag%3Av1\.0&path=docs%2Fdesign\.md$/);
  await expect(page.locator('main [data-guide="choose"]')).toHaveCount(0);
});

test("Pull Request の版の URL では、一覧をその版にし、変えた文書も開く", async ({ page }) => {
  await open(page, worldOf(), docs(WEB, "repo=acme%2Fweb&ref=pr%3A7"));
  await expect(page).toHaveURL(/ref=pr%3A7&path=docs%2Fdesign\.md$/);
  await expect(body(page)).toContainText("docs/design.md の本文");
  await expect(tabs(page)).toHaveText(["設計"]);
  await expect(rows(page)).toHaveText(["計画", "設計変更あり"]);
  await expect(marked(page)).toContainText("設計");
  await expect(list(page).getByLabel("Pull Request の番号")).toHaveValue("7");
  await expect(page.locator('.nd-panels [data-layout-tab="page"]')).toHaveCount(0);
});

test("文書を指す URL は、リポジトリを省いても文書を直に開き、サイドバーの中身を変えない", async ({ page }) => {
  await open(page, worldOf(), docs(WEB, "path=docs%2Fdesign.md"));
  await expect(page).toHaveURL(new RegExp("/docs\\?(?=.*repo=acme%2Fweb)(?=.*path=docs%2Fdesign\\.md)"));
  await expect(body(page)).toContainText("docs/design.md の本文");
  await expect(tabs(page)).toHaveText(["設計"]);
  await expect(page.locator(".nd-sessions")).toBeVisible();
  await expect(list(page)).toHaveCount(0);
});

test("検索・コマンドの「（プロジェクト名）の文書」と設定の「文書を読む」は、URL を変えずに一覧を開き、もう一度選んでも畳まない", async ({ page }) => {
  const world = worldOf();
  await open(page, world);
  await expect(flow(page)).toBeVisible();
  for (let i = 0; i < 2; i += 1) {
    await page.keyboard.press("Control+k");
    await page.getByRole("dialog").getByRole("combobox").fill("acme-api の文書");
    await page.keyboard.press("Enter");
    await expect(rows(page)).toHaveText(["API の一覧"]);
    await expect(page).toHaveURL(new RegExp(`${talkTo(0)}$`));
  }
  world.replies["projects.get"] = { ok: true, item: { project_id: WEB, team_id: TEAM, name: NAMES[WEB], version: 1, transfer: null, running_sessions: 0, shared_document_repository: null, cloud_federation: null } };
  await page.goto(`/p/${WEB}/settings?item=repositories`);
  await icon(page, "セッション").click();
  await page.locator('[data-repository="acme/ui"]').getByRole("link", { name: "文書を読む" }).click();
  await expect(rows(page)).toHaveText(["ボタン"]);
  await expect(field(page).locator("option:checked")).toHaveText("acme-web");
  await expect(page).toHaveURL(/\/settings\?item=repositories$/);
});

test("一覧のタブを持つ前の配置を入れて読み直すと、文書のタブと会話が残る", async ({ page }) => {
  await open(page, worldOf());
  await icon(page, "文書").click();
  await row(page, "設計").click();
  await expect(tabs(page)).toHaveText(["設計"]);
  await layoutTab(page, "chat").click();
  await expect(page).toHaveURL(new RegExp(`${talkTo(0)}$`));
  // 前の版は、文書のパネルの先頭に一覧のタブ（documents）を置いていた
  await page.evaluate((to) => {
    type Node = { type: string; data: Node[] | { id: string; views: string[] } };
    const kept = JSON.parse(localStorage.getItem("nd-panel-layout")!) as Record<string, { grid: { root: Node }; panels: Record<string, object> }>;
    const add = (node: Node): void => {
      if (Array.isArray(node.data)) return node.data.forEach(add);
      const at = node.data.views.findIndex((id) => id.startsWith("document:"));
      if (at >= 0) node.data.views.splice(at, 0, "documents");
    };
    for (const form of ["desktop", "tablet"]) {
      const layout = kept[form];
      if (layout === undefined) continue;
      add(layout.grid.root);
      layout.panels["documents"] = { id: "documents", contentComponent: "documents", tabComponent: "props.defaultTabComponent", params: { to } };
    }
    localStorage.setItem("nd-panel-layout", JSON.stringify(kept));
  }, docs(WEB));
  await page.reload();
  await expect(flow(page)).toContainText("発言 1");
  await expect(layoutTab(page, "chat")).toHaveCount(1);
  await expect(tabs(page)).toHaveCount(1);
  await expect(page.locator('.nd-panels [data-layout-panel="documents"]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("nd-panel-layout"))).not.toContain('"documents":{');
  await tabs(page).click();
  await expect(body(page)).toContainText("docs/design.md の本文");
});

test("プロジェクトの一覧を読めなければ、選ぶ文の代わりに、読めないことと読み直すボタンを出す", async ({ page }) => {
  const world = worldOf();
  const projects = world.replies["projects.list"]!;
  world.replies["projects.list"] = { ok: false, status: 503, reason: "unavailable" };
  await open(page, world, "/sessions");
  await icon(page, "文書").click();
  await expect(list(page).getByRole("alert")).toBeVisible();
  await expect(list(page).locator('[data-guide="project"]')).toHaveCount(0);
  world.replies["projects.list"] = projects;
  await list(page).getByRole("button", { name: "もう一度" }).click();
  await expect(list(page).locator('[data-guide="project"]')).toBeVisible();
  await expect(field(page)).toBeVisible();
});

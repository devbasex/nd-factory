import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { assertBudget, countActions, smallTargets } from "./support/measure.ts";
import { SELF, signIn, signInSaved, stubNetwork } from "./support/network.ts";

// 設定の「プラグイン」（docs/nd-factory/plugins.md の「「プラグイン」のページ」と「様子」）。幅はテストの中で決めるので、枠は 1 つだけで打つ

const PAGE = "/me?item=plugins";
const API_LIST = "**/v1/plugins/list";
const PROJECTS = ["prj_01935b4e-7c2a-7d10-8f3e-00000000a011", "prj_01935b4e-7c2a-7d10-8f3e-00000000a012"];

type Row = Record<string, unknown>;

const pluginRow = (n: number, over: Row): Row => ({
  plugin_id: `plg_01935b4e-7c2a-7d10-8f3e-00000000f9${String(n).padStart(2, "0")}`,
  name: "release-notes",
  kind: "skill",
  source: "github",
  repository: "acme/skills",
  path: "skills/release-notes",
  commit_sha: String(n).repeat(40).slice(0, 40),
  previous_commit_sha: null,
  contents: [{ kind: "skill", name: "release-notes" }],
  enabled: true,
  project_ids: PROJECTS,
  future_projects: true,
  owner_only: false,
  added_by_agent: false,
  unplaced_reasons: [],
  created_at: "2026-01-01T00:00:00.000Z",
  version: 1,
  ...over,
});

const NOTES = pluginRow(1, {});
// AI が委任で足し、使うプロジェクトを絞って、無効にしたもの
const TOOLS = pluginRow(2, {
  name: "deploy-tools",
  kind: "plugin",
  repository: "acme/tools",
  path: "",
  contents: [{ kind: "skill", name: "ship" }, { kind: "hook", name: "PreToolUse" }, { kind: "mcp_server", name: "deploy-api" }],
  enabled: false,
  project_ids: [PROJECTS[0]],
  future_projects: false,
  added_by_agent: true,
});

// GitHub のリポジトリ acme/kit にあるもの。Skill 1 つと、フックと MCP サーバーを持つプラグイン 1 つ
const KIT_SHA = "c".repeat(40);
const KIT = [
  { path: "skills/weekly-report", name: "weekly-report", kind: "skill", contents: [{ kind: "skill", name: "weekly-report" }], secret_names: [], mcp_hosts: [], problem: null },
  { path: "tracker", name: "tracker", kind: "plugin", contents: [{ kind: "skill", name: "triage" }, { kind: "hook", name: "PreToolUse" }, { kind: "mcp_server", name: "tracker-api" }], secret_names: ["TRACKER_TOKEN"], mcp_hosts: ["mcp.example.com"], problem: null },
];

type Server = { world: LocalWorld; rows: Row[]; failUpdate: boolean };

/** 選択を持つ作り物の API。足すと、本物と同じく有効で、すべてのプロジェクトで使う形になる */
function serverOf({ rows = [NOTES, TOOLS], on = true, locale = "ja" }: { rows?: Row[]; on?: boolean; locale?: string } = {}): Server {
  const server: Server = { world: newWorld({ session: sessionRow() }), rows, failUpdate: false };
  pushLines(server.world, [humanLine(1)]);
  const changed = ({ plugin_id, name, commit_sha, version }: Row) => ({ ok: true, item: { plugin_id, name, commit_sha, version } });
  server.world.replies = {
    "users.get": { ok: true, item: { ...SELF, locale } },
    "feature_flags.get": { ok: true, item: { flags: [{ name: "plugins", on }] } },
    "plugin_catalog.get": ({ repository }: Row) => (repository === "acme/kit" ? { ok: true, item: { repository, commit_sha: KIT_SHA, plugins: KIT, omitted: 0 } } : { ok: false, status: 404, reason: "not_found" }),
    "plugins.list": () => listOf(server.rows),
    "plugins.create": ({ idempotency_key: _key, ...place }: Row) => {
      const known = [NOTES, TOOLS, ...KIT.map((row): Row => ({ repository: "acme/kit", ...row }))].find((row) => row["repository"] === place["repository"] && row["path"] === place["path"])!;
      if (server.rows.some((row) => row["name"] === known["name"])) return { ok: false, status: 409, reason: "name_taken" };
      const row = pluginRow(50 + server.world.calls.length, { name: known["name"], kind: known["kind"], contents: known["contents"], ...place });
      server.rows = [...server.rows, row];
      return changed(row);
    },
    "plugins.update": ({ plugin_id, version, enabled, future_projects, add_project_ids = [], remove_project_ids = [] }: Row) => {
      const row = server.rows.find((one) => one["plugin_id"] === plugin_id);
      if (row === undefined) return { ok: false, status: 404, reason: "not_found" };
      if (server.failUpdate) return { ok: false, status: 403, reason: "scope_insufficient" };
      if (row["version"] !== version) return { ok: false, status: 409, reason: "version_mismatch" };
      const ids = [...(row["project_ids"] as string[]).filter((id) => !(remove_project_ids as string[]).includes(id)), ...(add_project_ids as string[])];
      const next = { ...row, enabled: enabled ?? row["enabled"], future_projects: future_projects ?? row["future_projects"], project_ids: ids, version: (version as number) + 1 };
      server.rows = server.rows.map((one) => (one === row ? next : one));
      return changed(next);
    },
    "plugins.delete": ({ plugin_id }: Row) => {
      server.rows = server.rows.filter((row) => row["plugin_id"] !== plugin_id);
      return { ok: true, item: { plugin_id } };
    },
  };
  return server;
}

async function open(page: Page, options: Parameters<typeof serverOf>[0] & { path?: string } = {}): Promise<Server> {
  const server = serverOf(options);
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, server.world);
  await signIn(page, options.path ?? PAGE);
  return server;
}

const area = (page: Page) => page.locator('main [data-part="plugins"]');
const group = (page: Page, on: boolean) => area(page).locator(`[data-group="${on ? "on" : "off"}"]`);
const row = (page: Page, name: string) => area(page).locator(`[data-plugin="${name}"]`);
const names = (page: Page) => area(page).locator("[data-plugin]").evaluateAll((all) => all.map((e) => (e as HTMLElement).dataset["plugin"]));
const button = (page: Page, name: string) => area(page).getByRole("button", { name, exact: true });
const sent = (server: Server, name: string) => server.world.calls.filter((call) => call.name === name).map(({ item }) => item);
/** 足し直すと変わる値（ID・版・足した入口）のほか */
const kept = ({ name, repository, path, commit_sha, enabled, project_ids, future_projects }: Row) => ({ name, repository, path, commit_sha, enabled, project_ids, future_projects });

const WORDS = {
  ja: { all: "すべて", connectors: "コネクタ", none: "当てはまるものは入っていません", undo: "元に戻す", remove: "削除する", more: "release-notes のほかの操作", look: "中身を見る" },
  en: { all: "All", connectors: "Connectors", none: "Nothing you added matches", undo: "Undo", remove: "Delete", more: "More actions for release-notes", look: "View contents" },
} as const;

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

for (const locale of ["ja", "en"] as const) {
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`切り替え・有効と無効・削除と「元に戻す」が、確認を挟まずにできる（${locale}・${width} px・${colorScheme}）`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        const words = WORDS[locale];
        const server = await open(page, { locale });
        const sound = async (scene: string) => {
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), scene).toBe(true);
          expect(await smallTargets(page), scene).toEqual([]);
          expect((await new AxeBuilder({ page }).include('[data-part="plugins"]').analyze()).violations.map((v) => v.id), scene).toEqual([]);
        };
        await expect(group(page, true).locator('[data-plugin="release-notes"]')).toBeVisible();
        await expect(group(page, false).locator('[data-plugin="deploy-tools"]')).toBeVisible();
        await sound("一覧");

        await button(page, "Skills").click();
        await expect.poll(() => names(page)).toEqual(["release-notes"]);
        await button(page, words.connectors).click();
        await expect(area(page).locator('[data-part="nothing"]')).toHaveText(words.none);
        await expect.poll(() => names(page)).toEqual([]);
        await button(page, words.all).click();
        await expect.poll(() => names(page)).toEqual(["release-notes", "deploy-tools"]);

        await row(page, "release-notes").getByRole("switch").click();
        await expect(group(page, false).locator('[data-plugin="release-notes"]')).toBeVisible();
        await expect(row(page, "release-notes").getByRole("switch")).toBeFocused();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(button(page, words.undo)).toBeVisible();
        expect(server.rows[0]!["enabled"]).toBe(false);
        await sound("無効にした直後");
        await button(page, words.undo).click();
        await expect(group(page, true).locator('[data-plugin="release-notes"]')).toBeVisible();
        await expect.poll(() => server.rows[0]!["enabled"]).toBe(true);

        await button(page, words.more).click();
        await button(page, words.look).click();
        await sound("中身を見た");
        await button(page, words.remove).click();
        await expect(row(page, "release-notes")).toHaveCount(0);
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(button(page, words.undo)).toBeFocused();
        await sound("削除した直後");
        await button(page, words.undo).click();
        await expect(group(page, true).locator('[data-plugin="release-notes"]')).toBeVisible();
        const { repository, path, commit_sha } = NOTES;
        expect(sent(server, "plugins.create")).toEqual([{ repository, path, commit_sha, idempotency_key: expect.any(String) }]);
        await expect(button(page, words.undo)).toHaveCount(0);
        expect(server.rows.map(kept)).toContainEqual(kept(NOTES));
      });
    }
  }
}

test("無効で、使うプロジェクトを絞ったもの（AI が足したもの）を削除して戻すと、有効・無効と使うプロジェクトも前と同じになる", async ({ page }) => {
  const server = await open(page);
  await button(page, "deploy-tools のほかの操作").click();
  await button(page, "削除する").click();
  await button(page, "元に戻す").click();
  await expect(area(page).locator('[data-part="removal"]')).toHaveText("deploy-tools を元に戻しました");
  await expect(group(page, false).locator('[data-plugin="deploy-tools"]')).toBeVisible();
  expect(server.rows.map(kept)).toEqual([NOTES, TOOLS].map(kept));
});

test("有効で、使うプロジェクトだけを外したものも、戻すと前と同じになる", async ({ page }) => {
  const narrowed = { ...NOTES, project_ids: [PROJECTS[1]] };
  const server = await open(page, { rows: [narrowed] });
  await button(page, "release-notes のほかの操作").click();
  await button(page, "削除する").click();
  await button(page, "元に戻す").click();
  await expect(area(page).locator('[data-part="removal"]')).toHaveText("release-notes を元に戻しました");
  expect(server.rows.map(kept)).toEqual([kept(narrowed)]);
});

test("足し直した後にそろえられなければ、そう伝え、もう一度「元に戻す」を押すと続きから戻る", async ({ page }) => {
  const server = await open(page);
  await button(page, "deploy-tools のほかの操作").click();
  await button(page, "削除する").click();
  await expect(button(page, "元に戻す")).toBeVisible();
  server.failUpdate = true;
  await button(page, "元に戻す").click();
  await expect(area(page).getByRole("alert")).toContainText("有効・無効と使う範囲を元に戻せませんでした");
  server.failUpdate = false;
  await button(page, "元に戻す").click();
  await expect(area(page).locator('[data-part="removal"]')).toHaveText("deploy-tools を元に戻しました");
  expect(server.rows.map(kept)).toEqual([NOTES, TOOLS].map(kept));
});

test("無効にするまでが、会話から 3 回、「プラグイン」のページから 1 回で済む", async ({ page }) => {
  const server = await open(page, { path: urlOf() });
  const done = group(page, false).locator('[data-plugin="release-notes"]');
  const count = countActions(page, done);
  await count.tap(page.locator('.nd-account > button[data-nav="account"]'));
  await count.tap(page.locator('.nd-account [data-account="plugins"]'));
  await count.tap(row(page, "release-notes").getByRole("switch"));
  assertBudget("会話から無効にする", await count.result(), { actions: 3, pages: 1 });
  await expect.poll(() => server.rows[0]!["enabled"]).toBe(false);

  await button(page, "元に戻す").click();
  await expect(group(page, true).locator('[data-plugin="release-notes"]')).toBeVisible();
  const again = countActions(page, done);
  await again.tap(row(page, "release-notes").getByRole("switch"));
  assertBudget("ページから無効にする", await again.result(), { actions: 1, pages: 0 });
});

test("行に名前・種類・提供元と「AI が追加」、上に違いとリンク、「⋯」に中身、下に初めから入っているものが出て、まだ無い機能への道は出ない", async ({ page }) => {
  await open(page);
  await expect(row(page, "release-notes")).toContainText("Skill");
  await expect(row(page, "release-notes")).toContainText("GitHub: acme/skills");
  await expect(row(page, "release-notes")).not.toContainText("AI が追加");
  await expect(row(page, "deploy-tools")).toContainText("プラグイン");
  await expect(row(page, "deploy-tools")).toContainText("GitHub: acme/tools");
  await expect(row(page, "deploy-tools")).toContainText("AI が追加");

  const guide = area(page).locator('[data-part="guide"]');
  await expect(guide).toContainText("コマンドやスクリプトに渡す値はシークレットに登録します");
  await expect(guide.getByRole("link", { name: "シークレットを開く" })).toHaveAttribute("href", "/me?item=secrets");

  await area(page).getByRole("searchbox", { name: "追加したものを絞り込む" }).fill("deploy");
  await expect.poll(() => names(page)).toEqual(["deploy-tools"]);
  await button(page, "deploy-tools のほかの操作").click();
  await button(page, "中身を見る").click();
  const contents = row(page, "deploy-tools").locator('[data-part="contents"]');
  for (const name of ["ship", "PreToolUse", "deploy-api"]) await expect(contents).toContainText(name);

  const builtIn = area(page).locator('[data-part="built-in"]');
  await expect(builtIn.getByText("ndf", { exact: true })).toBeHidden();
  await builtIn.getByText("初めから入っているもの（1 件）").click();
  await expect(builtIn.getByText("ndf", { exact: true })).toBeVisible();
  await expect(builtIn.locator("button, input")).toHaveCount(0);
  await noWayAhead(page);
});

/** まだ無い機能（検索・更新・「使うプロジェクト」）への道が無い */
async function noWayAhead(page: Page): Promise<void> {
  await expect(area(page).locator('a:not([href="/me?item=secrets"], [href="/me?item=plugins&add=1"])')).toHaveCount(0);
  await expect(area(page).getByRole("button", { name: /追加|更新|検索/ })).toHaveCount(0);
  await expect(area(page)).not.toContainText(/使うプロジェクト|新しいバージョン|検索して追加/);
}

test("何も入れていなければ、何ができるかの 1 文を出す", async ({ page }) => {
  await open(page, { rows: [] });
  await expect(area(page).locator('[data-part="nothing"]')).toHaveText("まだ何も追加していません。プラグインや Skill を 1 回追加すれば、どの PC のどのセッションでも使えます。");
  await noWayAhead(page);
});

const adding = (page: Page) => page.locator('main [data-part="plugin-add"]');
const offer = (page: Page, path: string) => adding(page).locator(`[data-folder="${path}"]`);

const ADD_WORDS = {
  ja: { repository: "GitHub のリポジトリ", read: "中身を読む", look: (name: string) => `${name} の中身を見る`, add: (name: string) => `${name} を追加`, already: "追加済み", undo: "元に戻す", unasked: ["AI の許可を通らずに動き", "シークレットも読めます"], claudeOnly: "Codex と Kiro には届きません", missing: "リポジトリが見つからないか、読めません", taken: "同じ名前のものを追加済みです" },
  en: { repository: "GitHub repository", read: "Read contents", look: (name: string) => `View contents of ${name}`, add: (name: string) => `Add ${name}`, already: "Added", undo: "Undo", unasked: ["without the AI asking for permission", "read the secrets"], claudeOnly: "does not reach Codex or Kiro", missing: "The repository was not found", taken: "already added one with this name" },
} as const;

for (const locale of ["ja", "en"] as const) {
  for (const width of [1280, 390]) {
    for (const colorScheme of ["light", "dark"] as const) {
      test(`GitHub のリポジトリを指すと、中身と届く範囲を見てから追加できる（${locale}・${width} px・${colorScheme}）`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 });
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        const words = ADD_WORDS[locale];
        const server = await open(page, { locale, rows: [] });
        const sound = async (scene: string) => {
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), scene).toBe(true);
          expect(await smallTargets(page), scene).toEqual([]);
          expect((await new AxeBuilder({ page }).include('main [data-part="plugins"], main [data-part="plugin-add"]').analyze()).violations.map((v) => v.id), scene).toEqual([]);
        };
        await expect(area(page).locator('[data-part="add-first"]')).toBeVisible();
        await sound("まだ何も無い");
        await area(page).locator('[data-part="add-first"]').click();
        await expect(page).toHaveURL(/\/me\?item=plugins&add=1$/);

        // 公式の一覧と検索の欄は、まだ出さない
        await expect(adding(page).getByRole("searchbox")).toHaveCount(0);
        await expect(adding(page)).not.toContainText(/公式|Anthropic|official|検索|search/i);
        await sound("追加のページ");

        const repository = adding(page).getByRole("textbox", { name: words.repository });
        const read = adding(page).getByRole("button", { name: words.read, exact: true });
        await repository.fill("acme/none");
        await read.click();
        await expect(adding(page).getByRole("alert")).toContainText(words.missing);
        await sound("読めないリポジトリ");
        await repository.fill("https://github.com/acme/kit");
        await read.click();
        await expect(adding(page).getByRole("alert")).toHaveCount(0);

        const skill = offer(page, "skills/weekly-report");
        const plugin = offer(page, "tracker");
        await skill.getByRole("button", { name: words.look("weekly-report") }).click();
        await expect(skill.locator('[data-part="claude-only"]')).toContainText(words.claudeOnly);
        await expect(skill.locator('[data-part="unasked"]')).toHaveCount(0);
        await plugin.getByRole("button", { name: words.look("tracker") }).click();
        for (const text of words.unasked) await expect(plugin.locator('[data-part="unasked"]')).toContainText(text);
        await expect(plugin.locator('[data-part="claude-only"]')).toContainText(words.claudeOnly);
        for (const text of ["triage", "PreToolUse", "tracker-api", "mcp.example.com", "TRACKER_TOKEN", KIT_SHA.slice(0, 7)]) await expect(plugin.locator('[data-part="look"]')).toContainText(text);
        await sound("中身を見た");
        expect(sent(server, "plugins.create")).toEqual([]);

        // 見せたのと同じ SHA で足す。確認は挟まない
        await skill.getByRole("button", { name: words.add("weekly-report") }).click();
        await expect(skill).toContainText(words.already);
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(skill.getByRole("button", { name: words.undo })).toBeFocused();
        expect(sent(server, "plugins.create")).toEqual([{ repository: "acme/kit", path: "skills/weekly-report", commit_sha: KIT_SHA, idempotency_key: expect.any(String) }]);
        await sound("追加した直後");
        await skill.getByRole("button", { name: words.undo }).click();
        await expect(skill.getByRole("button", { name: words.add("weekly-report") })).toBeFocused();
        expect(server.rows).toEqual([]);

        // 別の所から同じ名前のものが入っていれば、断られた理由を行に出す
        server.rows = [pluginRow(9, { name: "tracker", repository: "acme/other" })];
        await plugin.getByRole("button", { name: words.add("tracker") }).click();
        await expect(plugin.getByRole("alert")).toContainText(words.taken);
        await sound("断られた");
        server.rows = [];
        await plugin.getByRole("button", { name: words.add("tracker") }).click();
        await expect(plugin).toContainText(words.already);

        await adding(page).getByRole("link").first().click();
        await expect(page).toHaveURL(/\/me\?item=plugins$/);
        await expect(group(page, true).locator('[data-plugin="tracker"]')).toBeVisible();
      });
    }
  }
}

for (const width of [1280, 390]) {
  test(`入っているものがあれば、いちばん下から追加のページを開け、ほかの項目へ持ち越さない（${width} px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await open(page);
    await expect(row(page, "release-notes")).toBeVisible();
    await expect(area(page).locator('[data-part="add-first"]')).toHaveCount(0);
    const more = area(page).locator('[data-part="add-more"]');
    expect(await more.evaluate((link) => link.closest('[data-part="plugins"]')!.lastElementChild!.contains(link))).toBe(true);
    await more.click();
    await expect(page).toHaveURL(/\/me\?item=plugins&add=1$/);
    await expect(adding(page)).toBeVisible();

    // 追加のページの間は表示の切り替えを出さず、上のリンクで一覧へ戻る
    await expect(views(page)).toHaveCount(0);
    await page.locator('[data-item="notifications"] .nd-settings-head').first().click();
    await expect(page).toHaveURL(/\/me\?item=notifications$/);
    await expect(page.locator('[data-item="notifications"] .nd-settings-body')).toBeVisible();
    await page.goto("/me?item=plugins&add=1");
    await adding(page).getByRole("link", { name: "プラグインとシークレット" }).click();
    await expect(page).toHaveURL(/\/me\?item=plugins$/);
    await expect(row(page, "release-notes")).toBeVisible();
  });
}

const views = (page: Page) => page.locator('main [data-part="views"]');
const view = (page: Page, name: string) => views(page).getByRole("button", { name, exact: true });
const secretsArea = (page: Page) => page.locator('main [data-item="secrets"] [data-part="secrets"]');
const menu = (page: Page) => page.locator('.nd-account > button[data-nav="account"]');
const itemTitles = (page: Page) => page.locator("main [data-item] .nd-settings-name strong");

/** どちらの表示が出ているか */
async function expectView(page: Page, item: "plugins" | "secrets"): Promise<void> {
  await expect(page).toHaveURL(new RegExp(`/me\\?item=${item}$`));
  await expect(view(page, "プラグイン")).toHaveAttribute("aria-pressed", String(item === "plugins"));
  await expect(view(page, "シークレット")).toHaveAttribute("aria-pressed", String(item === "secrets"));
  // 選んでいる方は、見た目でも分かる
  await expect(views(page).locator('[aria-pressed="true"]')).toHaveCSS("font-weight", "700");
  await expect(views(page).locator('[aria-pressed="false"]')).not.toHaveCSS("font-weight", "700");
  await expect(area(page)).toBeVisible({ visible: item === "plugins" });
  await expect(secretsArea(page)).toBeVisible({ visible: item === "secrets" });
}

for (const width of [1280, 390]) {
  test(`メニューと設定の項目が「プラグインとシークレット」の 1 つになり、1 回押すごとに表示が替わる。アカウントグループはまだ出ない（${width} px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, { path: urlOf() });
    await menu(page).click();
    const panel = page.locator(".nd-account > .nd-menu-panel");
    await expect(panel.locator(".nd-menu-sub")).toHaveText(["プラグインとシークレット", "通知"]);
    await panel.getByRole("link", { name: "プラグインとシークレット", exact: true }).click();
    await expectView(page, "plugins");
    await expect(row(page, "release-notes")).toBeVisible();
    await expect(itemTitles(page).filter({ hasText: /プラグイン|シークレット/ })).toHaveText(["プラグインとシークレット"]);
    await expect(page.locator('main [data-item="secrets"] .nd-settings-name small')).toHaveText(/^プラグイン 1 件が有効 ・ シークレット \d+ 件登録済み$/);

    for (const [name, item] of [["シークレット", "secrets"], ["プラグイン", "plugins"]] as const) {
      await view(page, name).click();
      await expectView(page, item);
      await expect(page.locator("main")).not.toContainText("アカウントグループ");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name).toBe(true);
      expect(await smallTargets(page), name).toEqual([]);
      expect((await new AxeBuilder({ page }).include('[data-item="secrets"]').analyze()).violations.map((v) => v.id), name).toEqual([]);
      // どちらの表示でも、メニューの同じ行を今いる所にする
      await menu(page).click();
      await expect(panel.locator('[aria-current="page"]')).toHaveText(["プラグインとシークレット"]);
      await page.keyboard.press("Escape");
    }

    // 行を押すと閉じ、もう一度押すとプラグインの表示で開く
    const head = page.locator('main [data-item="secrets"] .nd-settings-head').first();
    await head.click();
    await expect(page).toHaveURL(/\/me$/);
    await expect(views(page)).toBeHidden();
    await head.click();
    await expectView(page, "plugins");
  });
}

test("?item= の URL と、シークレットへの案内のリンクは、それぞれの表示で直に開く", async ({ page }) => {
  await open(page, { path: "/me?item=secrets" });
  await expectView(page, "secrets");
  await page.goto(PAGE);
  await expectView(page, "plugins");
  const count = countActions(page, secretsArea(page));
  await count.tap(area(page).locator('[data-part="guide"]').getByRole("link", { name: "シークレットを開く" }));
  assertBudget("案内からシークレットを開く", await count.result(), { actions: 1, pages: 1 });
  await expectView(page, "secrets");
});

for (const on of [true, false]) {
  test(`シークレットへ、検索・コマンドと設定の探す欄から、同じ手数で着く（トグルが ${on ? "On" : "Off"}）`, async ({ page }) => {
    await open(page, { path: urlOf(), on });
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" }).fill("シークレット");
    await expect(page.getByRole("option", { selected: true })).toHaveAccessibleName(/^シークレット/);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/me\?item=secrets$/);
    await expect(secretsArea(page)).toBeVisible();

    await page.getByRole("searchbox", { name: "設定を探す" }).fill("シークレット");
    await page.locator('[data-part="settings-found"]').getByRole("link").first().click();
    await expect(page).toHaveURL(/\/me\?item=secrets$/);
    await expect(secretsArea(page)).toBeVisible();
  });
}

test("見えている名前の「プラグインとシークレット」で探すと、2 つの表示が見つかる", async ({ page }) => {
  await open(page);
  await expect(row(page, "release-notes")).toBeVisible();
  const found = page.locator('[data-part="settings-found"]').getByRole("link");
  for (const path of ["/me", "/me/machines"]) {
    await page.goto(path);
    await page.getByRole("searchbox", { name: "設定を探す" }).fill("プラグインとシークレット");
    await expect(found).toHaveText([/^プラグイン/, /^シークレット/]);
  }
});

test("チームとプロジェクトの設定の項目の名前と並びは、トグルが On でも変わらず、アカウントグループは出ない", async ({ page }) => {
  await open(page);
  await expect(row(page, "release-notes")).toBeVisible();
  for (const [path, titles] of [
    ["/t/team_01935b4e-7c2a-7d10-8f3e-00000000a001", ["チームの名前", "メンバーと招待", "GitHub App 連携", "プロジェクト", "シークレット", "監査ログ", "チームを消す"]],
    [`/p/${PROJECTS[0]}/settings`, ["リポジトリ", "シークレット", "共有文書の置き場", "セッションのイメージ", "クラウドの連携", "名前", "所属チーム", "危険な操作"]],
  ] as const) {
    await page.goto(path);
    await expect(itemTitles(page)).toHaveText([...titles]);
    await expect(page.locator("main")).not.toContainText("アカウントグループ");
  }
});

test("PC が取得できなかったものの行に、そのことと理由を出し、後で取得できたら消える", async ({ page }) => {
  const failed = (n: number, reason: string, over: Row = {}) => pluginRow(n, { name: reason.replace("_", "-"), unplaced_reasons: [reason], ...over });
  const rows = [failed(1, "not_fetched"), failed(2, "refused"), failed(3, "not_placed"), failed(4, "refused", { name: "stopped", enabled: false }), pluginRow(5, {})];
  const server = await open(page, { rows });
  const unplaced = (name: string) => row(page, name).locator('[data-part="unplaced"]');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    for (const [name, reason] of [["not-fetched", "GitHub からダウンロードできません"], ["refused", "プラグインの決まりに合わない"], ["not-placed", "セッションに置けません"]] as const) {
      await expect(unplaced(name)).toContainText("このPCでは取得できませんでした");
      await expect(unplaced(name)).toContainText(reason);
    }
    for (const name of ["stopped", "release-notes"]) await expect(unplaced(name)).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect((await new AxeBuilder({ page }).include('[data-part="plugins"]').analyze()).violations.map((v) => v.id)).toEqual([]);
  }
  server.rows = server.rows.map((one) => ({ ...one, unplaced_reasons: [] }));
  await page.reload();
  await expect(row(page, "not-fetched")).toBeVisible();
  await expect(area(page).locator('[data-part="unplaced"]')).toHaveCount(0);
});

test("検索・コマンドと、設定の探す欄から開ける", async ({ page }) => {
  await open(page, { path: urlOf() });
  await expect(page.locator('.nd-account > button[data-nav="account"]')).toBeVisible();
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" }).fill("プラグイン");
  await expect(page.getByRole("listbox", { name: "候補" }).getByRole("option", { selected: true })).toHaveAccessibleName(/^プラグイン/);
  await page.keyboard.press("Enter");
  await expect(row(page, "release-notes")).toBeVisible();
  await page.getByRole("searchbox", { name: "設定を探す" }).fill("プラグイン");
  await expect(page.locator('[data-part="settings-found"]').getByRole("link", { name: /プラグイン/ })).toBeVisible();
});

test("トグルが Off の人には、項目の行・探す欄・メニュー・検索・コマンドのどれにも出ず、直に開いても中身が出ず、一覧も読まない", async ({ page }) => {
  const server = await open(page, { on: false });
  await expect(page.locator('[data-item="secrets"]')).toBeVisible();
  await expect.poll(() => sent(server, "feature_flags.get").length).toBeGreaterThan(0);
  await expect(itemTitles(page).filter({ hasText: /プラグイン|シークレット/ })).toHaveText(["シークレット"]);
  await expect(area(page)).toHaveCount(0);
  await expect(page.locator('[data-item="secrets"] .nd-settings-body')).toBeHidden();
  await page.locator('[data-item="secrets"] .nd-settings-head').first().click();
  await expect(page).toHaveURL(/\/me\?item=secrets$/);
  await expect(secretsArea(page).getByRole("button", { name: "シークレットを登録" })).toBeVisible();
  await expect(views(page)).toHaveCount(0);

  await page.locator('.nd-account > button[data-nav="account"]').click();
  await expect(page.locator(".nd-account .nd-menu-sub")).toHaveText(["シークレット", "通知"]);
  await expect(page.locator('.nd-account [data-account="plugins"]')).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("searchbox", { name: "設定を探す" }).fill("プラグイン");
  await expect(page.locator('[data-part="settings-found"]')).toBeVisible();
  await expect(page.locator('[data-part="settings-found"]').getByRole("link")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" }).fill("プラグイン");
  await expect(page.getByRole("option", { name: /プラグイン/ })).toHaveCount(0);
  expect(sent(server, "plugins.list")).toEqual([]);
});

test("読み込み中と、読めないときの表示を出し、「もう一度読む」で読み直す", async ({ page }) => {
  let release = () => {};
  const waiting = new Promise<void>((resolve) => (release = resolve));
  let broken = true;
  const server = serverOf();
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, server.world);
  await page.route(API_LIST, async (route) => {
    if (route.request().method() !== "POST" || !broken) return route.fallback();
    await waiting;
    return route.abort();
  });
  await signIn(page, PAGE);
  await expect(area(page).getByRole("status")).toHaveText("読み込んでいます");
  release();
  await expect(area(page).getByRole("alert")).toContainText("動いているセッションでは、前に入れたものが使えます");
  broken = false;
  await button(page, "もう一度読む").click();
  await expect(row(page, "release-notes")).toBeVisible();
  await expect(area(page).getByRole("alert")).toHaveCount(0);
});

test.describe("オフライン", () => {
  test.use({ serviceWorkers: "allow" });

  test("最後に読んだ一覧を出し、有効の切り替えと削除は受け付けない", async ({ page, context }) => {
    const server = serverOf();
    await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
    await serveLocal(page, server.world);
    await signInSaved(page, PAGE);
    await expect(row(page, "release-notes")).toBeVisible();
    await context.setOffline(true);
    await page.reload();
    await expect(area(page).getByRole("status").first()).toContainText("最終読み込みの一覧を表示しています");
    await expect.poll(() => names(page)).toEqual(["release-notes", "deploy-tools"]);
    await expect(area(page).getByRole("switch").first()).toBeDisabled();
    await expect(area(page).locator('input[role="switch"]:enabled')).toHaveCount(0);
    await button(page, "release-notes のほかの操作").click();
    await expect(button(page, "削除する")).toBeDisabled();
    expect([...sent(server, "plugins.update"), ...sent(server, "plugins.delete")]).toEqual([]);
  });
});

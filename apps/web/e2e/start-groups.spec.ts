import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { assertBudget, countActions, overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 始める所・再開・会話の見出しのアカウントグループ（docs/nd-factory/work-teams.md の「セッションが使うものの決め方」）のうち、
// 会話を開いている所からの手数と、幅と配色ごとの配置。選んでおくものの決め方と API へ送る値の組み合わせは test/start-groups.test.tsx が確かめる。
// フィーチャートグル account_groups は既定が Off なので、作り物のサーバーで On にする。幅はテストの中で決める

type Row = Record<string, unknown>;

const MACHINE = String(machineRow()["machine_id"]);
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const [HERE = "", SHOP = "", NEW = "", HOME = ""] = [1, 2, 3, 4].map((n) => `prj_01935b4e-7c2a-7d10-8f3e-00000000a10${n}`);
const PROJECTS = [[HERE, "acme-web"], [SHOP, "shop-b"], [NEW, "new-b"], [HOME, "ndf-home"]] as const;
const [TALKING = "", BEFORE = "", BY_AI = "", STARTED = ""] = [0, 1, 2, 3].map((n) => `ses_01935b4e-7c2a-7d10-8f3e-00000000e41${n}`);
const TALK = `/m/${MACHINE}/c/${TALKING}/sessions/claude-1`;
const FIRST = { account_group: "default", name: "default" };
const B = { account_group: "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01", name: "取引先 B" };

const container = (session_id: string, project_id: string, over: Row = {}): Row => ({
  machine_id: MACHINE, session_id, project_id, repository: "acme/web", branch: null, name: null, short_id: null, repository_facts: null, consultation: null, continued_run: null, dismissed_runs: [], dismissed_items: [],
  state: "stopped", step: null, problem: null, unsaved: null, created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-02T23:59:00.000Z", account_group: "default", ...over,
});

/** acme-web の停止中の会話を開いている人。shop-b は取引先 B で始めたことがあり、new-b は AI が引き継いで始めたセッションだけがある */
async function open(page: Page, { groups = [FIRST, B], teams = 1, used = "default", path = TALK }: { groups?: Row[]; teams?: number; used?: string; path?: string } = {}): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: TALKING, place: { name: "web" }, place_state: "stopped", session_id: "claude-1" }) });
  const secret = (n: number, name: string, over: Row = {}) => ({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${n}`, holder: "user", name, kind: "env", delivery: "always", has_value: true, ...over });
  const started = { ok: true, item: { session_id: STARTED, state: "preparing" } };
  Object.assign(world.replies, {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "account_groups", on: true }, { name: "mission_scenarios", on: true }] } },
    "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: HOME } },
    "teams.list": listOf(Array.from({ length: teams }, (_, n) => ({ team_id: TEAM.replace(/1$/, String(n + 1)), name: `acme-${n + 1}`, my_role: "owner" }))),
    "projects.list": listOf(PROJECTS.map(([project_id, name]) => ({ project_id, team_id: TEAM, name, shared_document_repository: null }))),
    "repositories.list": ({ project_id }: Row) => listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]),
    "session_containers.list": listOf([container(TALKING, HERE, { account_group: used }), container(BEFORE, SHOP, { account_group: B.account_group }), container(BY_AI, NEW, { account_group: B.account_group, account_group_inherited: true })]),
    "ndf_auths.get": { ok: true, item: { machine_id: MACHINE, statuses: ["github", "claude"].map((kind) => ({ kind, name: null, state: "ready", usage_percent: null, resets_at: null })), reported_at: "2026-01-02T23:59:00.000Z", running_sessions: 0, unused: [], logins: [] } },
    "session_secrets.list": ({ account_group }: Row) => listOf([secret(1, account_group === B.account_group ? "SHOP_DB_URL" : "ACME_API_KEY"), secret(2, "NPM_TOKEN", { any_group: true, delivery: "ask" })]),
    "account_groups.list": listOf(groups),
    "themes.list": themesListDoc.normal[0],
    "session_queues.list": listOf([]),
    "session_containers.create": started,
    "consultations.create": started,
  });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
  return world;
}

const dialog = (page: Page) => page.getByRole("dialog");
const head = (page: Page) => page.locator(".nd-local-head");
const group = (page: Page) => page.getByLabel("アカウントグループ", { exact: true });
const start = (page: Page) => dialog(page).getByRole("button", { name: "開始", exact: true });
// 狭い幅では、左の列の代わりに帯のボタンを、見出しの代わりに入力欄の場所のボタンを押す
const opener = (page: Page) => page.getByRole("button", { name: "新しいセッション" }).filter({ visible: true }).first();
const cancel = (page: Page) => dialog(page).getByRole("button", { name: "キャンセル" }).click();
const mission = (page: Page) => dialog(page).getByRole("button", { name: "ミッションモード" }).click();
const resume = (page: Page) => page.locator("main").getByRole("button", { name: "再開", exact: true }).filter({ visible: true }).first().click();
const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

for (const teams of [1, 3]) {
  test(`チームが ${teams} つでも、アカウントグループが 1 つの人には、始める・再開するダイアログと見出しに「グループ」が出ない`, async ({ page }) => {
    await open(page, { groups: [FIRST], teams });
    await expect(head(page)).toContainText("acme-web");
    await expect(head(page)).not.toContainText(/グループ|default/);
    await resume(page);
    await expect(dialog(page)).toContainText("NPM_TOKEN");
    await expect(dialog(page)).not.toContainText("グループ");
    await cancel(page);
    await opener(page).click();
    await expect(start(page)).toBeEnabled();
    await expect(dialog(page)).not.toContainText("グループ");
    await mission(page);
    await expect(start(page)).toBeEnabled();
    await expect(dialog(page)).not.toContainText("グループ");
  });
}

for (const [name, project, actions] of [["前に使った別のグループ", SHOP, 3], ["初めて", NEW, 4]] as const) {
  test(`${name}のプロジェクトを、会話を開いている所から ${actions} 回で始められる`, async ({ page }) => {
    const world = await open(page);
    await expect(head(page).locator('[data-part="account-group"]')).toHaveText("default");
    const count = countActions(page, page.getByRole("heading", { name: /セッション/ }).first());
    const choose = async (label: string, value: string) => {
      const field = dialog(page).getByLabel(label, { exact: true });
      await count.tap(field);
      await field.selectOption(value);
    };
    await count.tap(opener(page));
    await expect(group(page)).toHaveValue("default");
    await choose("プロジェクト", project);
    if (project === NEW) {
      // AI が引き継いで始めたセッションのものは入らず、選ぶまで始められない
      await expect(group(page)).toHaveValue("");
      await expect(start(page)).toBeDisabled();
      await choose("アカウントグループ", B.account_group);
    }
    await expect(group(page)).toHaveValue(B.account_group);
    await expect(dialog(page).locator('[data-part="secrets-given"]')).toContainText("SHOP_DB_URL");
    await count.tap(start(page));
    await expect(page).toHaveURL(new RegExp(`/c/${STARTED}/`));
    assertBudget(`${name}のプロジェクトを始める`, await count.result(), { actions, pages: 0 });
    expect(sent(world, "session_containers.create")).toEqual([expect.objectContaining({ project_id: project, account_group: B.account_group })]);
  });
}

test("ミッションのセッションは選ぶまで始められず、再開のダイアログには使っているものの名前が出る", async ({ page }) => {
  const world = await open(page, { used: B.account_group });
  await expect(head(page).locator('[data-part="account-group"]')).toHaveText("取引先 B");
  await resume(page);
  await expect(dialog(page).locator('[data-part="resume-group"]')).toContainText("取引先 B");
  await cancel(page);
  await opener(page).click();
  await expect(group(page)).toHaveValue(B.account_group);
  await mission(page);
  await expect(group(page)).toHaveValue("");
  await expect(start(page)).toBeDisabled();
  await group(page).selectOption(B.account_group);
  await start(page).click();
  await expect.poll(() => sent(world, "consultations.create")).toEqual([expect.objectContaining({ project_id: HOME, account_group: B.account_group })]);
});

for (const width of [1280, 390]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`始める・再開する所と見出しは、長い名前でもはみ出さない（${width} px・${colorScheme}）`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const long = { ...B, name: `取引先 ${"LONG_NAME_".repeat(6)}`.slice(0, 64) };
      const world = await open(page, { groups: [FIRST, long], used: B.account_group });
      const sound = async (scene: string, scope: string) => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), scene).toBe(true);
        expect(await page.locator(scope).evaluate((e) => e.scrollWidth <= e.clientWidth), scene).toBe(true);
        expect(await smallTargets(page), scene).toEqual([]);
        expect(await overflowingLabels(page), scene).toEqual([]);
      };
      await expect(head(page).locator('[data-part="account-group"]')).toHaveText(long.name);
      await sound("見出し", ".nd-local-head");
      await resume(page);
      await expect(dialog(page).locator('[data-part="resume-group"]')).toContainText(long.name);
      await sound("再開", "dialog[open]");
      await cancel(page);

      await opener(page).click();
      await expect(dialog(page).locator('[data-part="secrets-given"]')).toContainText("SHOP_DB_URL");
      await sound("前に使ったもの", "dialog[open]");
      await dialog(page).getByLabel("プロジェクト", { exact: true }).selectOption(NEW);
      await expect(start(page)).toBeDisabled();
      await sound("空", "dialog[open]");
      await mission(page);
      await group(page).selectOption(B.account_group);
      await expect(dialog(page).locator('[data-part="secrets-given"]')).toContainText("SHOP_DB_URL");
      await sound("ミッション", "dialog[open]");
      await cancel(page);

      // 招待された人には GitHub のステップが無く、「残りの設定を続ける」の出る終わりのページになる
      world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme-1", my_role: "member" }]);
      for (const [path, scope] of [["/me?item=work", '[data-section="work-begin"]'], ["/setup", '[data-part="setup-continue"]']] as const) {
        await page.goto(path);
        await page.locator(scope).getByLabel("アカウントグループ", { exact: true }).selectOption(B.account_group);
        await sound(path, scope);
      }
    });
  }
}

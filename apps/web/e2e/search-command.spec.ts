import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { goOffline, signInSaved, stubNetwork } from "./support/network.ts";

// 検索・コマンド（docs/nd-factory/detail/web-foundation.md の「検索・コマンド」）

const DUMMY = "http://localhost:4174";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const input = (page: Page) => page.getByRole("combobox", { name: "セッション・プロジェクト・Issue・設定・操作を探す" });
const options = (page: Page) => page.getByRole("listbox", { name: "候補" }).getByRole("option");
const selected = (page: Page) => page.getByRole("listbox", { name: "候補" }).getByRole("option", { selected: true });

async function go(page: Page, query: string, name: RegExp): Promise<void> {
  await page.keyboard.press("Control+k");
  await input(page).fill(query);
  await expect(selected(page)).toHaveAccessibleName(name);
  await page.keyboard.press("Enter");
  await expect(input(page)).toHaveCount(0);
}

test("セッション・プロジェクト・Issue・設定・操作を、キーボードだけで探して移れる", async ({ page }) => {
  await page.goto(`${DUMMY}/?role=owner`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();

  await go(page, "run-7", /acme-run-7/);
  await expect(page).toHaveURL(/\/sessions\/run-7\?role=owner$/);
  // 設定は、その項目を開いた状態で移る
  await go(page, "通知", /^通知/);
  await expect(page).toHaveURL(`${DUMMY}/me?item=notifications`);
  await expect(page.locator('[data-item="notifications"] > button')).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator('[data-part="notification-targets"]')).toBeVisible();
  await go(page, "監査ログ", /監査ログ/);
  await expect(page).toHaveURL(/\/t\/team_[^/?]+\?item=audit$/);
  await expect(page.locator('[data-item="audit"] > button')).toHaveAttribute("aria-expanded", "true");

  // 見本の Issue は、どのセッションのものか分からないので、マシン別の一覧に出す
  await go(page, "#102", /#102/);
  await expect(page).toHaveURL(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-machine]").first()).toBeVisible();

  await page.keyboard.press("Control+k");
  const projects = page.getByRole("group", { name: "プロジェクト" }).getByRole("option");
  const name = await projects.first().locator("span").first().innerText();
  await page.keyboard.press("Escape");
  await expect(input(page)).toHaveCount(0);
  await go(page, name, new RegExp(name));
  // プロジェクトの画面は無いので、そのチームのセッションの一覧にする
  await expect(page).toHaveURL(`${DUMMY}/`);
  await expect(page.locator(".nd-teams > button")).not.toContainText("すべてのチーム");

  await go(page, "新しいセッション", /新しいセッション/);
  await expect(page.getByRole("dialog", { name: "新しいセッション" })).toBeVisible();
});

test("ヘッダーの検索から開き、候補と選んでいる行を読み上げられ、明暗で WCAG 2.2 AA の当たりが無い", async ({ page }) => {
  await page.goto(`${DUMMY}/?role=owner`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
  const button = page.getByRole("button", { name: "検索・コマンド" });
  await button.click();
  await expect(page.getByRole("dialog", { name: "検索・コマンド" })).toBeVisible();
  await expect(input(page)).toBeFocused();
  await expect(page.getByRole("listbox", { name: "候補" })).toBeVisible();
  await expect(page.getByRole("dialog").getByRole("status")).toContainText(/\d+ 件/);

  // 上下で移っても、フォーカスは入力欄のままで、入力欄が選んでいる行を指す
  for (const key of ["ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp", "ArrowUp"]) {
    await page.keyboard.press(key);
    await expect(selected(page)).toHaveCount(1);
    expect(await input(page).getAttribute("aria-activedescendant")).toBe(await selected(page).getAttribute("id"));
    await expect(selected(page)).toBeInViewport();
  }
  await expect(input(page)).toBeFocused();

  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), colorScheme).toEqual([]);
  }
  expect(await smallTargets(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  await input(page).fill("無い名前");
  await expect(page.getByRole("dialog").getByRole("status")).toHaveText("見つかりません");
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
});

test.describe("つながらないとき", () => {
  test.use({ serviceWorkers: "allow" });

  test("端末の写しから候補を出し、キューの Issue を、そのリポジトリのセッションの実行の詳細で開ける", async ({ page }) => {
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    const run = { machine_id: sessionRow()["machine_id"], repo: "acme-app", issue: 101, step: "build", pr: null, state: "running", reason: null, usd: 0.42, updated_at: new Date().toISOString() };
    const project = { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a011", team_id: TEAM, name: "acme-portal" };
    const world = newWorld({
      session: sessionRow({ status: { schema: 1, updated_at: new Date().toISOString(), workspace: { repository: "acme/acme-app", branch: "main" } } }),
      replies: {
        "local_runs.list": listOf([run]),
        "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "member" }]),
        "projects.list": listOf([project]),
        "repositories.list": listOf([]),
      },
    });
    pushLines(world, [humanLine(1)]);
    await serveLocal(page, world);
    await signInSaved(page, urlOf());
    await expect(page.locator("main .nd-chat-flow").first()).toContainText("発言 1");
    await page.keyboard.press("Control+k");
    await input(page).fill("portal");
    await expect(options(page)).toHaveText([/acme-portal/, /acme-portal の文書/]);
    await page.keyboard.press("Escape");

    await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["local-sessions", "local-messages", "team-places"]));
    await goOffline(page);
    const before = world.calls.length;
    await page.goto(urlOf());
    await expect(page.locator("main h1")).toBeVisible();
    await page.keyboard.press("Control+k");
    await input(page).fill("portal");
    await expect(options(page)).toHaveText([/acme-portal/, /acme-portal の文書/]);
    await input(page).fill("#101");
    await expect(selected(page)).toHaveAccessibleName(/acme-app #101/);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/sessions\/organizer-1\?panel=run&repo=acme-app&issue=101$/);
    await expect(page.locator('[data-panel="run"]')).toBeVisible();
    expect(world.calls).toHaveLength(before);
  });
});

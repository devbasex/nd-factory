import { expect, type Locator, type Page, test } from "@playwright/test";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { hiddenFocus, overflowingLabels } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 枠の動き（docs/nd-factory/detail/web-navigation.md の「ナビゲーション」と web-ui.md の「端末の幅」）。
// キーボードでの移動・下端の帯・設定の区分のタブ・横にしたスマートフォン

const DUMMY = "http://localhost:4174";
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM_PATH = `/t/${TEAM_A}`;

const teams = (page: Page) => page.locator(".nd-teams");
const account = (page: Page) => page.locator(".nd-account");
const rows = (page: Page) => page.locator(".nd-sessions [data-local-session]:visible");
const widthOf = (page: Page) => page.viewportSize()!.width;
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

// target にフォーカスが移るまで Tab を送る
async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((e) => e === document.activeElement)) return;
  }
  throw new Error("Tab で移れない");
}

test("キーボードだけで、チームの切り替え・セッションの一覧・設定へ移れ、どの面でも横にはみ出さない", async ({ page }) => {
  await page.goto(`${DUMMY}/`);
  // 会話 2 つと、会話のまだ無いセッション 3 つ（動いているもの・準備の途中・始めるのに失敗したもの）。止まった 1 つは畳んである。
  // 失敗したものは停止中と分けて畳まない（#1602）
  await expect(rows(page)).toHaveCount(5);
  expect(await fits(page)).toBe(true);

  // チームの切り替え。Escape で閉じると、ボタンへ戻る
  const button = teams(page).locator("> button");
  await tabTo(page, button);
  await page.keyboard.press("Enter");
  await expect(button).toHaveAttribute("aria-expanded", "true");
  expect(await fits(page)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await expect(button).toBeFocused();
  await page.keyboard.press("Enter");
  await tabTo(page, teams(page).locator(`[data-team="${TEAM_A}"]`));
  await page.keyboard.press("Enter");
  await expect(button).toHaveText("acme");
  await expect(button).toBeFocused();
  // 会話はチームが分からず、セッションのコンテナはプロジェクトのリポジトリから分かる
  await expect(rows(page)).toHaveCount(3);
  await tabTo(page, page.getByRole("button", { name: "すべてのチームを表示" }));
  expect(await overflowingLabels(page)).toEqual([]);
  await page.keyboard.press("Enter");
  await expect(rows(page)).toHaveCount(5);

  // 一覧の行から会話を開く
  await page.locator(".nd-skip").focus();
  await tabTo(page, rows(page).first().getByRole("link"));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/sessions\/organizer-1$/);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
  expect(await fits(page)).toBe(true);

  // アカウントのメニューから設定を開く。スマートフォンの幅では、会話のページのままヘッダーの人のマークから開く（#995）
  await page.locator(".nd-skip").focus();
  if (widthOf(page) >= 640) {
    // アクティビティバーはタブキーで 1 つにだけ止まり、列の中は矢印と End で移る
    await tabTo(page, page.locator('.nd-activity-bar [tabindex="0"]'));
    await page.keyboard.press("End");
    await expect(account(page).locator("> button")).toBeFocused();
  } else await tabTo(page, account(page).locator("> button"));
  await page.keyboard.press("Enter");
  await tabTo(page, account(page).getByRole("link", { name: /^設定/ }));
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${DUMMY}/me`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("設定");
  expect(await fits(page)).toBe(true);
});

test("開いている会話の行に、今の場所の印を付ける", async ({ page }) => {
  test.skip(widthOf(page) < 640, "スマートフォンの幅では、会話と一覧を 1 つずつ出す");
  await page.goto(`${DUMMY}/`);
  await rows(page).first().getByRole("link").click();
  await expect(page.locator('.nd-sessions a[aria-current="page"]')).toHaveCount(1);
  await expect(rows(page).first().getByRole("link")).toHaveAttribute("aria-current", "page");
});

test("下端の帯に、つながりとマシンの起動中の数を出し、つながらない間は、つながりだけを出す", async ({ page, context }) => {
  test.skip(widthOf(page) < 640, "帯はスマートフォンの幅には無い");
  await page.goto(`${DUMMY}/`);
  const bar = page.locator(".nd-bar");
  await expect(bar.locator('[data-fact="connection"]')).toContainText("接続中");
  await expect(bar.locator('[data-fact="machine"]').first()).toHaveText("acme-pc-1 起動中 4");
  await context.setOffline(true);
  await expect(bar.locator("[data-fact]")).toHaveText(["○ オフライン"]);
});

// 見本の利用者は SaaS オーナーなので、5 つ目に「SaaS 管理」が出る（#1752。ほかの人に出ないことは saas-admin.spec.ts）
test("設定の区分をタブで行き来し、今の区分に印を付ける（#621）", async ({ page }) => {
  const tabs = page.locator(".nd-settings-tabs a");
  await page.goto(`${DUMMY}${TEAM_PATH}`);
  await expect(page.locator('main [data-state="loading"]')).toHaveCount(0);
  await expect(tabs).toHaveText([/^アカウント/, /^所有PC/, /^チーム/, /^ndf設定/, /^SaaS 管理/]);
  expect(await tabs.evaluateAll((all) => all.map((a) => a.getAttribute("href")))).toEqual(["/me", "/me/machines", TEAM_PATH, "/me/ndf-settings", "/admin"]);
  await expect(page.locator('.nd-settings-tabs [aria-current="page"]')).toHaveAttribute("data-tab", "team");
  await tabs.nth(1).click();
  await expect(page).toHaveURL(`${DUMMY}/me/machines`);
  await expect(page.locator('.nd-settings-tabs [aria-current="page"]')).toHaveAttribute("data-tab", "machines");
  await tabs.nth(0).click();
  await expect(page).toHaveURL(`${DUMMY}/me`);
  await expect(page.locator('[data-item="teams"]')).toBeVisible();
  expect(await fits(page)).toBe(true);
});

test("やめた設定の URL は、設定の「チーム」の項目へ移して開く（#621）", async ({ page }) => {
  const opened = (item: string) => page.locator(`[data-item="${item}"] > button`);
  for (const [old, item] of [
    [`/t/${TEAM_A}/audit`, "audit"],
    [`/t/${TEAM_A}/projects/new`, "projects"],
    [`/p/${PROJECT_A}/settings`, "projects"],
  ] as const) {
    await page.goto(`${DUMMY}${old}`);
    await expect(page).toHaveURL(new RegExp(`/t/${TEAM_A}\\?.*item=${item}`));
    await expect(opened(item)).toHaveAttribute("aria-expanded", "true");
  }
  // 利用量と上限は、サーバーの側ができるまで項目を出さない（#958）。移す先の URL は変えない
  await page.goto(`${DUMMY}/t/${TEAM_A}/usage`);
  await expect(page).toHaveURL(`${DUMMY}${TEAM_PATH}?item=usage`);
  await page.goto(`${DUMMY}/t/${TEAM_A}/execution`);
  await expect(page).toHaveURL(`${DUMMY}${TEAM_PATH}`);
});

test("スマートフォンの幅では、ヘッダーが 1 行に収まり、長いチームの名前でも横にはみ出さない", async ({ page }) => {
  test.skip(widthOf(page) >= 640, "スマートフォンの幅だけで見る");
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 780 });
    await page.goto(`${DUMMY}/`);
    await expect(teams(page)).toBeVisible();
    const text = teams(page).locator(".nd-menu-text");
    await text.evaluate((e) => (e.textContent = "長".repeat(80)));
    const tops = await page.locator(".nd-header > :not(.nd-band):visible").evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().y + e.getBoundingClientRect().height / 2)));
    expect(Math.max(...tops) - Math.min(...tops), `幅 ${width}px ${tops.join("・")}`).toBeLessThanOrEqual(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth), `幅 ${width}px`).toBe(width);
  }
});

test("スマートフォンの幅では、会話・セッションの一覧・承認待ち・問い合わせのどれからも、ヘッダーのアカウントのマークを押して 2 回で設定を開く（#995）", async ({ page }) => {
  test.skip(widthOf(page) >= 640, "スマートフォンの幅だけで見る");
  // 問い合わせは、承認待ち・問い合わせのページで質問を 1 つ開いた所
  await page.goto(`${DUMMY}/approvals`);
  await page.getByLabel("種類で絞る").selectOption({ label: "質問" });
  await page.locator("main [data-row] a").first().click();
  await expect(page).toHaveURL(/\/approvals\?item=/);
  const question = new URL(page.url());
  const paths = ["/m/mch_01935b4e-7c2a-7d10-8f3e-00000000e201/c/dev-1-a1b2c3/sessions/organizer-1", "/", "/approvals", `${question.pathname}${question.search}`];
  for (const path of paths) {
    await page.goto(`${DUMMY}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    // 入口はヘッダーの 1 か所だけで、一覧の末尾には出さない
    await expect(account(page)).toHaveCount(1);
    const mark = page.locator('.nd-header > .nd-account > button[data-nav="account"]');
    await expect(mark, path).toBeVisible();
    await mark.click();
    const panel = account(page).locator(".nd-menu-panel");
    // サインアウトは見本のデータでは出さない（ヘッダーに置いたときも出すことは home.test.tsx が見る）
    // 所属チームとプロジェクトは並べず、「チーム」の 1 行にする（#1558）。「設定」の下に、シークレットと通知を直に開く行を並べる（#1541）
    // 見本のデータには要対応が 1 件あり、その 1 件を一番上に出す（#1543）
    await expect(panel.getByRole("link")).toHaveText(["PC の動作環境に対応が必要です", /^設定/, "シークレット", "通知", "所有PC", "ndf設定", "チーム"]);
    await panel.getByRole("link", { name: /^設定/ }).click();
    await expect(page, path).toHaveURL(`${DUMMY}/me`);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("設定");
  }
});

test("アカウントのメニューの「シークレット」と「通知」は、設定をその項目を開いた形で、1 回で出す（#1541）", async ({ page }) => {
  for (const [name, item] of [["シークレット", "secrets"], ["通知", "notifications"]] as const) {
    await page.goto(`${DUMMY}/`);
    await expect(page.locator("main h1")).toBeVisible();
    const menu = page.locator(".nd-account:visible");
    await menu.locator(":scope > .nd-menu-button").click();
    await menu.locator(".nd-menu-panel").getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL(`${DUMMY}/me?item=${item}`);
    await expect(page.locator(`main [data-item="${item}"] > .nd-settings-head`)).toHaveAttribute("aria-expanded", "true");
  }
});

// 本番の配信物に、作り物のチームとプロジェクトを返す。ほかの操作は見本のデータで返す
const teamRow = (n: number) => ({ team_id: `team_01935b4e-7c2a-7d10-8f3e-00000000a${(0x100 + n).toString(16)}`, name: `acme-${n}`, my_role: "owner" });
const projectRow = (team: { team_id: string }, n: number) => ({
  project_id: `prj_${team.team_id.slice("team_".length, -3)}${(0x200 + n).toString(16)}`,
  team_id: team.team_id,
  name: `acme-web-${n}`,
  shared_document_repository: null,
});

async function signInWith(page: Page, teams: readonly ReturnType<typeof teamRow>[], projects: readonly ReturnType<typeof projectRow>[], path = "/"): Promise<void> {
  const world = newWorld({ replies: { "teams.list": listOf(teams), "projects.list": listOf(projects) } });
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await signIn(page, path);
  await expect(page.locator("main h1")).toBeVisible();
}

const openAccount = async (page: Page): Promise<Locator> => {
  const menu = page.locator(".nd-account:visible");
  await menu.locator(":scope > .nd-menu-button").click();
  return menu.locator(".nd-menu-panel");
};

test("アカウントのメニューは、チームが 1 つでも 20 でも、行の数と「設定」の位置が同じで、所属チームとプロジェクトを並べない（#1558）", async ({ browser }, testInfo) => {
  const shapes = [];
  for (const count of [1, 20]) {
    const context = await browser.newContext(testInfo.project.use);
    const page = await context.newPage();
    const seated = Array.from({ length: count }, (_, i) => teamRow(i + 1));
    await signInWith(page, seated, seated.flatMap((team) => [1, 2, 3].map((n) => projectRow(team, n))));
    // チームを読み終えてから比べる
    await teams(page).locator("> button").click();
    await expect(teams(page).locator('[data-team^="team_"]')).toHaveCount(count);
    await page.keyboard.press("Escape");
    const panel = await openAccount(page);
    await expect(panel.getByRole("link"), `${count} チーム`).toHaveText([/^設定/, "シークレット", "通知", "所有PC", "ndf設定", "チーム"]);
    const box = (await panel.getByRole("link", { name: /^設定/ }).boundingBox())!;
    shapes.push({ rows: await panel.getByRole("link").count(), x: Math.round(box.x), y: Math.round(box.y) });
    await context.close();
  }
  expect(shapes[1]).toEqual(shapes[0]);
});

test("「チーム」は、ヘッダーで選んだチームの設定を「プロジェクト」の項目を開いて出し、プロジェクトが 1 つならその設定まで 2 回で開く（#1558・#1250）", async ({ page }) => {
  // 見本のデータは acme（acme-web）と acme-lab（acme-api）で、どちらもプロジェクトが 1 つ
  const LAB = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
  const projectItem = page.locator('.nd-settings-item[data-item="projects"]');
  for (const [pick, team, project] of [
    [null, TEAM_A, PROJECT_A],
    [LAB, LAB, "prj_01935b4e-7c2a-7d10-8f3e-00000000a012"],
  ] as const) {
    await page.goto(`${DUMMY}/`);
    await expect(page.locator("main h1")).toBeVisible();
    if (pick !== null) {
      await teams(page).locator("> button").click();
      await teams(page).locator(`[data-team="${pick}"]`).click();
    }
    // 「すべてのチーム」なら、設定の「チーム」のタブと同じく席のある最初のチームを開く
    await (await openAccount(page)).getByRole("link", { name: "チーム", exact: true }).click();
    await expect(page).toHaveURL(`${DUMMY}/t/${team}?item=projects&project=${project}`);
    // 見本のデータは、どのプロジェクトの設定も同じ見本を返す
    await expect(projectItem.locator(".nd-settings-head")).toHaveAttribute("aria-expanded", "true");
    await expect(projectItem.locator(".nd-settings-body")).toContainText("リポジトリ");
  }
});

test("プロジェクトが 2 つ以上なら、アカウントのメニュー → 「チーム」 → プロジェクトの 3 回で、そのプロジェクトの設定を開く（#1558）", async ({ page }) => {
  const team = teamRow(1);
  const projects = [1, 2].map((n) => projectRow(team, n));
  await signInWith(page, [team], projects, "/m/mch_01935b4e-7c2a-7d10-8f3e-00000000e201/c/dev-1-a1b2c3/sessions/organizer-1");
  await (await openAccount(page)).getByRole("link", { name: "チーム", exact: true }).click();
  await expect(page).toHaveURL(`/t/${team.team_id}?item=projects`);
  const projectItem = page.locator('.nd-settings-item[data-item="projects"]');
  await expect(projectItem.locator(".nd-settings-head")).toHaveAttribute("aria-expanded", "true");
  await projectItem.locator(`[data-opens="${projects[1]!.project_id}"]`).click();
  await expect(page).toHaveURL(`/t/${team.team_id}?item=projects&project=${projects[1]!.project_id}`);
  await expect(projectItem.locator(".nd-settings-body")).toContainText("acme-web-2");
});

test("幅 360 px のヘッダーは横にはみ出さず、アカウントのマークを含むどのマークも 44 px 以上で押せる（#995）", async ({ page }) => {
  test.skip(widthOf(page) >= 640, "スマートフォンの幅だけで見る");
  await page.setViewportSize({ width: 360, height: 780 });
  for (const path of ["/", "/approvals", "/m/mch_01935b4e-7c2a-7d10-8f3e-00000000e201/c/dev-1-a1b2c3/sessions/organizer-1"]) {
    await page.goto(`${DUMMY}${path}`);
    await expect(page.locator('.nd-header [data-nav="account"]')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBe(360);
    const sizes = await page.locator(".nd-header :is(a, button):visible").evaluateAll((all) =>
      all.map((e) => ({ nav: e.getAttribute("data-nav") ?? e.className, right: e.getBoundingClientRect().right, width: e.getBoundingClientRect().width, height: e.getBoundingClientRect().height })),
    );
    for (const size of sizes) {
      expect(Math.min(size.width, size.height), `${path} ${size.nav}`).toBeGreaterThanOrEqual(44);
      expect(size.right, `${path} ${size.nav}`).toBeLessThanOrEqual(360);
    }
  }
});

const FOCUS_PATHS = [
  "/",
  "/approvals",
  "/me",
  `/p/${PROJECT_A}`,
  "/me/machines",
  `/p/${PROJECT_A}/approvals/apr_01935b4e-7c2a-7d10-8f3e-00000000d002`,
  TEAM_PATH,
  "/m/mch_01935b4e-7c2a-7d10-8f3e-00000000e201/c/dev-1-a1b2c3/sessions/organizer-1",
];

for (const path of FOCUS_PATHS) {
  test(`${path} で順にフォーカスを送っても、固定の帯が要素を隠さない`, async ({ page }) => {
    // 送る量が多くなるよう、低い画面で確かめる
    await page.setViewportSize({ width: widthOf(page), height: 600 });
    await page.goto(`${DUMMY}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    await expect(page.locator('main [data-state="loading"]')).toHaveCount(0);
    expect(await hiddenFocus(page)).toEqual([]);
  });
}

test("承認の詳細で却下の理由の欄を開いて順にフォーカスを送っても、答えの帯が欄とボタンを隠さない（#273。WCAG 2.4.11）", async ({ page }) => {
  // 理由の欄が帯の上に並ぶと、スマートフォンの幅で帯が下端に留まる。送る量が多くなるよう、低い画面で確かめる
  await page.setViewportSize({ width: widthOf(page), height: 600 });
  await page.goto(`${DUMMY}/p/${PROJECT_A}/approvals/apr_01935b4e-7c2a-7d10-8f3e-00000000d002`);
  await expect(page.locator("main h1")).toBeVisible();
  await page.locator(".nd-answer-bar").getByRole("button", { name: "却下", exact: true }).click();
  await expect(page.locator("main textarea")).toBeVisible();
  await page.evaluate(() => scrollTo(0, 0));
  expect(await hiddenFocus(page)).toEqual([]);
});

test("高さが 500px 未満のスマートフォンは、ヘッダーだけを固定して本文の高さを残す", async ({ page }) => {
  await page.setViewportSize({ width: 568, height: 320 });
  for (const path of [`/p/${PROJECT_A}`, "/"]) {
    await page.goto(`${DUMMY}${path}`);
    await expect(page.locator("main h1")).toBeVisible();
    const pinned = await page.evaluate(() =>
      [...document.querySelectorAll("body *")]
        .filter((e) => ["fixed", "sticky"].includes(getComputedStyle(e).position) && e.getBoundingClientRect().height > 0)
        .map((e) => e.className),
    );
    expect(pinned.filter((name) => name !== "nd-skip")).toEqual(["nd-header"]);
    const header = (await page.locator(".nd-header").boundingBox())!;
    expect(header.height).toBeLessThan(320 * 0.25);
  }
});

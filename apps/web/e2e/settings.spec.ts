import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { CREATED_AT, SELF, signIn, stubNetwork } from "./support/network.ts";
import { stubUpdateWaiting } from "./support/update-waiting.ts";

// 設定のページのうち、本物のブラウザーでだけ分かること（フォーカスの移り・はみ出し・クリップボード）と、招待の主な流れを確かめる。
// 項目ごとの文・確認・送る値・役割ごとの出し分けは test/ の単体テスト（me-screen・me-machines・team-screen・project-settings など）が見る

const DUMMY = "http://localhost:4174";

const main = (page: Page) => page.locator("main");

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

// 見本のプロジェクトとチーム（packages/contracts/src/operations/projects.ts・teams.ts）
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const projectPane = (page: Page) => main(page).locator('[data-settings="projects"]');
const note = (page: Page) => main(page).locator('[data-part="note"]:visible');

// 中身を入れ替えて開く欄の戻り方（#776）
const projectsUrl = `${DUMMY}/projects?team=${TEAM_A}`;
const opener = (page: Page, pane: string) => projectPane(page).locator(`[data-opens="${pane === "new" ? `new-${TEAM_A}` : pane}"]`);

test("キーボードだけで、作成の欄と設定を開き、Esc と見出しから開く前の場所へ戻る。書きかけでも Esc で確かめずに戻る（#776・#1545）", async ({ page }) => {
  await page.goto(projectsUrl);
  const project = projectPane(page);
  await opener(page, "new").focus();
  await page.keyboard.press("Enter");
  await expect(project.getByRole("heading", { name: "プロジェクトを作成", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener(page, "new")).toBeFocused();

  await page.keyboard.press("Enter");
  // 欄の最初に止まるのはメインのリポジトリ。選ぶと、その名前が名前の欄に入る（#1545）
  await expect(project.getByLabel("名前")).toBeVisible();
  // acme/web はほかのプロジェクトのメインなので、メインには選べず、サブの欄に止まる
  await page.keyboard.press("Tab");
  await expect(project.locator('[data-candidate="acme/web"] input[type="checkbox"]')).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(project.locator('[data-candidate="acme/ui"] input[type="radio"]')).toBeFocused();
  await page.keyboard.press("Space");
  await expect(project.getByLabel("名前")).toHaveValue("ui");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, "new")).toBeFocused();

  await opener(page, PROJECT_A).focus();
  await page.keyboard.press("Enter");
  await expect(project.getByRole("heading", { name: "acme-web", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, PROJECT_A)).toBeFocused();
});

const teamUrl = `${DUMMY}/t/${TEAM_A}`;
const teamSection = (page: Page, name: string) => main(page).locator(`[data-section="${name}"]`);
test("R9 の持ち主は項目の中の欄で招き、1 つのボタンで招待のリンクを写し、招待の一覧に出す（#1545）", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${teamUrl}?item=members`);
  await expect(teamSection(page, "invitations").locator("[data-invitation]")).toHaveCount(2);
  const invite = teamSection(page, "invitations").locator('[data-part="invite"]');
  await invite.getByLabel("メールアドレス").fill("invited-1@example.com");
  await invite.getByRole("button", { name: "招待してリンクをコピー", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(note(page)).toHaveText("招待しました。リンクをコピーしたので、相手に送ってください");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(new RegExp(`/t/${TEAM_A}\\?invitation=inv_`));
  await expect(teamSection(page, "invitations").locator("[data-invitation]")).toHaveCount(3);
  await expect(teamSection(page, "invitations")).toContainText("invited-1@example.com");
  expect(await smallTargets(page)).toEqual([]);
});

// 設定の 3 つの区分の項目をすべて開き、中身の左端が項目名の左端にそろい、中身がはみ出さないことを確かめる（#685）
const WIDTHS = [1280, 390];
const SETTINGS_TABS = [`${DUMMY}/me`, `${DUMMY}/me/machines`, teamUrl];

// 開いた項目の、項目名と中身の左端の差と、中身の左右からはみ出した要素。中で横に流す欄（overflow が visible でない）の中は数えない
function measureOpenItem(id: string) {
  const row = document.querySelector(`main [data-item="${id}"]`)!;
  const name = row.querySelector(".nd-settings-name")!.getBoundingClientRect();
  const body = row.querySelector(".nd-settings-body")!;
  const box = body.getBoundingClientRect();
  const style = getComputedStyle(body);
  const left = box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
  const right = box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
  const clipped = (el: Element) => {
    for (let at = el.parentElement; at !== null && at !== body; at = at.parentElement) if (getComputedStyle(at).overflowX !== "visible") return true;
    return false;
  };
  const outside = [...body.querySelectorAll("*")]
    .filter((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1 || clipped(el)) return false;
      return rect.left < left - 1 || rect.right > right + 1;
    })
    .map((el) => `${el.tagName.toLowerCase()}.${el.className}`);
  return { gap: Math.abs(left - name.left), outside };
}

for (const url of SETTINGS_TABS) {
  test(`設定の区分で、開いた項目の中身の左端が項目名にそろい、中身もボタンと見出しの文言もはみ出さず、横のスクロールが出ない（${new URL(url).pathname}。#685・#690）`, async ({ page }) => {
    // 項目の数 × 2 つの幅を 1 件で測る。混んだ機械では、決まりの 30 秒に収まらない
    test.setTimeout(90_000);
    await page.goto(url);
    await expect(main(page).locator("[data-item]").first()).toBeVisible();
    const ids = await main(page).locator("[data-item]").evaluateAll((rows) => rows.filter((row) => row.querySelector(".nd-settings-body") !== null).map((row) => row.getAttribute("data-item")!));
    // 幅を変えると描き直しを待つので、幅は 1 回ずつだけ変え、その幅で項目を順にその場で開く
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 });
      for (const id of ids) {
        const head = main(page).locator(`[data-item="${id}"] .nd-settings-head`);
        if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
        const body = main(page).locator(`[data-item="${id}"] .nd-settings-body`);
        await expect(body).toBeVisible();
        // 読み込み中の印は回って外接の四角が広がるので、読み終えてから測る
        await expect(body.locator(".nd-spinner")).toHaveCount(0);
        // 幅を変えた直後は、枠のパネルが前の幅のまま残ることがあるので、落ち着くまで測り直す
        await expect(async () => {
          const measured = await page.evaluate(measureOpenItem, id);
          expect({ width, url, id, ...measured, gap: measured.gap <= 1 }).toEqual({ width, url, id, gap: true, outside: [] });
          expect({ width, url, id, labels: await overflowingLabels(page) }).toEqual({ width, url, id, labels: [] });
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${width} ${url} ${id}`).toBe(true);
        }).toPass({ timeout: 5_000 });
      }
    }
    // 開いた項目の見出しの帯とカードの上の文字の対比（#709）
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const { violations } = await new AxeBuilder({ page }).include("main .nd-settings-items").withRules(["color-contrast"]).analyze();
      expect(violations.flatMap((v) => v.nodes.map((n) => n.target.join(" "))), colorScheme).toEqual([]);
    }
  });
}

// メールアドレスの長いサインイン方法を 2 つ（#757）と、名前の長いチームを 1 つだけ持つ利用者で、本番の配信のページを開く
const LONG_NAME = `acme-${"long".repeat(20)}`;
async function openWithLongTexts(page: Page, path: string): Promise<void> {
  const login = (idp: string, is_current: boolean) => ({ ...SELF.logins[0]!, idp, subject: `acme-${idp}`, account_label: `operations.${"long".repeat(6)}.${idp}@example.com`, is_current });
  const one = (item: object) => ({ status: 200, json: [{ ok: true, item }] });
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) => {
      if (op === "users.get") return one({ ...SELF, logins: [login("google", true), login("github", false)] });
      if (op === "teams.list") return { status: 200, json: [listOf([{ team_id: TEAM_A, name: LONG_NAME, my_role: "owner" }])] };
      return op === "teams.get" ? one({ team_id: TEAM_A, name: LONG_NAME, version: 1, created_at: CREATED_AT }) : undefined;
    },
  });
  await signIn(page, path);
}

test("長いメールアドレスが 2 つあっても「設定済み」を 1 行で出し、「サインアウト」の左端を一覧にそろえる（#757）。幅 390 px でも、長いチームの名前を切らずに出す", async ({ page }) => {
  await openWithLongTexts(page, "/me");
  const state = main(page).locator('[data-item="logins"] [data-part="item-state"]');
  await expect(state).toHaveText("設定済み");
  // 描いた文字の行の数
  const lines = await state.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  });
  expect(lines).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const list = (await main(page).locator(".nd-settings-items").boundingBox())!;
  const signout = (await main(page).getByRole("button", { name: "サインアウト", exact: true }).boundingBox())!;
  expect(signout.x).toBe(list.x);

  await page.setViewportSize({ width: 390, height: 800 });
  await main(page).getByRole("navigation", { name: "設定の区分" }).getByRole("link", { name: "チーム" }).click();
  await expect(main(page).locator('[data-item="members"]')).toBeVisible();
  // 読み終わると、読み込み中に出した切り替えを描き直すので、読み終えてから測る
  await expect(main(page).locator('[data-state="rows"]').first()).toBeVisible();
  const current = main(page).locator('[data-part="team-select"] .nd-menu-button');
  await expect(current).toHaveText(`${LONG_NAME}オーナー`);
  const text = current.locator(".nd-menu-text");
  // 見えない要素の幅は 0 で、測っても確かめにならない。幅を変えた直後は描き直しがあるので、落ち着くまで測り直す
  await expect.poll(() => text.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await current.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
});

test("古い版の知らせが出ても、折り返して高くなっても、送っても、知らせとサイドバーの上端が、上端に固定したヘッダーの下端にそろう（#757・#760）", async ({ page }) => {
  const edges = () =>
    page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      const notice = box(".nd-update");
      // パネルの配置（640 px 以上）では、知らせは組のタブの列のすぐ下から始まる。タブの列と、タブの列を持たないサイドバーの上端は、ヘッダーの下端にそろう
      const strip = box(".nd-panels .dv-groupview:has(.nd-body) > .dv-tabs-and-actions-container");
      const top = strip?.bottom ?? box(".nd-header")!.bottom;
      return {
        noticeTop: notice?.top ?? top,
        noticeHeight: notice?.height ?? 0,
        headerTop: box(".nd-header")!.top,
        headerBottom: top,
        stripGap: strip === undefined ? 0 : strip.top - box(".nd-header")!.bottom,
        sideGap: box(".nd-side")!.top - box(".nd-header")!.bottom,
        sideBottom: box(".nd-side")!.bottom,
        bar: box(".nd-bar")!.top,
      };
    });
  const expectJoined = async () => {
    await expect.poll(async () => ((e) => [e.headerTop, e.stripGap, e.noticeTop - e.headerBottom, e.sideGap, e.sideBottom - e.bar].map(Math.round))(await edges())).toEqual([0, 0, 0, 0, 0]);
  };
  await openWithLongTexts(page, "/me");
  await expect(main(page).locator('[data-item="logins"]')).toBeVisible();
  await expectJoined();

  await stubUpdateWaiting(page);
  // この版では読めない応答を返す
  await page.route("https://api.example.com/v1/allowed_domains/list", (route) =>
    route.request().method() === "OPTIONS" ? route.fallback() : route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, json: [{ unexpected: true }] }),
  );
  await page.reload();
  await expect(page.locator(".nd-update")).toBeVisible();
  await expectJoined();
  const { noticeHeight } = await edges();
  // 文が長いときと同じく、知らせを折り返させる
  await page.locator(".nd-update > span").first().evaluate((el) => (el.textContent = "長い知らせ".repeat(60)));
  await expectJoined();
  expect((await edges()).noticeHeight).toBeGreaterThan(noticeHeight);
  // 本文の列で上に留めるものが使う高さも、折り返した後の高さに変わる
  const passed = () => page.evaluate(() => parseFloat(document.documentElement.style.getPropertyValue("--nd-update-height")));
  await expect.poll(async () => Math.abs((await passed()) - (await edges()).noticeHeight)).toBeLessThan(1);
  await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, (document.querySelector(".nd-panels .nd-body") ?? document.documentElement).scrollHeight));
  await expectJoined();
});

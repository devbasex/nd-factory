import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { paneled } from "./support/panel.ts";

// サイドバー（左ペイン）の開閉と幅（docs/nd-factory/detail/web-navigation.md の「左ペインの開閉と幅」）。中身の切り替えは activity-bar.spec.ts が見る

const DUMMY = "http://localhost:4174";
// 前に開閉と幅を置いていたキー。今は配置と同じ値（nd-panel-layout）に覚え、無ければここから引き継ぐ
const KEY = "nd-side-pane";
const A11Y_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const side = (page: Page) => page.locator(".nd-side");
const sessions = (page: Page) => page.locator(".nd-sessions");
// 左端に固定するアクティビティバーの幅（tokens.json の size.activity）
const BAR = 48;
const divider = (page: Page) => page.getByRole("separator", { name: "左ペインの幅" });
// 今の中身のアイコン。押すたびに開閉する
const icon = (page: Page) => page.getByRole("toolbar", { name: "アクティビティバー" }).getByRole("button", { name: "セッション", exact: true });
const boxOf = async (page: Page, selector: string) => (await page.locator(selector).boundingBox())!;
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

// サイドバーの幅。畳んでいれば 0（パネルの配置では文書から外れる）
const sideWidth = async (page: Page) => ((await side(page).isVisible()) ? (await side(page).boundingBox())!.width : 0);

// サイドバーが幅 width で（畳んでいれば 0）アクティビティバーの右に出て、本文がその右端からページの右端まで続く
async function expectSide(page: Page, width: number): Promise<void> {
  // パネルの配置は、左ペインの幅が変わった次の描画で本文を並べ直すので、左ペインと本文がそろうまで一緒に見直す
  await expect
    .poll(async () => {
      const [pane, body] = [await sideWidth(page), await page.locator(".nd-body").boundingBox()];
      return [pane, body?.x, body?.width];
    })
    .toEqual([width, BAR + width, page.viewportSize()!.width - BAR - width]);
}

async function openConversation(page: Page, search = ""): Promise<void> {
  await page.goto(`${DUMMY}/`);
  const href = await page.locator(".nd-sessions [data-local-session] a").first().getAttribute("href");
  await page.goto(`${DUMMY}${href}${search}`);
  await expect(page.locator("main .nd-chat-flow > li").first()).toBeVisible();
}

// 分割線を x まで動かして離す
async function dragTo(page: Page, x: number): Promise<void> {
  const box = (await side(page).boundingBox())!;
  await page.mouse.move(box.x + box.width, 400);
  await page.mouse.down();
  await page.mouse.move(x, 400, { steps: 4 });
  await page.mouse.up();
}

test.describe("PC の幅", () => {
  test.skip(({ viewport }) => viewport!.width !== 1280, "PC の幅だけで見る");

  test("アイコン・Ctrl B・検索・コマンドで閉じて本文を広げ、元の幅で開く", async ({ page }, testInfo) => {
    await openConversation(page);
    await expectSide(page, 270);
    const shot = async (name: string) => {
      const path = testInfo.outputPath(`${name}.png`);
      await page.screenshot({ path });
      await testInfo.attach(name, { path, contentType: "image/png" });
    };
    await shot("side-pane-open-1280");

    await icon(page).click();
    await expect(sessions(page)).toBeHidden();
    await expect(divider(page)).toBeHidden();
    await expectSide(page, 0);
    expect((await boxOf(page, ".nd-bar")).width).toBe(1280);
    expect([await fits(page), await smallTargets(page), await overflowingLabels(page)]).toEqual([true, [], []]);
    await shot("side-pane-closed-1280");
    // 閉じていても、新しいセッションを始められる
    await page.getByRole("toolbar").getByRole("button", { name: "新しいセッション" }).click();
    await expect(page.getByRole("dialog", { name: "新しいセッション" })).toBeVisible();
    await page.keyboard.press("Escape");
    await icon(page).click();
    await expectSide(page, 270);

    await page.keyboard.press("Control+b");
    await expectSide(page, 0);
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox").fill("サイドバー");
    await page.getByRole("option", { name: "サイドバーを開く" }).click();
    await expectSide(page, 270);
  });

  // パネルの配置（1024 px 以上）では、左ペインの幅を配置の境目で変える（panel-layout.md の「動かし方」）。上限は置かず、会話の組の下限で止まる
  test("配置の境目のドラッグと矢印キーで幅が変わって下限で止まる", async ({ page }) => {
    await openConversation(page);
    await expect(divider(page)).toHaveCount(0);
    const sash = page.getByRole("separator", { name: "パネルの境目" }).first();
    await dragTo(page, BAR + 350);
    await expectSide(page, 350);
    await dragTo(page, 20);
    await expectSide(page, 200);
    await sash.focus();
    await page.keyboard.press("ArrowRight");
    await expectSide(page, 216);
    await expect(sash).toHaveAttribute("aria-valuenow", "216");
    await page.keyboard.press("ArrowLeft");
    await expectSide(page, 200);
    await page.keyboard.press("End");
    // 会話の組を下限（欄の 400 px と余白）まで狭めた所で止まる
    await expectSide(page, 1280 - BAR - 464);
  });

  test("再読み込みと、別のページへ移った後も、開閉と幅を保つ", async ({ page }) => {
    await openConversation(page);
    await dragTo(page, BAR + 360);
    await page.reload();
    await expectSide(page, 360);
    await icon(page).click();
    await page.reload();
    await expect(icon(page)).toHaveAttribute("aria-pressed", "false");
    await expectSide(page, 0);
    await page.goto(`${DUMMY}/me`);
    await expectSide(page, 0);
    await icon(page).click();
    await expectSide(page, 360);
  });

  test("前のキーに覚えた開閉と幅で開き、配置と同じ値へ移して、読み直しても残る", async ({ page }) => {
    await openConversation(page);
    await page.evaluate(([key, value]) => {
      localStorage.clear();
      localStorage.setItem(key!, value!);
    }, [KEY, JSON.stringify({ open: false, width: 350 })]);
    await page.reload();
    await expectSide(page, 0);
    const kept = () => page.evaluate((key) => [localStorage.getItem(key), (JSON.parse(localStorage.getItem("nd-panel-layout") ?? "{}") as { side?: unknown }).side], KEY);
    await expect.poll(kept).toEqual([null, { open: false, width: 350, kind: "session" }]);
    await page.reload();
    await expectSide(page, 0);
    await icon(page).click();
    await expectSide(page, 350);
    await page.reload();
    await expectSide(page, 350);
  });

  test("開いた状態と閉じた状態のどちらも、明暗で WCAG 2.2 AA の当たりが無い", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await openConversation(page);
    for (const open of [true, false]) {
      if (!open) await icon(page).click();
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        const { violations } = await new AxeBuilder({ page }).withTags(A11Y_TAGS).analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), `${open} ${colorScheme}`).toEqual([]);
      }
    }
  });
});

// ロゴがヘッダーの先頭にあり、ロゴの左にも、右のすぐ隣にも、開閉と一覧のボタンが無い（すぐ右はチームの切り替え）。
// チームの切り替えは、会話の本文より後にチームの一覧を読み終えてから出るので、並びはそれが出るまで見直す
async function expectLogoFirst(page: Page): Promise<void> {
  await expect(async () => {
    const items = await page.locator("header a:visible, header button:visible").evaluateAll((all) =>
      all
        .map((e) => ({ name: e.getAttribute("data-nav") ?? e.getAttribute("data-part") ?? e.parentElement!.className, box: e.getBoundingClientRect() }))
        .filter(({ box }) => box.top < 48)
        .sort((a, b) => a.box.left - b.box.left)
        .map(({ name }) => name),
    );
    expect(items[0]).toBe("home");
    // モードの切り替えはやめたので、ロゴのすぐ右がチームの切り替え（#1596）
    expect(items[1]).toContain("nd-teams");
  }).toPass({ timeout: 5_000 });
  await expect(page.locator("header").getByRole("button", { name: /左ペインを|^セッション$/ })).toHaveCount(0);
}

test("ロゴはヘッダーの先頭にあって開閉で動かず、マウスとキーボードで開閉してもフォーカスがアイコンに残る（#750）", async ({ page }) => {
  await openConversation(page);
  await expectLogoFirst(page);
  if (page.viewportSize()!.width < 640) return;
  const logo = await boxOf(page, ".nd-logo");
  const toggles = [(button: ReturnType<typeof icon>) => button.click(), () => page.keyboard.press("Enter"), () => page.keyboard.press("Space"), () => page.keyboard.press("Control+b")];
  for (const toggle of toggles) {
    await toggle(icon(page));
    await expect(sessions(page)).toBeHidden();
    await expect(icon(page)).toBeFocused();
    await expectLogoFirst(page);
    expect(await boxOf(page, ".nd-logo")).toEqual(logo);
    // 閉じている間も、ヘッダーに「承認待ち・問い合わせ」の入口が残り、対応を待つものの数が見え、読み上げられる（#994）
    const waiting = page.locator('.nd-header [data-nav="waiting"]');
    await expect(waiting).toBeVisible();
    await expect(waiting.locator("[data-count]")).toBeVisible();
    await expect(waiting).toHaveAccessibleDescription(/\d/);
    await expect(page.locator('[data-nav="waiting"]:visible')).toHaveCount(1);

    await toggle(icon(page));
    await expect(sessions(page)).toBeVisible();
    await expect(icon(page)).toBeFocused();
    expect(await boxOf(page, ".nd-logo")).toEqual(logo);
  }
});

test("スマートフォンの幅では、「セッション」を画面の下端の帯に留め、入力欄に重ねない。高さが低ければヘッダーの右端に置く（#750）", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅だけで見る");
  await openConversation(page);
  const list = page.getByRole("link", { name: "セッション", exact: true });
  const box = (await list.boundingBox())!;
  // 会話では、モデルとコンテキストの行の左に並べて 1 行にする（#951）
  expect([box.x, box.y + box.height]).toEqual([0, 780]);
  expect(box.width).toBeLessThan(180);
  const field = await boxOf(page, ".nd-composer-box");
  expect(field.y + field.height).toBeLessThanOrEqual(box.y + 1);

  // 補助パネルが画面を覆っている間は、資料に場所を譲る
  const url = new URL(page.url());
  await page.goto(`${url.href}?panel=queue`);
  await expect(page.locator(".nd-panel")).toBeVisible();
  await expect(list).toBeHidden();
  const panel = await boxOf(page, ".nd-panel");
  expect(panel.y + panel.height).toBe(780);
  await page.goto(url.href);
  await expect(list).toBeVisible();

  await page.setViewportSize({ width: 568, height: 320 });
  const [low, waiting] = [(await list.boundingBox())!, await boxOf(page, '.nd-header > [data-nav="waiting"]')];
  expect(low.x).toBeGreaterThanOrEqual(waiting.x + waiting.width);
  await expectLogoFirst(page);

  await list.click();
  await expect(sessions(page)).toBeVisible();
  // 一覧の上でも帯を残し、今いる所の印を付ける
  await expect(list).toHaveAttribute("aria-current", "page");
});

for (const [name, saved] of [
  ["閉じた状態", { open: false, width: 270 }],
  ["最大の幅", { open: true, width: 480 }],
] as const) {
  for (const panel of ["queue", "approval"]) {
    test(`左ペインが${name}でも、補助パネル（${panel}）と下端の帯が、左ペインにも会話にも重ならない`, async ({ page }) => {
      test.skip(page.viewportSize()!.width < 640, "左ペインを横に並べる幅だけで見る");
      await openConversation(page);
      await page.addInitScript(([key, value]) => {
        localStorage.clear();
        localStorage.setItem(key!, value!);
      }, [KEY, JSON.stringify(saved)]);
      const url = new URL(page.url());
      url.searchParams.set("panel", panel);
      await page.goto(url.href);
      await expect(page.locator(".nd-panel")).toBeVisible();
      // パネルの配置は窓を狭めると右の組から縮め、広げても左ペインを覚えた幅へは戻さないので、広い方から見る
      for (const width of page.viewportSize()!.width === 1280 ? [1280, 1024] : [640, 768]) {
        await page.setViewportSize({ width, height: 800 });
        // パネルの配置は、窓の大きさの変化を受けてから並べ直す
        await expect.poll(async () => Math.round(((await page.locator(".nd-panel").boundingBox())?.x ?? 0) + ((await page.locator(".nd-panel").boundingBox())?.width ?? 0))).toBe(width);
        const [box, bar] = [await boxOf(page, ".nd-panel"), await boxOf(page, ".nd-bar")];
        const pane = await sideWidth(page);
        const left = BAR + pane;
        if (!saved.open) expect(pane).toBe(0);
        // 1024 px では、アクティビティバー・会話・パネルの下限を残した幅まで、サイドバーを縮める（#955）。
        // パネルの配置（1024 px 以上）では、覚えた幅のまま置き、足りなければ配置が左ペインの組を縮める
        else expect(pane).toBeCloseTo(width === 1024 ? 1024 - BAR - 464 - 280 : paneled({ width }) ? saved.width : Math.min(480, Math.max(270, width * 0.4)), 1);
        expect(box.x).toBeGreaterThanOrEqual(left);
        expect(Math.round(box.x + box.width)).toBe(width);
        expect(box.y + box.height).toBeLessThanOrEqual(bar.y + 0.5);
        expect([bar.x, bar.width, bar.y + bar.height]).toEqual([0, width, 800]);
        // 会話の横に並ばない幅（1024 px 未満）のパネルは、会話を隠して本文の場所の全体に出す
        if (width < 1024) {
          expect(Math.abs(box.x - left)).toBeLessThan(0.5);
          await expect(page.locator(".nd-local-main")).toBeHidden();
        } else {
          const main = await boxOf(page, ".nd-local-main");
          expect(main.x).toBeGreaterThanOrEqual(left);
          expect(main.width).toBeGreaterThanOrEqual(400);
          expect(main.x + main.width).toBeLessThanOrEqual(box.x + 0.5);
        }
        expect(await fits(page)).toBe(true);
      }
    });
  }
}

test("スマートフォンの幅では、閉じて広げた値を覚えていても、開閉の操作を出さず、一覧を全幅で出す", async ({ page }) => {
  test.skip(page.viewportSize()!.width >= 640, "スマートフォンの幅だけで見る");
  const layout = async () => {
    await page.goto(`${DUMMY}/approvals`);
    await expect(page.locator("main h1")).toBeVisible();
    await page.locator('[data-nav="list"]').click();
    await expect(side(page)).toBeVisible();
    await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
    // 本文の高さは読み込み中と読み終わりで違うので、読み終わってから測る
    await expect(page.locator("main")).toContainText("一覧からセッションを選んでください");
    return page.evaluate(() =>
      [...document.querySelectorAll(".nd-header, .nd-header > *, .nd-side, .nd-side > *, .nd-body")]
        .filter((e) => e.checkVisibility())
        .map((e) => [e.className, e.getBoundingClientRect().toJSON()]),
    );
  };
  const before = await layout();
  await page.evaluate(([key, value]) => localStorage.setItem(key!, value!), [KEY, JSON.stringify({ open: false, width: 480 })]);
  expect(await layout()).toEqual(before);
  for (const hidden of [".nd-activity-bar", ".nd-side-divider"]) await expect(page.locator(hidden).filter({ visible: true })).toHaveCount(0);
  expect((await side(page).boundingBox())!.width).toBe(360);
  await page.keyboard.press("Control+b");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox").fill("サイドバー");
  await expect(page.getByRole("option")).toHaveCount(0);
  expect(await page.evaluate((key) => localStorage.getItem(key), KEY)).toBe(JSON.stringify({ open: false, width: 480 }));
});

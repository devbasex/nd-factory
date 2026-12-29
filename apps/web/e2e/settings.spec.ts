import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";
import { stubUpdateWaiting } from "./support/update-waiting.ts";

// 設定のページのうち、本物のブラウザーでだけ分かること（フォーカスの移り・はみ出し・色）と、招待の主な流れを確かめる。
// 項目ごとの文・確認・送る値・役割ごとの出し分けは test/ の単体テスト（me-screen・me-machines・team-screen・project-settings など）が見る

const DUMMY = "http://localhost:4174";

const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });

test.skip(({ viewport }) => viewport!.width !== 1280, "幅はテストの中で変えるので、1 つの枠だけで見る");

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

// 設定の「プロジェクト」の、プロジェクトの設定（R28）と作る欄（R27）（旧 R8・R10。#28 の受け入れ条件 20）。
// 見本のプロジェクトとチーム（packages/contracts/src/operations/projects.ts・teams.ts）
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const settingsUrl = `${DUMMY}/p/${PROJECT_A}/settings`;
const projectPane = (page: Page) => main(page).locator('[data-settings="projects"]');
const note = (page: Page) => main(page).locator('[data-part="note"]:visible');

test("プロジェクトの設定の最後の行に「危険な操作」の枠を赤で分けて出し、名前を打って確定すると永久にアーカイブする（#730）", async ({ page }) => {
  await page.goto(`${settingsUrl}?item=danger`);
  const project = projectPane(page);
  const danger = project.locator("[data-section]").last();
  await expect(danger).toHaveAttribute("data-section", "danger");
  await expect(project.locator('[data-item="danger"] .nd-settings-head')).toHaveText("危険な操作元に戻せない操作");
  const archive = danger.getByRole("button", { name: "永久にアーカイブ", exact: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const red = { light: { border: "rgb(207, 34, 46)", button: "rgb(207, 34, 46)" }, dark: { border: "rgb(248, 81, 73)", button: "rgb(209, 48, 45)" } }[colorScheme];
    await expect(danger).toHaveCSS("border-top-color", red.border);
    await expect(archive).toHaveCSS("background-color", red.button);
  }
  await page.emulateMedia({ colorScheme: "light" });
  expect(await smallTargets(page)).toEqual([]);

  await archive.click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "永久にアーカイブ", exact: true });
  await expect(confirm).toHaveCSS("background-color", "rgb(207, 34, 46)");
  await confirm.click();
  await expect(dialog).toContainText("プロジェクトの名前と一致しません");
  await dialog.getByLabel("確認のため、プロジェクトの名前「acme-web」を入力してください").fill("acme-web");
  await confirm.click();
  await expect(page).not.toHaveURL(new RegExp("/settings"));
});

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

// R9 チーム（#28 の Task 19）。見本のチーム・席・招待（packages/contracts/src/operations/teams.ts）。
// 招待のリンクの見本の招待は、受ける前の teams.list に無いチーム（acme-guest-1）への招待
const INVITED_TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a020";
const INVITATION = "inv_01935b4e-7c2a-7d10-8f3e-00000000b201";
const teamUrl = `${DUMMY}/t/${TEAM_A}`;
const teamSection = (page: Page, name: string) => main(page).locator(`[data-section="${name}"]`);
const MANAGE = ["名前を変更", "招待してリンクをコピー", "削除", "プロジェクトから削除", "メンバーにする", "オーナーにする", "取り下げる", "受け入れる", "プロジェクトを作成"];

test("R9 を招待のリンクから開くと招待を受ける操作だけを出し、受けると invitation を外した R9 に移る", async ({ page }) => {
  await page.goto(`${DUMMY}/t/${INVITED_TEAM}?invitation=${INVITATION}`);
  await expect(button(page, "招待を承認")).toBeVisible();
  await expect(main(page).locator("[data-section]")).toHaveCount(0);
  await button(page, "招待を承認").click();

  await expect(page).toHaveURL(`${DUMMY}/t/${INVITED_TEAM}`);
  await expect(teamSection(page, "name")).toContainText("acme-guest-1");
  // 加わったチームをヘッダーで選べ、アカウントのメニューの「チーム」で開く。役割（メンバー）で出し分ける（#1558）
  await page.locator(".nd-teams > button").click();
  await page.locator(`.nd-teams [data-team="${INVITED_TEAM}"]`).click();
  await page.locator(".nd-account:visible > button").click();
  await page.locator(".nd-account:visible a", { hasText: "チーム" }).click();
  await expect(page).toHaveURL(`${DUMMY}/t/${INVITED_TEAM}`);
  await expect(teamSection(page, "name")).toContainText("acme-guest-1");
  for (const name of MANAGE) await expect(button(page, name)).toHaveCount(0);
});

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

// 設定の「チーム」の一番上のチームの切り替え（#684）
const picker = (page: Page) => main(page).locator('[data-part="team-select"]');

// 席のあるチームが 1 つだけで、名前が長い利用者。作り物の API から返す
const LONG_NAME = `acme-${"long".repeat(20)}`;
const ONE_TEAM = { team_id: TEAM_A, name: LONG_NAME, my_role: "owner" };

test("R9 はチームが 1 つでも名前と役割と「チームを作る」を出し、幅 390 px でも名前を切らずに出す", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) =>
      op === "teams.list"
        ? { status: 200, json: [listOf([ONE_TEAM])] }
        : op === "teams.get"
          ? { status: 200, json: [{ ok: true, item: { team_id: TEAM_A, name: LONG_NAME, version: 1, created_at: "2026-01-01T00:00:00.000Z" } }] }
          : undefined,
  });
  await signIn(page, `/t/${TEAM_A}?item=members`);
  // 読み終わると、読み込み中に出した切り替えを描き直すので、読み終えてから測る
  await expect(main(page).locator('[data-state="rows"]').first()).toBeVisible();
  const current = picker(page).locator(".nd-menu-button");
  await expect(current).toHaveText(`${LONG_NAME}オーナー`);
  // 名前は折り返して、はみ出さずに読める。見えてから測る（見えない要素の幅は 0 で、測っても確かめにならない）
  const text = current.locator(".nd-menu-text");
  await expect(text).toBeVisible();
  expect(await text.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await current.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
  await current.click();
  await expect(picker(page).locator("[data-team]")).toHaveText([`${LONG_NAME}オーナー`]);
  await expect(picker(page).getByRole("button", { name: "チームを作成", exact: true })).toBeVisible();
  await expect(picker(page).getByRole("button", { name: "すべてのチーム" })).toHaveCount(0);
});

// 設定の「チーム」の利用量と上限・監査ログ（旧 R12・R13。#28 の受け入れ条件 18）。見本のチームの値
// （packages/contracts/src/operations/usage.ts・delegations.ts）

// 設定の 3 つの区分の項目をすべて開き、中身の左端が項目名の左端にそろい、中身がはみ出さないことを確かめる（#685）
const WIDTHS = [1280, 768, 390];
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

// 1 件で項目を順に開くので、区分ごとに分けて短く保つ（#879）
for (const url of SETTINGS_TABS) {
  test(`設定の区分で、開いた項目の中身の左端が項目名にそろい、中身もボタンと見出しの文言もはみ出さず、横のスクロールが出ない（${new URL(url).pathname}。#685・#690）`, async ({ page }) => {
    // 幅ごとに置き直すので、混んだ機械では既定の 30 秒に収まらないことがある
    test.setTimeout(90_000);
    await page.goto(url);
    await expect(main(page).locator("[data-item]").first()).toBeVisible();
    const ids = await main(page).locator("[data-item]").evaluateAll((rows) => rows.filter((row) => row.querySelector(".nd-settings-body") !== null).map((row) => row.getAttribute("data-item")!));
    for (const id of ids) {
      // 項目はその場で開く。ページを開き直すと、項目の数だけ読み直して長くなる
      const head = main(page).locator(`[data-item="${id}"] .nd-settings-head`);
      if ((await head.getAttribute("aria-expanded")) !== "true") await head.click();
      const body = main(page).locator(`[data-item="${id}"] .nd-settings-body`);
      for (const width of WIDTHS) {
        await page.setViewportSize({ width, height: 800 });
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
  });
}

// 開いた項目の見出しの帯と中身のカード（#709）。描いた色から、帯の背景・閉じた見出しの背景・カードの枠と背景・開閉の印の向き・
// 帯とカードの上の文字の対比を測る
function measureAccordion(id: string) {
  const luminance = (rgb: string) => {
    const [r, g, b] = (rgb.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map((v) => Number(v) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return Math.round(((light! + 0.05) / (dark! + 0.05)) * 100) / 100;
  };
  // 変数の値を色に解いて比べる
  const resolve = (value: string) => {
    const probe = document.createElement("span");
    probe.style.color = value;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  };
  const row = document.querySelector(`main [data-item="${id}"]`)!;
  const head = row.querySelector(".nd-settings-head")!;
  const body = row.querySelector(".nd-settings-body")!;
  const card = getComputedStyle(row);
  const band = getComputedStyle(head).backgroundColor;
  const closed = [...document.querySelectorAll('main .nd-settings-head[aria-expanded="false"]')].map((el) => getComputedStyle(el).backgroundColor);
  const texts = [...head.querySelectorAll("strong, small")].map((el) => contrast(getComputedStyle(el).color, band));
  const bodyTexts = [...body.querySelectorAll("p, label, dt, dd, li, strong")]
    .filter((el) => el.checkVisibility() && getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)")
    .map((el) => contrast(getComputedStyle(el).color, card.backgroundColor));
  return {
    band: band === resolve("var(--color-primary-soft)"),
    closedTransparent: closed.every((c) => c === "rgba(0, 0, 0, 0)"),
    cardBorder: card.borderTopColor === resolve("var(--color-border)") && parseFloat(card.borderTopLeftRadius) > 0,
    cardSurface: card.backgroundColor === resolve("var(--color-surface)"),
    chevronOpen: getComputedStyle(head, "::after").transform,
    chevronClosed: [...document.querySelectorAll('main .nd-settings-head[aria-expanded="false"]')].map((el) => getComputedStyle(el, "::after").transform)[0],
    lowText: [...texts, ...bodyTexts].filter((ratio) => ratio < 4.5),
  };
}

test("設定の開いた項目は、見出しの帯に色が付き、中身は枠と角丸のカードになり、明暗の両方で文字の対比が AA を満たし、崩れない（#709）", async ({ page }) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.goto(`${DUMMY}/me`);
    const first = main(page).locator("[data-item]").first();
    await expect(first).toBeVisible();
    const id = (await first.getAttribute("data-item"))!;
    const head = first.locator(".nd-settings-head");
    await expect(head).toHaveAttribute("aria-expanded", "false");
    await head.click();
    await expect(head).toHaveAttribute("aria-expanded", "true");
    await expect(first.locator(".nd-settings-body .nd-spinner")).toHaveCount(0);
    // ホバーの色の移りを待たずに測るため、ポインターを見出しの外へ出す
    await page.mouse.move(0, 0);
    const measured = await page.evaluate(measureAccordion, id);
    expect({ colorScheme, ...measured, chevron: measured.chevronOpen !== measured.chevronClosed }).toEqual({
      colorScheme,
      band: true,
      closedTransparent: true,
      cardBorder: true,
      cardSurface: true,
      chevronOpen: measured.chevronOpen,
      chevronClosed: measured.chevronClosed,
      chevron: true,
      lowText: [],
    });
    expect(await overflowingLabels(page), colorScheme).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), colorScheme).toBe(true);
    // もう一度押すと閉じ、帯の色が消える
    await head.click();
    await expect(head).toHaveAttribute("aria-expanded", "false");
  }
});

// 上の一律の検査は見本のページを開き、フィーチャートグル guide.kids_mode が Off なので、この 2 つの項目を通らない（#3303）
test("「チャイルドモード」の約束のカードと「子ども」の一覧と欄は、PC と 390 px の幅、明るい配色と暗い配色ではみ出さずに使える（#3303）", async ({ page }) => {
  let allowed = false;
  const child = (n: number, over = {}) => ({ user_id: `usr_01935b4e-7c2a-7d10-8f3e-00000000b30${n}`, nickname: "あ".repeat(12), birth_year: 2015, birth_month: 12, stage: "junior_familiar", stage_fixed: true, added_at: CREATED_AT, version: 1, ...over });
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op, request) => {
      if (op === "feature_flags.get") return { status: 200, json: [{ ok: true, item: { flags: [{ name: "guide.kids_mode", on: true }] } }] };
      if (op === "teams.list") return { status: 200, json: [listOf([ONE_TEAM])] };
      if (op === "teams.get") return { status: 200, json: [{ ok: true, item: { team_id: TEAM_A, name: "acme", version: 1, created_at: CREATED_AT, ...(allowed ? { child_mode: true } : {}) } }] };
      if (op === "children.list") return { status: 200, json: [listOf(request.postData()?.includes('"removed"') === true ? [child(3, { restore_until: "2026-02-01T00:00:00.000Z" })] : [child(1), child(2)])] };
      return undefined;
    },
  });
  const measure = async (id: string, opened: string) => {
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
        await expect(async () => {
          const at = `${id} ${width} ${colorScheme}`;
          expect(await main(page).locator(`[data-part="${opened}"]`).count(), at).toBe(1);
          expect((await page.evaluate(measureOpenItem, id)).outside, at).toEqual([]);
          expect(await overflowingLabels(page), at).toEqual([]);
          expect(await smallTargets(page), at).toEqual([]);
          expect((await page.evaluate(measureAccordion, id)).lowText, at).toEqual([]);
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), at).toBe(true);
        }).toPass({ timeout: 5_000 });
      }
    }
  };
  await signIn(page, `/t/${TEAM_A}?item=child-mode`);
  await teamSection(page, "child-mode").getByLabel("チャイルドモードを許す").click();
  await expect(main(page).locator('[data-part="promise"]')).toBeVisible();
  await measure("child-mode", "promise");

  allowed = true;
  // 狭い幅から広げると、枠がパネルを並べ直して中身を作り直すので、広い幅で開き直す
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/t/${TEAM_A}?item=children`);
  const children = teamSection(page, "children");
  await expect(children.locator("[data-removed-child]")).toHaveCount(1);
  await children.locator("[data-child]").first().getByRole("button", { name: "変更", exact: true }).click();
  await expect(children.locator('[data-part="edit-child"]')).toBeVisible();
  await measure("children", "edit-child");
});

// メールアドレスの長いサインイン方法を 2 つ持つ利用者で、本番の配信の R14 を開く（#757）
async function openMeWithLongEmails(page: Page): Promise<void> {
  const login = (idp: string, is_current: boolean) => ({ idp, subject: `acme-${idp}`, account_label: `operations.${"long".repeat(6)}.${idp}@example.com`, is_current, bound_auth_time: CREATED_AT, delete_pending: false });
  const item = { user_id: USER_ID, display_name: "acme", locale: "ja", conversation_language: "ja", time_zone: "Asia/Tokyo", color_theme: "standard", created_at: CREATED_AT, logins: [login("google", true), login("github", false)], version: 1 };
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) => (op === "users.get" ? { status: 200, json: [{ ok: true, item }] } : undefined),
  });
  await signIn(page, "/me");
  await expect(main(page).locator('[data-item="logins"]')).toBeVisible();
}

test("R14 は、長いメールアドレスが 2 つあっても「設定済み」を 1 行で出し、「サインアウト」の左端を一覧の左端にそろえる（#757）", async ({ page }) => {
  await openMeWithLongEmails(page);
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
  const signout = (await button(page, "サインアウト").boundingBox())!;
  expect(signout.x).toBe(list.x);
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
  await openMeWithLongEmails(page);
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

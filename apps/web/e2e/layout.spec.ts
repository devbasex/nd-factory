import { UNSERVED_OPERATIONS } from "@nd-factory/contracts/operations";
import { expect, type Locator, test } from "@playwright/test";
import { smallTargets } from "./support/measure.ts";

// 幅ごとの枠の並べ方と、押せる要素の大きさの確認

const DUMMY = "http://localhost:4174";

for (const [width, narrow] of [
  [639, true],
  [640, false],
  [1024, false],
] as const) {
  test(`幅 ${width} px では、${narrow ? "一覧と画面を 1 つずつ出し、帯を出さない" : "左の列と画面を並べ、下端に帯を出す"}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${DUMMY}/approvals`);
    const items = page.locator("header [data-nav]:visible");
    await expect(page.locator("main h1")).toBeVisible();
    // ロゴの右にモードの切り替えを置く。スマートフォンのチャットモードでは、移る先の「ミッション」だけを出す（mission-mode.md の「切り替え」）
    // スマートフォンの下端の帯には、一覧へ戻るボタンの右に「新しいセッション」を並べる（fewer-actions.md の「スマートフォンの下端の帯」）
    expect(await items.evaluateAll((all) => all.map((e) => e.getAttribute("data-nav")))).toEqual(narrow ? ["home", "mode-mission", "search", "waiting", "account", "list", "new-session"] : ["home", "mode-mission", "mode-chat", "search"]);
    // 「承認待ち・問い合わせ」の入口は、どの幅でも 1 か所だけにする（#994）
    await expect(page.locator('[data-nav="waiting"]:visible')).toHaveCount(1);
    const header = (await page.locator("header").first().boundingBox())!;
    expect([header.x, header.y, header.width]).toEqual([0, 0, width]);
    const side = page.locator(".nd-side");
    const bar = page.locator(".nd-bar");
    if (narrow) {
      await expect(side).toBeHidden();
      await expect(bar).toBeHidden();
      await page.locator('[data-nav="list"]').click();
      await expect(side).toBeVisible();
      return;
    }
    const [left, main, foot] = [(await side.boundingBox())!, (await page.locator("main").boundingBox())!, (await bar.boundingBox())!];
    expect(left.x).toBe(0);
    expect(main.x).toBeGreaterThanOrEqual(left.x + left.width);
    expect([foot.width, Math.round(foot.y + foot.height)]).toEqual([width, 800]);
    expect(Math.round(left.y + left.height)).toBeLessThanOrEqual(Math.round(foot.y));
  });
}

test("チームの切り替えとアカウント欄を開いても、押せる要素は下限の大きさ以上で、画面からはみ出さない", async ({ page }) => {
  await page.goto(`${DUMMY}/`);
  await expect(page.locator(".nd-sessions [data-local-session]").first()).toBeVisible();
  // 読み終えた印は、チームの切り替えではチームの名前、アカウント欄では「チーム」の行（#1558）
  for (const [menu, loaded] of [
    [".nd-teams", "acme-lab"],
    [".nd-account", "チーム"],
  ] as const) {
    await page.locator(`${menu} > button`).click();
    const panel = page.locator(`${menu} .nd-menu-panel`);
    await expect(panel).toBeVisible();
    await expect(panel.getByText(loaded, { exact: true }).first()).toBeVisible();
    expect(await smallTargets(page)).toEqual([]);
    const box = (await panel.boundingBox())!;
    const view = page.viewportSize()!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
  }
});

test("下限より小さいボタンは、大きさの確認が返す", async ({ page }) => {
  const min = page.viewportSize()!.width < 640 ? 44 : 32;
  await page.setContent(`<meta name="viewport" content="width=device-width"><button style="width:${min - 4}px;height:${min}px;padding:0">a</button><button style="width:${min}px;height:${min}px;padding:0">b</button>`);
  expect(await smallTargets(page)).toEqual([`BUTTON a ${min - 4}x${min}`]);
});

// 指で触れるものがある端末は、幅が広くても 44 px のままにする（タブレットと、タッチの付いた PC）
test.describe("指で触れる端末", () => {
  test.use({ hasTouch: true });
  test("押せる要素は、どの幅でも 44 px 以上", async ({ page }) => {
    await page.goto(`${DUMMY}/`);
    const button = page.locator(".nd-teams > button");
    await expect(button).toBeVisible();
    test.skip(!(await page.evaluate(() => matchMedia("(any-pointer: coarse)").matches)), "このブラウザーは指の入力を真似できない");
    expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await smallTargets(page)).toEqual([]);
  });
});

// 最後の欄とボタンの並びの間の空き（#683）。8 px は、フォーカスの枠（2 px の線と 2 px の隙間）が両側から出ても重ならない幅
const MIN_ACTIONS_GAP = 8;
const actionsGap = async (dialog: Locator, last: Locator) => {
  const [above, actions] = [(await last.boundingBox())!, (await dialog.locator(".nd-dialog-actions").boundingBox())!];
  return actions.y - (above.y + above.height);
};

for (const width of [390, 1280]) {
  test(`幅 ${width} px の「チームを作る」は、名前の欄にそのまま書け、欄もエラーの文もボタンと重ならない`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`${DUMMY}/`);
    await page.locator(".nd-teams > button").click();
    await page.locator(".nd-teams").getByRole("button", { name: "チームを作成" }).click();
    const dialog = page.getByRole("dialog", { name: "チームを作成" });
    const name = dialog.getByRole("textbox");
    await expect(name).toBeFocused();
    expect(await actionsGap(dialog, name)).toBeGreaterThanOrEqual(MIN_ACTIONS_GAP);
    // 空のまま押すと、最後がエラーの文になる
    await dialog.getByRole("button", { name: "作成", exact: true }).click();
    expect(await actionsGap(dialog, dialog.locator(".nd-error"))).toBeGreaterThanOrEqual(MIN_ACTIONS_GAP);
    await name.focus();
    await page.keyboard.type("acme-new");
    await expect(name).toHaveValue("acme-new");
  });

  test(`幅 ${width} px で、最後がチェックボックスか選択の欄のダイアログも、ボタンと重ならない`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    const dialog = page.getByRole("dialog");
    await page.goto(`${DUMMY}/me?item=notifications`);
    await page.getByRole("button", { name: "Slack を追加", exact: true }).click();
    expect(await actionsGap(dialog, dialog.locator("label").last())).toBeGreaterThanOrEqual(MIN_ACTIONS_GAP);
    if (UNSERVED_OPERATIONS.some((op) => op === "delegations.list")) return; // 選択の欄が最後のダイアログは、サーバーの側ができるまで出ない（#11）
    await page.goto(`${DUMMY}/me?item=delegations`);
    await page.locator("main").getByRole("button", { name: "Personal Access Token を発行", exact: true }).click();
    expect(await actionsGap(dialog, dialog.locator("select").last())).toBeGreaterThanOrEqual(MIN_ACTIONS_GAP);
  });
}

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn } from "./support/network.ts";
import { CHANGE, change, changesOf, definition, LONG, MACHINE, PROJECT, pull, reading, type Row, SES, serveNdfSettings as serve, TURNS, value } from "./support/ndf-settings-world.ts";

// ndf設定（R23。#752。docs/nd-factory/detail/ndf-settings.md）。本番の配信のフロントで、効いている値と決めたスコープ・
// PC で変えた値・オフラインの前の値を確かめる

const setting = (page: Page, key: string) => page.locator(`[data-ndf-key="${key}"]`);
const effective = (page: Page, key: string) => setting(page, key).locator('[data-part="effective"]');
const userValue = (page: Page, key: string) => setting(page, key).locator('[data-part="user-value"]');
/** 横にはみ出さず、押す所と文字が小さすぎず、文字の対比を満たす */
async function sound(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-settings="ndf"]').analyze()).violations).toEqual([]);
}
// 帯とアクティビティバーの「リポジトリ」と分けるため、表示する場所の欄の中で探す
const repositorySelect = (page: Page) => page.locator('[data-part="ndf-place"]').getByLabel("リポジトリ", { exact: true });
const scopeButton = (page: Page, name: string) => page.getByRole("group", { name: "スコープ" }).getByRole("button", { name, exact: true });

test("スコープを先に選び、ユーザーでは場所を選ばせず、リポジトリでは今効いている値と決めたスコープを出す。開くと使わなかった値と理由を出す（#1571）", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me");
  await page.locator('[data-tab="ndf"]').click();
  // 初めはユーザー。所有PC もリポジトリも選ばせず、効いている値も出さない
  await expect(scopeButton(page, "ユーザー")).toHaveAttribute("aria-pressed", "true");
  await expect(userValue(page, TURNS)).toHaveText("3 回");
  await expect(userValue(page, LONG)).toContainText("未設定（既定:");
  await expect(page.locator('[data-part="ndf-place"]')).toHaveCount(0);
  await expect(page.locator('[data-part="effective"]')).toHaveCount(0);
  await scopeButton(page, "リポジトリ").click();
  // リポジトリ・所有PC の順に、スコープより下に出す。PC は 1 台なので名前だけを書く。コンテナの名前と種類は出さない（#1374）
  const placeBox = page.locator('[data-part="ndf-place"]');
  await expect(repositorySelect(page)).toHaveValue("acme/web");
  await expect(repositorySelect(page).locator("option")).toHaveText(["acme/api", "acme/web"]);
  await expect(placeBox.locator('[data-part="ndf-only-choice"]')).toHaveText("所有PC: acme-pc");
  const scopeBox = (await page.getByRole("group", { name: "スコープ" }).boundingBox())!;
  const repositoryBox = (await repositorySelect(page).boundingBox())!;
  const machineBox = (await placeBox.locator('[data-part="ndf-only-choice"]').boundingBox())!;
  expect([scopeBox.y < repositoryBox.y, repositoryBox.y < machineBox.y]).toEqual([true, true]);
  await expect(placeBox).not.toContainText("コンテナ");
  await expect(placeBox).not.toContainText("acme-dev");
  await expect(placeBox).not.toContainText("フロントの直し");
  await expect(placeBox).not.toContainText("PC だけ");
  await expect(page.locator('[data-part="ndf-no-session"]')).toHaveCount(0);
  await expect(effective(page, TURNS)).toHaveText("5 回");
  expect(world.calls.filter((call) => call.name === "ndf_settings.list").at(-1)?.item).toEqual({ machine_id: MACHINE, place: SES });
  await expect(setting(page, TURNS)).toContainText("リポジトリで決定");
  await expect(setting(page, LONG)).toContainText("既定で決定");
  // コマンドのキーは、初めは隠れている
  await expect(setting(page, "test.command")).toHaveCount(0);
  await expect(page.locator('[data-part="ndf-count"]')).toContainText("2 件 ・ ほかに設定できない項目 1 件");
  await page.getByLabel("リポジトリで設定可能な項目だけ").uncheck();
  await expect(effective(page, "test.command")).toHaveText("設定あり（値は表示しません）");
  await expect(page.locator('[data-part="ndf-unknown"]')).toContainText("old.key");

  await setting(page, TURNS).getByRole("button").click();
  const table = setting(page, TURNS).getByRole("table", { name: "スコープごとの値" });
  await expect(table.getByRole("row", { name: /リポジトリ/ })).toContainText("今効いている値");
  await expect(table.getByRole("row", { name: /ユーザー/ })).toContainText("ほかのスコープの値を優先");
  await expect(table.getByRole("row", { name: /所有PC/ })).toContainText("値なし");
  // 廃止したコンテナのスコープの行は無い（#1196）
  await expect(table.getByRole("row", { name: /コンテナ/ })).toHaveCount(0);

  // スコープの絞り込みと検索
  await expect(page.locator("[data-ndf-key]")).toHaveCount(3);
  await page.getByLabel("リポジトリで設定可能な項目だけ").check();
  await expect(page.locator("[data-ndf-key]")).toHaveCount(2);
  await page.getByLabel("設定を検索").fill("test.command");
  await page.getByRole("button", { name: "設定できない項目に 1 件あります" }).click();
  await expect(setting(page, "test.command")).toBeVisible();
  await page.getByLabel("リポジトリで設定可能な項目だけ").check();
  await page.getByLabel("設定を検索").fill("回数");
  await expect(page.locator("[data-ndf-key]")).toHaveCount(1);
});

test("オフラインでは、読み取った時刻と前の値を出す", async ({ page, context }) => {
  await serve(page);
  await signIn(page, "/me/ndf-settings?scope=repo");
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toHaveCount(0);
  // 写しが端末に入るのを待ってから切る
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            const open = indexedDB.open("nd-device");
            open.onsuccess = () => {
              const all = open.result.transaction("snapshots").objectStore("snapshots").getAll();
              all.onsuccess = () => {
                open.result.close();
                resolve((all.result as { kind: string }[]).some((row) => row.kind === "ndf-settings"));
              };
            };
          }),
      ),
    )
    .toBe(true);
  await context.setOffline(true);
  await page.locator('[data-tab="me"]').click();
  await page.locator('[data-tab="ndf"]').click();
  await scopeButton(page, "リポジトリ").click();
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toBeVisible();
  await expect(page.locator('[data-part="ndf-read"] time').first()).toHaveText(/\d{4}\/\d{2}\/\d{2}/);
});

test("所有PC の値を追加すると「反映前」と出し、PC が反映すると値が変わる（#752）", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, `/me/ndf-settings?scope=pc&key=${TURNS}`);
  const edit = page.locator('[data-part="ndf-edit"]');
  await expect(edit).toContainText("今はリポジトリの値が効いています");
  const field = edit.getByLabel("値（回）");
  // 範囲の外の値は送らない
  await field.fill("10");
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(edit).toContainText("設定できない値です");
  expect(world.calls.some((call) => call.name === "ndf_setting_changes.create")).toBe(false);
  await field.fill("8");
  world.replies["ndf_setting_changes.get"] = changesOf([change()]);
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(edit.locator('[data-part="ndf-change"]')).toContainText("反映前");
  expect(world.calls.find((call) => call.name === "ndf_setting_changes.create")?.item).toMatchObject({ machine_id: MACHINE, scope: "pc", key: TURNS, value: "8", expected: null });
  await expect(page.locator('[data-part="ndf-changes"]')).toContainText(`所有PCの ${TURNS} を 8 回 に変更`);
  // PC が書き、読み直した値が届いた後
  world.replies["ndf_setting_changes.get"] = changesOf([change({ state: "applied", updated_at: new Date(Date.now() - 1_000).toISOString() })]);
  world.replies["ndf_settings.list"] = listOf([reading({ values: [value(TURNS, { scope: "pc", value: "8", path: "~/.config/ndf/settings/pc.json" })] })]);
  await expect(effective(page, TURNS)).toHaveText("8 回", { timeout: 15_000 });
  await expect(edit.locator('[data-part="ndf-change"]')).toHaveCount(0);
  await expect(page.locator('[data-part="ndf-changes"]')).toContainText("反映済み");
});

test("ユーザーの値を追加して編集でき、オフラインの PC に渡るまで「反映前」と渡せた台数を出す（#752）", async ({ page }) => {
  const world = await serve(page);
  const onUser = (saved: string | null, changes: Row[]): Row => changesOf(changes, { user_values: saved === null ? [] : [{ key: TURNS, value: saved }] });
  const sent = () => world.calls.filter((call) => call.name === "ndf_setting_changes.create").map((call) => call.item);
  world.machine = { ...world.machine, state: "offline" };
  world.replies["ndf_setting_changes.get"] = onUser(null, []);
  await signIn(page, `/me/ndf-settings?scope=user&key=${TURNS}`);
  const edit = page.locator('[data-part="ndf-edit"]');
  // PC のファイルにだけある値は、保存の前に見せる
  await expect(edit.locator('[data-part="ndf-file-only"]')).toContainText("3 回");
  await edit.getByLabel("値（回）").fill("4");
  world.replies["ndf_setting_changes.get"] = onUser("4", [change({ scope: "user", value: "4", state: "applied", delivered: { done: 1, total: 2, here_at: null } })]);
  await edit.getByRole("button", { name: "保存" }).click();
  await expect(edit.locator('[data-part="ndf-change"]')).toContainText("反映前");
  await expect(edit.locator('[data-part="ndf-change"]')).toContainText("反映済み 1 / 2 台");
  await expect(edit.getByLabel("値（回）")).toHaveValue("4");
  await edit.getByLabel("値（回）").fill("6");
  await edit.getByRole("button", { name: "保存" }).click();
  await expect.poll(sent).toMatchObject([
    { scope: "user", key: TURNS, value: "4", expected: null },
    { scope: "user", key: TURNS, value: "6", expected: "4" },
  ]);
});

test("リポジトリの値の変更と削除をためて、1 つの Pull Request にする。マージするまで番号を出す（#752）", async ({ page }) => {
  const MODE = "review.mode";
  const world = await serve(page, [
    reading({
      definitions: [definition(TURNS, { unit: "回", settable: true, rule: { type: "integer", minimum: 1, maximum: 9 } }), definition(MODE, { settable: true, rule: { type: "string", enum: ["low", "high"] } })],
      values: [value(TURNS, { scope: "repo", value: "5", after_removal: [{ removed: "repo", scope: "user", value: "3", path: null }] }), value(MODE, { value: '"low"' })],
    }),
  ]);
  const sent = () => world.calls.filter((call) => call.name === "ndf_setting_pulls.create").map((call) => call.item);
  await signIn(page, `/me/ndf-settings?scope=repo&key=${TURNS}`);
  const edit = page.locator('[data-part="ndf-edit"]');
  const bar = page.locator('[data-part="ndf-drafts"]');
  await expect(edit).toContainText("acme/web の .ndf/ を Pull Request で変更します");
  // 編集を加えて取り消し、削除に替える
  await edit.getByLabel("値（回）").fill("8");
  await edit.getByRole("button", { name: "変更に加える" }).click();
  await expect(setting(page, TURNS)).toContainText("Pull Request の作成前");
  await expect(bar).toContainText("リポジトリの変更 1 件");
  await edit.getByRole("button", { name: "取り消す" }).click();
  await expect(bar).not.toContainText("リポジトリの変更");
  await expect(edit.getByLabel("値（回）")).toHaveValue("5");
  // 削除は確かめずにためる。次に効く値は、ボタンの横にいつも書く
  await expect(edit.locator('[data-part="ndf-remove-note"]')).toContainText("ユーザーの値（3 回）が効きます");
  await edit.getByRole("button", { name: "値を削除" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // 値の無いキーに足す
  await setting(page, MODE).getByRole("button").first().click();
  await setting(page, MODE).getByRole("combobox").selectOption('"high"');
  await edit.getByRole("button", { name: "変更に加える" }).click();
  await expect(bar).toContainText("リポジトリの変更 2 件");
  expect(sent()).toEqual([]);
  const changes = [{ key: TURNS, value: null }, { key: MODE, value: '"high"' }];
  world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ changes, state: "handed", number: null })] });
  await bar.getByRole("button", { name: "Pull Request を作成" }).click();
  await expect.poll(sent).toMatchObject([{ project_id: PROJECT, machine_id: MACHINE, place: SES, changes: [{ key: TURNS, value: null, expected: "5" }, { key: MODE, value: '"high"', expected: null }] }]);
  await expect(bar).not.toContainText("リポジトリの変更 2 件");
  await expect(setting(page, MODE)).toContainText("Pull Request を作成中");
  // PC が作ると、番号を出す
  world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ changes })] });
  await expect(setting(page, MODE)).toContainText("Pull Request で変更中", { timeout: 15_000 });
  await expect(edit.getByRole("link", { name: "#42" })).toHaveAttribute("href", "https://github.com/acme/web/pull/42");
  // 次の変更は、開いている Pull Request の値から始める
  await expect(setting(page, MODE).getByRole("combobox")).toHaveValue('"high"');
  await expect(page.locator('[data-part="ndf-pulls"]')).toContainText(`${TURNS} を削除`);
});

test("リポジトリの変更の欄とためた変更の帯が、390 px と 834 px のどちらでも、はみ出さず重ならない", async ({ page }) => {
  const world = await serve(page);
  world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ changes: [{ key: LONG, value: '"a-very-long-value-without-any-break-in-it-a-very-long-value-without-any-break"' }], state: "failed", number: null, problem: "push_refused", text: "a-very-long-reason-without-any-break-in-it-a-very-long-reason-without-any-break-in-it" }), pull()] });
  const path = `/me/ndf-settings?scope=repo&key=${TURNS}`;
  await signIn(page, path);
  const edit = page.locator('[data-part="ndf-edit"]');
  await expect(edit).toBeVisible();
  // 幅の境目をまたぐと設定の枠が組み直され、ためた変更が消えるので、幅ごとに開き直す
  for (const width of [390, 834]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(path);
    await edit.getByLabel("値（回）").fill("7");
    await edit.getByRole("button", { name: "変更に加える" }).click();
    await expect(page.locator('[data-part="ndf-drafts"]').getByRole("button", { name: "Pull Request を作成" })).toBeInViewport();
    await sound(page);
  }
});

for (const [width, colorScheme, open] of [[390, "light", LONG], [834, "dark", TURNS]] as const) {
  test(`幅 ${width} px で、長いキーと値でも横にはみ出さず、文字の対比を満たす（${colorScheme}）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme });
    const world = await serve(page);
    world.replies["ndf_setting_changes.get"] = changesOf([change(), change({ change_id: CHANGE.replace("f001", "f002"), key: LONG, state: "failed", text: "a-very-long-reason-without-any-break-in-it-a-very-long-reason-without-any-break-in-it" })]);
    await signIn(page, `/me/ndf-settings?scope=pc&key=${open}`);
    await expect(setting(page, open).getByRole("table")).toBeVisible();
    await sound(page);
  });
}

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// ndf設定（R23。#752。docs/nd-factory/detail/ndf-settings.md）。本番の配信の画面で、効いている値と決めたスコープ・
// PC で変えた値・オフラインの前の値を確かめる

const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000c001";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const TURNS = "implement.fix_turns";
const LONG = "review.reviewers_that_have_a_rather_long_key_name";

type Row = Record<string, unknown>;

const definition = (key: string, over: Row = {}): Row => ({ key, description: "", description_en: null, unit: null, class: "normal", scopes: ["user", "pc", "container", "repo"], pending: false, ...over });
const value = (key: string, over: Row = {}): Row => ({ key, scope: "default", value: "null", path: null, merged: [], unused: [], ...over });

const reading = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  place: SES,
  ndf_version: "12.3.19",
  problem: null,
  definitions: [
    definition(TURNS, { description: "失敗を直す回数の上限", unit: "回" }),
    definition(LONG, { description: "レビューに使う AI の一覧です。長い説明でも、狭い画面の横にはみ出さずに折り返して表示します。" }),
    definition("test.command", { class: "command", scopes: ["repo"] }),
  ],
  values: [
    value(TURNS, { scope: "repo", value: "5", path: ".ndf/config.toml", unused: [{ scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml", reason: "overridden" }] }),
    value(LONG, { value: JSON.stringify(["codex", "kiro", "claude", "a-very-long-reviewer-name-without-any-break-in-it"]) }),
    value("test.command", { scope: "repo", value: null, omitted: "command", path: ".ndf/config.toml" }),
  ],
  unknown: [{ key: "old.key", scope: "repo", path: ".ndf/config.toml" }],
  read_at: new Date().toISOString(),
  received_at: new Date().toISOString(),
  ...over,
});

async function serve(page: Page, rows: Row[] = [reading()]): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: SES, session_id: SES, name: "acme-web" }), machine: machineRow({ runtime_version: "0.10.0" }) });
  world.replies = {
    "session_containers.list": listOf([
      {
        machine_id: MACHINE,
        session_id: SES,
        project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a011",
        repository: "acme/web",
        branch: null,
        state: "running",
        step: null,
        problem: null,
        unsaved: null,
        name: "画面の直し",
        repository_facts: null, continued_run: null, dismissed_runs: [],
        consultation: null,
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      },
    ]),
    "ndf_settings.list": listOf(rows),
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  return world;
}

const setting = (page: Page, key: string) => page.locator(`[data-ndf-key="${key}"]`);
const effective = (page: Page, key: string) => setting(page, key).locator('[data-part="effective"]');

test("各行に今効いている値と決めたスコープを出し、開くと使わなかった値と理由を出す", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, "/me");
  await page.locator('[data-tab="ndf"]').click();
  await expect(page.getByLabel("表示する場所")).toHaveValue(`${MACHINE}/${SES}`);
  await expect(effective(page, TURNS)).toHaveText("5 回");
  expect(world.calls.find((call) => call.name === "ndf_settings.list")?.item).toEqual({ machine_id: MACHINE, place: SES });
  await expect(setting(page, TURNS)).toContainText("リポジトリで決定");
  await expect(setting(page, TURNS)).toContainText("ユーザー: 3 回");
  await expect(setting(page, LONG)).toContainText("既定で決定");
  await expect(effective(page, "test.command")).toHaveText("設定あり（値は表示しません）");
  await expect(page.locator('[data-part="ndf-unknown"]')).toContainText("old.key");

  await setting(page, TURNS).getByRole("button").click();
  const table = setting(page, TURNS).getByRole("table", { name: "スコープごとの値" });
  await expect(table.getByRole("row", { name: /リポジトリ/ })).toContainText("今効いている値");
  await expect(table.getByRole("row", { name: /ユーザー/ })).toContainText("ほかのスコープの値を優先");
  await expect(table.getByRole("row", { name: /コンテナ/ })).toContainText("値なし");

  // スコープの絞り込みと検索
  await page.getByRole("button", { name: "リポジトリ", exact: true }).click();
  await page.getByLabel("リポジトリに値がある設定だけ").check();
  await expect(page.locator("[data-ndf-key]")).toHaveCount(2);
  await page.getByLabel("設定を検索").fill("回数");
  await expect(page.locator("[data-ndf-key]")).toHaveCount(1);
});

test("画面を使わず PC の ndf settings で変えた値も、画面を開き直さずに出る", async ({ page }) => {
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const world = await serve(page, [reading({ read_at: old })]);
  await signIn(page, "/me/ndf-settings");
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-read"]')).toContainText("PC から読み直しています");
  // PC が読み直して送った後の値
  world.replies["ndf_settings.list"] = listOf([reading({ read_at: new Date().toISOString(), values: [value(TURNS, { scope: "container", value: "8", path: ".ndf/local.toml" })] })]);
  await expect(effective(page, TURNS)).toHaveText("8 回", { timeout: 15_000 });
  await expect(setting(page, TURNS)).toContainText("コンテナで決定");
  await expect(page.locator('[data-part="ndf-read"]')).not.toContainText("PC から読み直しています");
});

test("オフラインでは、読み取った時刻と前の値を出す", async ({ page, context }) => {
  await serve(page);
  await signIn(page, "/me/ndf-settings");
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
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toBeVisible();
  await expect(page.locator('[data-part="ndf-read"] time').first()).toHaveText(/\d{4}\/\d{2}\/\d{2}/);
});

test("PC がオフラインのときも、時刻と前の値を出す", async ({ page }) => {
  const world = await serve(page, [reading({ read_at: "2026-01-02T00:00:00.000Z" })]);
  world.machine = { ...world.machine, state: "offline" };
  await signIn(page, "/me/ndf-settings");
  await expect(effective(page, TURNS)).toHaveText("5 回");
  await expect(page.locator('[data-part="ndf-old"]')).toContainText("PC がオフライン");
  await expect(page.locator('[data-part="ndf-read"]')).toContainText("2026/01/02");
});

test("NDF が古いときと、まだ値が無いときは、その旨を出す", async ({ page }) => {
  const world = await serve(page, [reading({ ndf_version: "12.2.9", definitions: null, values: [], unknown: [], problem: { code: "unsupported", text: "" } })]);
  await signIn(page, "/me/ndf-settings");
  await expect(page.locator('[data-problem="unsupported"]')).toContainText("この NDF では設定を表示できません");
  world.replies["ndf_settings.list"] = listOf([]);
  await page.getByLabel("表示する場所").selectOption(`${MACHINE}/pc`);
  await expect(page.locator('[data-part="ndf-missing"]')).toContainText("PC から読み取っています");
});

for (const width of [390, 834]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`幅 ${width} px で、長いキーと値でも横にはみ出さず、文字の対比を満たす（${colorScheme}）`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme });
      await serve(page);
      await signIn(page, `/me/ndf-settings?key=${LONG}`);
      await expect(setting(page, LONG).getByRole("table")).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(await smallTargets(page)).toEqual([]);
      expect(await overflowingLabels(page)).toEqual([]);
      expect((await new AxeBuilder({ page }).include('[data-settings="ndf"]').analyze()).violations).toEqual([]);
      await page.screenshot({ path: `/tmp/ndf752-${width}-${colorScheme}.png`, fullPage: true });
    });
  }
}

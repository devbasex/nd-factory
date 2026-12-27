import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, USER_ID } from "./support/network.ts";
import { CHANGE, PROJECT, type Row, serveNdfSettings } from "./support/ndf-settings-world.ts";
import { projectsPane } from "./support/projects-page.ts";

// プロジェクトの設定（R28）のサブリポジトリの行の巡回（docs/nd-factory/project-settings.md の「サブの巡回」。#2684）。
// サーバーは、選んだ値を Pull Request の値として持ち、NDF が読むまで今の値を替えない

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const URL = `/p/${PROJECT}/settings?item=repositories`;
const SUB = "acme/api";
const DAY = 86_400;

async function open(page: Page, { role = "owner", locale = "ja", value = { mode: "none" } }: { role?: "owner" | "member"; locale?: "ja" | "en"; value?: Row } = {}) {
  const world = await serveNdfSettings(page);
  // NDF が答えた今の値と、Pull Request の値
  const state: { now: Row; pull: Row | null } = { now: value, pull: null };
  Object.assign(world.replies, {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: role }]),
    "users.get": { ok: true, item: { user_id: USER_ID, display_name: "acme", locale, conversation_language: "ja", color_theme: "standard", time_zone: "Asia/Tokyo", created_at: "2026-01-01T00:00:00.000Z", logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-01T00:00:00.000Z", delete_pending: false }], version: 1 } },
    "projects.get": { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 0, shared_document_repository: null, cloud_federation: null } },
    "secrets.list": listOf([]),
    "sub_patrols.get": () => {
      const kinds = (state.now["kinds"] ?? []) as Row[];
      const times = kinds.map(({ kind }) => ({ kind, triggers: [{ trigger: "interval_seconds", every: DAY, at: "2099-01-03T00:00:00.000Z", left: null }] }));
      return { ok: true, item: { project_id: PROJECT, unavailable: null, repositories: [{ repository: SUB, value: state.now, times, change: state.pull === null ? null : { change_id: CHANGE, value: state.pull, state: "open", number: 42, problem: null, current: null, updated_at: new Date().toISOString() } }] } };
    },
    "sub_patrols.update": (item: Row) => {
      state.pull = item["value"] as Row;
      return { ok: true, item: { change_id: CHANGE, state: "pending" } };
    },
  });
  await signIn(page, URL);
  await expect(current(page)).toBeVisible();
  const sent = () => world.calls.filter((call) => call.name === "sub_patrols.update").map((call) => call.item);
  /** Pull Request をマージし、NDF が新しい値を読んだ */
  const merged = () => {
    state.now = state.pull!;
    state.pull = null;
  };
  return { sent, merged };
}

const row = (page: Page) => projectsPane(page).locator(`[data-patrol="${SUB}"]`);
const current = (page: Page) => row(page).locator('[data-part="patrol-value"]');
const changing = (page: Page) => row(page).locator('[data-part="patrol-changing"]');
const kinds = (page: Page) => row(page).locator('[data-part="patrol-kinds"]');
const change = (page: Page) => row(page).getByRole("button", { name: `${SUB} の巡回を変更`, exact: true });
const mode = (page: Page, name: string) => row(page).locator(`input[type="radio"][value="${name}"]`);
const create = (page: Page) => row(page).getByRole("button", { name: "Pull Request を作成", exact: true });

for (const width of [1280, 390]) {
  test(`3 つから選ぶと Pull Request にし、NDF が読むまでは「変更中」、読んだ後は今の値として出す（${width} px）`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { sent, merged } = await open(page);
    let now = "巡回しない";
    for (const [name, text] of [["same_as_main", "メインと同じ"], ["chosen", "棚卸し"], ["none", "巡回しない"]] as const) {
      await change(page).click();
      await mode(page, name).check();
      if (name === "chosen") await kinds(page).getByRole("checkbox", { name: "棚卸し", exact: true }).check();
      await create(page).click();
      await expect(row(page).locator("[data-save-result]")).toContainText("PC が Pull Request を作成します");
      await expect(change(page)).toBeFocused();
      await page.reload();
      await expect(current(page)).toHaveText(now);
      await expect(changing(page)).toContainText(`変更中: ${text}`);
      await expect(changing(page).getByRole("link", { name: "#42" })).toHaveAttribute("href", "https://github.com/acme/web/pull/42");
      merged();
      await page.reload();
      await expect(current(page)).toHaveText(text);
      await expect(changing(page)).toHaveCount(0);
      now = text;
    }
    expect(sent().map((item) => [item["project_id"], item["repository"], (item["value"] as Row)["mode"], (item["expected"] as Row)["mode"]])).toEqual([
      [PROJECT, SUB, "same_as_main", "none"],
      [PROJECT, SUB, "chosen", "same_as_main"],
      [PROJECT, SUB, "none", "chosen"],
    ]);
  });
}

test("「選ぶ」のときだけ 5 つの種類と頻度の欄を出し、保存して開き直しても同じ種類と頻度を出す", async ({ page }) => {
  const { sent, merged } = await open(page);
  await change(page).click();
  for (const name of ["none", "same_as_main"]) {
    await mode(page, name).check();
    await expect(kinds(page)).toHaveCount(0);
  }
  await mode(page, "chosen").check();
  await expect(kinds(page).getByRole("group")).toHaveText(["課題発見", "負債の測定とリファクタリング", "健全さの見張り", "棚卸し", "文書の巡回"]);
  await expect(kinds(page).locator("[data-frequency]")).toHaveCount(0);
  const written: Record<string, string> = { "discover.interval_seconds": "2", "debt.merged_pulls": "10", "debt.days": "7", "debt.audit_days": "30", "health.interval_seconds": "6", "stocktake.interval_seconds": "3", "docs.changed_lines": "" };
  for (const box of await kinds(page).getByRole("checkbox").all()) await box.check();
  for (const [key, text] of Object.entries(written)) await kinds(page).locator(`[data-frequency="${key}"]`).fill(text);
  await create(page).click();
  await expect(changing(page)).toBeVisible();
  expect(sent()[0]!["value"]).toEqual({
    mode: "chosen",
    kinds: [
      { kind: "discover", frequency: [{ trigger: "interval_seconds", every: 2 * DAY }] },
      { kind: "debt", frequency: [{ trigger: "merged_pulls", every: 10 }, { trigger: "days", every: 7 }, { trigger: "audit_days", every: 30 }] },
      { kind: "health", frequency: [{ trigger: "interval_seconds", every: 6 * 3_600 }] },
      { kind: "stocktake", frequency: [{ trigger: "interval_seconds", every: 3 * DAY }] },
      { kind: "docs", frequency: [] },
    ],
  });
  // マージの前に開き直したときも、NDF が読んだ後に開き直したときも、同じ
  for (const next of [() => {}, merged]) {
    next();
    await page.reload();
    await change(page).click();
    await expect(mode(page, "chosen")).toBeChecked();
    await expect(kinds(page).getByRole("checkbox", { checked: true })).toHaveCount(5);
    for (const [key, text] of Object.entries(written)) await expect(kinds(page).locator(`[data-frequency="${key}"]`)).toHaveValue(text);
  }
});

test("メンバーには今の値と次の時期を出し、変える操作を出さない", async ({ page }) => {
  await open(page, { role: "member", value: { mode: "chosen", kinds: [{ kind: "discover", frequency: [] }] } });
  await expect(current(page)).toHaveText("課題発見");
  await expect(row(page).locator('[data-part="patrol-next"]')).toContainText("次: 課題発見");
  await expect(row(page).getByRole("button")).toHaveText(["巡回の時期"]);
  await row(page).getByRole("button").click();
  await expect(row(page).locator('[data-part="patrol-times"]')).toContainText("課題発見");
  await expect(row(page).locator("input")).toHaveCount(0);
  await expect(create(page)).toHaveCount(0);
});

for (const locale of ["ja", "en"] as const) {
  test(`どの幅でも、選ぶ欄がはみ出さず、読み上げの検査に通る（${locale}）`, async ({ page }) => {
    await open(page, { locale });
    await row(page).getByRole("button").click();
    await mode(page, "chosen").check();
    for (const box of await kinds(page).getByRole("checkbox").all()) await box.check();
    for (const width of [1280, 800, 390, 360]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(async () => {
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${width}`).toBe(true);
        expect(await overflowingLabels(page), `${width}`).toEqual([]);
        expect(await smallTargets(page), `${width}`).toEqual([]);
      }).toPass({ timeout: 5_000 });
    }
    expect((await new AxeBuilder({ page }).include('[data-settings="projects"]').analyze()).violations).toEqual([]);
  });
}

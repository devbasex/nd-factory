import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";

// 枠のチームの切り替えを、枠の操作（teams.list・projects.list）の生成したサンプルから出す。
// role は teams.list の役割別の見本を選ぶだけで、チームの数と並びは変えない

const DUMMY = "http://localhost:4174";
// teams.list と projects.list の見本の ID（packages/contracts/src/operations/teams.ts・projects.ts）
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";

const teams = (page: Page) => page.locator(".nd-teams");

for (const role of ["owner", "member"] as const) {
  test(`role=${role} のチームの切り替えは、チームを名前順に出し、${role === "owner" ? "チームとプロジェクト" : "チームだけ"}を作れる`, async ({ page }) => {
    await page.goto(`${DUMMY}/approvals?role=${role}`);
    await teams(page).getByRole("button").first().click();
    await expect(teams(page).locator("[data-team]")).toHaveText(["すべてのチーム", "acme", "acme-lab"]);
    const projects = teams(page).getByRole("link");
    if (role === "owner") {
      await expect(projects).toHaveText(["acme にプロジェクトを作成", "acme-lab にプロジェクトを作成"]);
      expect(await projects.evaluateAll((all) => all.map((a) => a.getAttribute("href")))).toEqual([`/projects?team=${TEAM_A}&new=1`, `/projects?team=${TEAM_B}&new=1`]);
    } else await expect(projects).toHaveCount(0);
    await teams(page).getByRole("button", { name: "チームを作成" }).click();
    await expect(page.getByRole("dialog", { name: "チームを作成" })).toBeVisible();
  });
}

test("scenario=empty と scenario=error のチームの切り替えは、「すべてのチーム」だけを出し、読めないときはそう書く", async ({ page }) => {
  for (const [scenario, unread] of [["empty", 0], ["error", 1]] as const) {
    await resetDevice(page);
    await page.goto(`${DUMMY}/approvals?scenario=${scenario}`);
    await teams(page).getByRole("button").first().click();
    await expect(teams(page).locator("[data-team]")).toHaveText(["すべてのチーム"]);
    await expect(teams(page).getByText("チームを読み込めていません")).toHaveCount(unread);
  }
});

// 設定の「チーム」（R9）のシークレットの、役割ごとの出し分け（#28 の受け入れ条件 17・#621）。ほかの項目の出し分けは、
// test/team-screen・team-settings-screens・project-items・project-settings が見る
test("設定の「チーム」のシークレットは、持ち主に登録の操作を出し、メンバーには出さずに一覧を出す", async ({ page }) => {
  const secrets = page.locator('main [data-item="secrets"]');
  const create = secrets.getByRole("button", { name: "シークレットを登録", exact: true });
  const note = page.locator('main [data-part="owner-only"]');
  await page.goto(`${DUMMY}/t/${TEAM_A}?item=secrets&role=owner`);
  await expect(secrets.locator("[data-secret]").first()).toBeVisible();
  await expect(create).toBeVisible();
  await expect(note).toHaveCount(0);
  await page.goto(`${DUMMY}/t/${TEAM_A}?item=secrets&role=member`);
  await expect(secrets.locator("[data-secret]").first()).toBeVisible();
  await expect(create).toHaveCount(0);
  await expect(note).toHaveText("変更できるのはオーナーだけです。メンバーには、見られる項目だけを表示しています。");
});

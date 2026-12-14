import { expect, type Locator, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";

// 枠のチームの切り替えを、枠の操作（teams.list・projects.list）の生成したサンプルから出す。
// role は teams.list の役割別の見本を選ぶだけで、チームの数と並びは変えない

const DUMMY = "http://localhost:4174";
// teams.list と projects.list の見本の ID（packages/contracts/src/operations/teams.ts・projects.ts）
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";

const teams = (page: Page) => page.locator(".nd-teams");

for (const role of ["owner", "member"] as const) {
  test(`role=${role} のチームの切り替えは、チームを名前順に出し、${role === "owner" ? "チームとプロジェクト" : "チームだけ"}を作れる`, async ({ page }) => {
    await page.goto(`${DUMMY}/approvals?role=${role}`);
    await teams(page).getByRole("button").first().click();
    await expect(teams(page).locator("[data-team]")).toHaveText(["すべてのチーム", "acme", "acme-lab"]);
    const projects = teams(page).getByRole("link");
    if (role === "owner") {
      await expect(projects).toHaveText(["acme にプロジェクトを作成", "acme-lab にプロジェクトを作成"]);
      expect(await projects.evaluateAll((all) => all.map((a) => a.getAttribute("href")))).toEqual([`/t/${TEAM_A}/projects/new`, `/t/${TEAM_B}/projects/new`]);
    } else await expect(projects).toHaveCount(0);
    await teams(page).getByRole("button", { name: "チームを作る" }).click();
    await expect(page.getByRole("dialog", { name: "チームを作る" })).toBeVisible();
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

// 設定の画面（R8〜R13）の、役割ごとの出し分け（#28 の受け入れ条件 17）。どのルートも、持ち主には変える操作を出し、
// メンバーには変える操作を出さずに読む項目を出す。R10 はメンバーに作る操作の代わりに持ち主へ頼む案内を出し、
// R13 はメンバーに主体の絞り込みを出さない
const main = (page: Page) => page.locator("main");
type Pick = (page: Page, role: "owner" | "member") => Locator;
type RoleCase = { id: string; path: string; read: Pick; manage: Pick };
const byButton = (name: string): Pick => (page) => main(page).getByRole("button", { name, exact: true });
const ROLE_CASES: readonly RoleCase[] = [
  { id: "R8", path: `/p/${PROJECT_A}/settings`, read: (p) => main(p).locator('[data-section="name"]'), manage: byButton("移す") },
  { id: "R9", path: `/t/${TEAM_A}`, read: (p) => main(p).locator('[data-section="seats"] [data-seat]').first(), manage: byButton("人を招く") },
  { id: "R10", path: `/t/${TEAM_A}/projects/new`, read: (p, role) => main(p).locator(role === "owner" ? "[data-candidate]" : "[data-member]").first(), manage: byButton("作る") },
  { id: "R11", path: `/t/${TEAM_A}/execution`, read: (p) => main(p).locator('[data-section="settings"]'), manage: byButton("キーを足す") },
  { id: "R12", path: `/t/${TEAM_A}/usage`, read: (p) => main(p).locator('[data-section="usage"]'), manage: byButton("上限額を保存する") },
  { id: "R13", path: `/t/${TEAM_A}/audit`, read: (p) => main(p).locator("[data-record]").first(), manage: (p) => main(p).getByLabel("主体") },
];

for (const c of ROLE_CASES) {
  test(`${c.id} は持ち主に変える操作を出し、メンバーには出さずに読む項目を出す`, async ({ page }) => {
    await page.goto(`${DUMMY}${c.path}?role=owner`);
    await expect(c.read(page, "owner")).toBeVisible();
    await expect(c.manage(page, "owner")).toBeVisible();
    await page.goto(`${DUMMY}${c.path}?role=member`);
    await expect(c.read(page, "member")).toBeVisible();
    await expect(c.manage(page, "member")).toHaveCount(0);
  });
}

import { UNSERVED_OPERATIONS } from "@nd-factory/contracts/operations";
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

// 設定の「チーム」（R9）の項目と「プロジェクト」（R27・R28）の、役割ごとの出し分け（#28 の受け入れ条件 17・#621）。どの項目も、持ち主には変える操作を出し、
// メンバーには変える操作を出さずに読む項目を出し、「チーム」では変えられるのはオーナーだけだと書く。プロジェクトを作る欄はメンバーに
// 作る操作の代わりに持ち主へ頼む案内を出し、監査ログはメンバーに主体の絞り込みを出さない
const main = (page: Page) => page.locator("main");
type Pick = (page: Page, role: "owner" | "member") => Locator;
type RoleCase = { path: string; read: Pick; manage: Pick };
const teamItem = (item: string) => `/t/${TEAM_A}?item=${item}`;
const projectPane = (page: Page) => main(page).locator('[data-settings="projects"]');
const inItem = (item: string) => (page: Page) => main(page).locator(`[data-item="${item}"]`);
const byButton =
  (item: string, name: string): Pick =>
  (page) =>
    inItem(item)(page).getByRole("button", { name, exact: true });
const USAGE_CASE: RoleCase = { path: teamItem("usage"), read: (p) => inItem("usage")(p).locator('[data-section="usage"]'), manage: byButton("usage", "上限額を保存する") };
const ROLE_CASES: readonly RoleCase[] = [
  { path: teamItem("members"), read: (p) => inItem("members")(p).locator('[data-section="seats"] [data-seat]').first(), manage: byButton("members", "招待してリンクをコピー") },
  { path: `/p/${PROJECT_A}/settings?item=assignment`, read: (p) => projectPane(p).locator('[data-section="assignment"]'), manage: (p) => projectPane(p).getByRole("button", { name: "移管", exact: true }) },
  { path: `/projects?team=${TEAM_A}&new=1`, read: (p, role) => projectPane(p).locator(role === "owner" ? "[data-candidate]" : "[data-member]").first(), manage: (p) => projectPane(p).getByRole("button", { name: "作成", exact: true }) },
  { path: teamItem("secrets"), read: (p) => inItem("secrets")(p).locator("[data-secret]").first(), manage: byButton("secrets", "シークレットを登録") },
  // サーバーの側ができるまで出ない項目は確かめない（#958）
  ...(UNSERVED_OPERATIONS.some((op) => op === "usage.get") ? [] : [USAGE_CASE]),
  { path: teamItem("audit"), read: (p) => inItem("audit")(p).locator("[data-record]").first(), manage: (p) => inItem("audit")(p).getByLabel("実行者") },
];

for (const { path, read, manage } of ROLE_CASES) {
  test(`設定の ${path} は持ち主に変える操作を出し、メンバーには出さずに読む項目を出す`, async ({ page }) => {
    const note = main(page).locator('[data-part="owner-only"]');
    const at = (role: string) => `${DUMMY}${path}${path.includes("?") ? "&" : "?"}role=${role}`;
    await page.goto(at("owner"));
    await expect(read(page, "owner")).toBeVisible();
    await expect(manage(page, "owner")).toBeVisible();
    await expect(note).toHaveCount(0);
    await page.goto(at("member"));
    await expect(read(page, "member")).toBeVisible();
    await expect(manage(page, "member")).toHaveCount(0);
    if (path.startsWith("/t/") || path.startsWith("/p/")) await expect(note).toHaveText("変更できるのはオーナーだけです。メンバーには、見られる項目だけを表示しています。");
  });
}

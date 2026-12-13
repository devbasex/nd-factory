import { expect, type Locator, type Page, test } from "@playwright/test";

// 枠の場所の一覧とスプリントの行き先を、枠の操作（teams.list・projects.list）の生成したサンプルから出す。
// role は teams.list の役割別の見本を選ぶだけで、チームの数と並びは変えない

const DUMMY = "http://localhost:4174";
// teams.list と projects.list の見本の ID と名前（packages/contracts/src/operations/teams.ts・projects.ts）
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const PROJECT_B = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
const PLACES = [
  ["acme", `/t/${TEAM_A}`],
  ["acme-web", `/p/${PROJECT_A}`],
  ["acme-lab", `/t/${TEAM_B}`],
  ["acme-api", `/p/${PROJECT_B}`],
];

const placeLinks = (page: Page) => page.locator(".nd-place a").evaluateAll((all) => all.map((a) => [a.textContent ?? "", a.getAttribute("href") ?? ""]));
const openPlaces = (page: Page) => page.locator(".nd-place > button").click();

for (const role of ["owner", "member"] as const) {
  test(`role=${role} でも、場所の一覧はチームの名前順に、その下にプロジェクトを出し、末尾に「チームを作る」を置く`, async ({ page }) => {
    await page.goto(`${DUMMY}/approvals?role=${role}`);
    await openPlaces(page);
    await expect(page.locator(".nd-place a")).toHaveCount(PLACES.length);
    expect(await placeLinks(page)).toEqual(PLACES);
    const create = page.locator(".nd-place").getByRole("button", { name: "チームを作る" });
    const [last, button] = [await page.locator(".nd-place a").last().boundingBox(), await create.boundingBox()];
    expect(button!.y).toBeGreaterThanOrEqual(last!.y + last!.height);
    await create.click();
    await expect(page.getByRole("dialog", { name: "チームを作る" })).toBeVisible();
  });
}

test("場所の一覧のプロジェクトへ移ると、スプリントの行き先がそのプロジェクトになる", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals`);
  await expect(page.locator('button[data-nav="sprints"]')).toBeVisible();
  await openPlaces(page);
  await page.getByRole("link", { name: "acme-api", exact: true }).click();
  await expect(page).toHaveURL(`${DUMMY}/p/${PROJECT_B}`);
  await expect(page.locator('a[data-nav="sprints"]')).toHaveAttribute("href", `/p/${PROJECT_B}`);
});

test("scenario=empty は「切り替える先がありません」、scenario=error は一覧を出さない", async ({ page }) => {
  await page.goto(`${DUMMY}/approvals?scenario=empty`);
  await openPlaces(page);
  await expect(page.getByText("切り替える先がありません")).toBeVisible();

  await page.goto(`${DUMMY}/approvals?scenario=error`);
  await openPlaces(page);
  await expect(page.locator(".nd-place a")).toHaveCount(0);
  await expect(page.getByText("切り替える先がありません")).toHaveCount(0);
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

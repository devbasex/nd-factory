import { expect, type Page, test } from "@playwright/test";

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
  ["acme-lab", `/t/${TEAM_B}`],
  ["acme-web", `/p/${PROJECT_A}`],
  ["acme-api", `/p/${PROJECT_B}`],
];

const placeLinks = (page: Page) => page.locator(".nd-place a").evaluateAll((all) => all.map((a) => [a.textContent ?? "", a.getAttribute("href") ?? ""]));
const openPlaces = (page: Page) => page.getByRole("button", { name: "チームとプロジェクトの切り替え" }).click();

for (const role of ["owner", "member"] as const) {
  test(`role=${role} でも、場所の一覧はチームの行の後にプロジェクトの行を API の順で出す`, async ({ page }) => {
    await page.goto(`${DUMMY}/approvals?role=${role}`);
    await openPlaces(page);
    await expect(page.locator(".nd-place a")).toHaveCount(PLACES.length);
    expect(await placeLinks(page)).toEqual(PLACES);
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

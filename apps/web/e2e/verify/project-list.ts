import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import { openProjectList, projectsPane } from "../support/projects-page.ts";
import { assertVerifyName, Evidence, verifyName } from "./evidence.ts";
import { type VerifySession, VerifyStop } from "./session.ts";

// #970 の確かめの手順。検証環境では project-list.verify.ts が、偽のサーバーでは verify-browser.spec.ts が動かす。
// 使うチームに、作り物のリポジトリをメインにしてプロジェクトを作り、一覧へ戻って出ることを見る。
// 作ったプロジェクトは、終わりにアーカイブする（メインにできるのは 1 つのプロジェクトだけなので、次の確かめのために空ける）

// 続きのページがあると、見えるチームのすべてを照らせないので受けない
const teamsSchema = z.tuple([
  z.object({
    ok: z.literal(true),
    items: z.array(z.object({ team_id: z.string(), my_role: z.string(), solo: z.literal(true).optional() })),
    next_cursor: z.null(),
  }),
]);
type Team = z.infer<typeof teamsSchema>[0]["items"][number];

/** メインにできるリポジトリ */
const primaryChoices = (page: Page) => projectsPane(page).locator('[data-candidate] input[type="radio"]:enabled');

/** 作成の欄を開き、メインにできるリポジトリがあるかを見る。何も送らない */
async function canCreateIn(page: Page, teamId: string, origin: string): Promise<boolean> {
  await page.goto(`${origin}/projects?team=${teamId}&new=1`);
  await expect(projectsPane(page).locator('[data-candidate], section[data-state="empty"]').first()).toBeVisible();
  return (await primaryChoices(page).count()) > 0;
}

/**
 * 使うチームを 1 つに決める。試験用アカウントは試験用のチームのオーナーにだけなるので、オーナーでないチームが見えたら止める。
 * 使うのは、メインにできるリポジトリのある、ただ 1 つのチーム。1 人だけのチーム（ndf-home）は使わない。
 * 1 つに決まらなければ、推測で選ばずに止める
 */
async function chooseTeam(page: Page, teams: readonly Team[], origin: string): Promise<string> {
  if (teams.some((team) => team.my_role !== "owner")) throw new VerifyStop("試験用アカウントがオーナーでないチームが見えた。操作の前に止めた");
  const usable: string[] = [];
  for (const team of teams) {
    if (team.solo !== true && (await canCreateIn(page, team.team_id, origin))) usable.push(team.team_id);
  }
  if (usable.length !== 1) throw new VerifyStop(`使うチームを 1 つに決められない（見えるチーム ${teams.length}、プロジェクトを作れるチーム ${usable.length}）。操作の前に止めた`);
  return usable[0]!;
}

/** プロジェクトを作ると、再読み込みせずに一覧へ出ることを見て、アーカイブする。証拠の置き場と、API の応答のファイルを返す */
export async function checkProjectList({ page, login, config }: VerifySession, evidenceDir?: string): Promise<{ dir: string; api: string }> {
  const evidence = await Evidence.create(login.url, config.api_url, evidenceDir);
  evidence.watch(page, { "teams.list": "body", "projects.list": "body", "projects.create": "body", "projects.archive": "status" });

  const [teams] = await Promise.all([
    page.waitForResponse((r) => r.url() === new URL("/v1/teams/list", config.api_url).toString() && r.request().method() === "POST" && r.ok()),
    page.goto(login.url),
  ]);
  const teamId = await chooseTeam(page, teamsSchema.parse(await teams.json())[0].items, login.url);

  const pane = projectsPane(page);
  const list = await openProjectList(page, teamId, login.url);
  // 再読み込みをすると消える印
  await page.evaluate(() => void Object.assign(window, { ndVerifyNoReload: true }));
  await evidence.screenshot(page, "before-list");

  const name = verifyName("970", Date.now());
  await list.locator(`[data-opens="new-${teamId}"]`).click();
  await pane.getByLabel("名前", { exact: true }).fill(name);
  await primaryChoices(page).first().check();
  await pane.getByRole("button", { name: "作成", exact: true }).click();
  await expect(page).toHaveURL(/\/p\/prj_[^/]+\/settings$/);
  const projectId = new URL(page.url()).pathname.split("/")[2]!;

  await pane.locator('[data-part="back-to-list"]').click();
  await expect(list.locator(`[data-project="${projectId}"]`)).toContainText(name);
  expect(await page.evaluate(() => (window as { ndVerifyNoReload?: boolean }).ndVerifyNoReload), "再読み込みをしていない").toBe(true);
  await evidence.screenshot(page, "after-list");

  // 後片付け。接頭辞の付いた、この確かめで作ったものだけをアーカイブする
  assertVerifyName(name);
  await pane.locator(`[data-opens="${projectId}"]`).click();
  await pane.locator('[data-section="danger"]').getByRole("button", { name: "永久にアーカイブ", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/確認のため/).fill(name);
  await dialog.getByRole("button", { name: "永久にアーカイブ", exact: true }).click();
  await expect(page).toHaveURL(`${login.url}/`);

  return { dir: evidence.dir, api: await evidence.save() };
}

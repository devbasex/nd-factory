import { expect, type Page } from "@playwright/test";
import { z } from "zod";
import { openProjectList, projectsPane } from "../support/projects-page.ts";
import { assertVerifyName, Evidence, isVerifyName, verifyName } from "./evidence.ts";
import { type VerifySession, VerifyStop } from "./session.ts";

// #970 の確かめの手順。検証環境では project-list.verify.ts が、偽のサーバーでは verify-browser.spec.ts が動かす。
// 使うチームに、作り物のリポジトリをメインにしてプロジェクトを作り、一覧へ戻って出ることを見る。
// 作ったプロジェクトは、終わりにアーカイブする（メインにできるのは 1 つのプロジェクトだけなので、次の確かめのために空ける）。
// アーカイブし損ねた残りがリポジトリを使っていて作れなければ、次の確かめが始めに片付ける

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

// チームを使えるか、使えない理由。solo と usable のほかは、作成の欄の空の表示の data-reason（project-new.tsx）と同じ
const REASONS = {
  usable: "作れる",
  solo: "1 人だけのチームなので除いた",
  unlinked: "リポジトリの未連携",
  repositories: "連携はあるが候補が無い",
  primary: "ほかのプロジェクトのメインで使用中",
  places: "共有文書の置き場で使用中",
  primaryOrPlaces: "ほかのプロジェクトのメインか共有文書の置き場で使用中",
} as const;
const reasonSchema = z.enum(Object.keys(REASONS) as (keyof typeof REASONS)[]);

type Project = { id: string; name: string };
// leftovers は、前の確かめで作ってアーカイブし損ねたプロジェクト
type Surveyed = { teamId: string; reason: keyof typeof REASONS; leftovers: readonly Project[] };

/** 一覧から作成の欄を開き、メインにできるリポジトリがあるかを見る。何も送らない */
async function survey(page: Page, { team_id: teamId, solo }: Team, origin: string): Promise<Surveyed> {
  if (solo === true) return { teamId, reason: "solo", leftovers: [] };
  const pane = projectsPane(page);
  const list = await openProjectList(page, teamId, origin);
  // プロジェクトのリポジトリを読み終えるまで、使用中のリポジトリも作成の欄で選べるように出る。どのプロジェクトにもメインがあるので、すべての行に出るのを待つ
  await expect(pane.locator("[data-project]:not(:has(.nd-note))")).toHaveCount(0, { timeout: 30_000 });
  const projects = await list.locator("[data-project] [data-opens]").evaluateAll((links) => links.map((link) => ({ id: link.getAttribute("data-opens") ?? "", name: link.textContent })));
  await list.locator(`[data-opens="new-${teamId}"]`).click();
  const shown = pane.locator('[data-candidate], section[data-state="empty"]').first();
  await expect(shown).toBeVisible();
  const reason = (await shown.getAttribute("data-candidate")) !== null ? "usable" : reasonSchema.parse(await shown.getAttribute("data-reason"));
  return { teamId, reason, leftovers: projects.filter(({ name }) => isVerifyName(name)) };
}

async function surveyAll(page: Page, teams: readonly Team[], origin: string): Promise<Surveyed[]> {
  const found: Surveyed[] = [];
  for (const team of teams) found.push(await survey(page, team, origin));
  return found;
}

/** 開いている一覧から、確かめで作ったプロジェクトをアーカイブする。接頭辞が無ければ止める */
async function archiveProject(page: Page, { id, name }: Project, origin: string): Promise<void> {
  assertVerifyName(name);
  const pane = projectsPane(page);
  await pane.locator(`[data-opens="${id}"]`).click();
  await pane.locator('[data-item="danger"] .nd-settings-head').click();
  await pane.locator('[data-section="danger"]').getByRole("button", { name: "永久にアーカイブ", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/確認のため/).fill(name);
  await dialog.getByRole("button", { name: "永久にアーカイブ", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/`);
}

/** 試験用アカウントは試験用のチームのオーナーにだけなるので、オーナーでないチームが見えたら止める */
export function assertOwned(teams: readonly Pick<Team, "my_role">[]): void {
  if (teams.some((team) => team.my_role !== "owner")) throw new VerifyStop("試験用アカウントがオーナーでないチームが見えた。操作の前に止めた");
}

/** 見たチームから、作れるただ 1 つを選ぶ。1 つに決まらなければ、推測で選ばずに止める。止まりの文は公開の Issue に写るので、チームは名前でなく見えた順の番号で書く */
export function usableTeam(surveyed: readonly Pick<Surveyed, "teamId" | "reason">[], archived: number): string {
  const usable = surveyed.filter(({ reason }) => reason === "usable");
  if (usable.length === 1) return usable[0]!.teamId;
  const reasons = surveyed.map(({ reason }, index) => `${index + 1} 番目: ${REASONS[reason]}`).join("、");
  const when = archived === 0 ? "操作の前に止めた" : `前の確かめの残りを ${archived} 件アーカイブし、作成の前に止めた`;
  throw new VerifyStop(`使うチームを 1 つに決められない（見えるチーム ${surveyed.length}、プロジェクトを作れるチーム ${usable.length}。${reasons}）。${when}`);
}

/**
 * 使うチームを 1 つに決める。使うのは、メインにできるリポジトリのある、ただ 1 つのチーム。1 人だけのチーム（ndf-home）は使わない。
 * 作れるチームが無く、メインが使用中のチームに前の確かめの残りがあれば、それをアーカイブしてから見直す
 */
async function chooseTeam(page: Page, teams: readonly Team[], origin: string): Promise<string> {
  assertOwned(teams);
  let surveyed = await surveyAll(page, teams, origin);
  let archived = 0;
  if (surveyed.every(({ reason }) => reason !== "usable")) {
    for (const { teamId, reason, leftovers } of surveyed) {
      if (reason !== "primary" && reason !== "primaryOrPlaces") continue;
      for (const project of leftovers) {
        await openProjectList(page, teamId, origin);
        await archiveProject(page, project, origin);
        archived += 1;
      }
    }
    if (archived > 0) surveyed = await surveyAll(page, teams, origin);
  }
  return usableTeam(surveyed, archived);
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

  // 後片付け。この確かめで作ったものをアーカイブする
  await archiveProject(page, { id: projectId, name }, login.url);

  return { dir: evidence.dir, api: await evidence.save() };
}

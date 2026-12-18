import { expect, type Page, test } from "@playwright/test";
import { z } from "zod";
import { assertVerifyName, Evidence, verifyName } from "./evidence.ts";
import { LOGIN_ENV, readVerifyLogin } from "./login.ts";
import { withVerifySession } from "./session.ts";

// #970 の確かめ: プロジェクトを作ると、再読み込みせずに一覧へ出る。
// 検証環境の試験用アカウントのチームで、作り物のリポジトリをメインにしてプロジェクトを作り、一覧へ戻って出ることを見る。
// 作ったプロジェクトは、終わりにアーカイブする（メインにできるのは 1 つのプロジェクトだけなので、次の確かめのために空ける）。
// 証拠（スクリーンショットと API の応答）は VERIFY_EVIDENCE_DIR（無ければ一時の場所）に置き、場所を出す

const teamsSchema = z.tuple([z.object({ ok: z.literal(true), items: z.array(z.object({ team_id: z.string(), my_role: z.string() })) })]);

const pane = (page: Page) => page.locator('main [data-item="projects"] .nd-settings-body');

test("#970 プロジェクトを作ると、再読み込みせずに一覧へ出る", async () => {
  const login = await readVerifyLogin(process.env);
  test.skip(login === null, `${LOGIN_ENV} を渡したセッションだけで動かす`);

  await withVerifySession(login!, async ({ page, login, config, blocked }) => {
    const evidence = await Evidence.create(login.url, config.api_url, process.env["VERIFY_EVIDENCE_DIR"]);
    evidence.watch(page, { "teams.list": "body", "projects.list": "body", "projects.create": "body", "projects.archive": "status" });

    // 試験用アカウントは、試験用のチームを 1 つだけ持つ。ほかのチームが見えたら操作しない
    const [teams] = await Promise.all([
      page.waitForResponse((r) => r.url() === new URL("/v1/teams/list", config.api_url).toString() && r.request().method() === "POST" && r.ok()),
      page.goto(login.url),
    ]);
    const items = teamsSchema.parse(await teams.json())[0].items;
    expect(items, "試験用アカウントのチームは 1 つだけ").toHaveLength(1);
    expect(items[0]!.my_role).toBe("owner");
    const teamId = items[0]!.team_id;

    await page.goto(`${login.url}/t/${teamId}?item=projects`);
    await expect(pane(page).locator('[data-opens="new"]')).toBeVisible();
    // 再読み込みをすると消える印
    await page.evaluate(() => void Object.assign(window, { ndVerifyNoReload: true }));
    await evidence.screenshot(page, "before-list");

    const name = verifyName("970", Date.now());
    await pane(page).locator('[data-opens="new"]').click();
    await pane(page).locator('[data-state="rows"] input:not([type])').fill(name);
    await pane(page).locator('[data-candidate] input[type="radio"]').first().check();
    await pane(page).getByRole("button", { name: "作成", exact: true }).click();
    await expect(page).toHaveURL((url) => url.searchParams.has("project"));
    const projectId = new URL(page.url()).searchParams.get("project")!;

    await pane(page).locator('[data-part="back-to-list"]').click();
    await expect(pane(page).locator(`[data-project="${projectId}"]`)).toContainText(name);
    expect(await page.evaluate(() => (window as { ndVerifyNoReload?: boolean }).ndVerifyNoReload), "再読み込みをしていない").toBe(true);
    await evidence.screenshot(page, "after-list");

    // 後片付け。接頭辞の付いた、この確かめで作ったものだけをアーカイブする
    assertVerifyName(name);
    await pane(page).locator(`[data-opens="${projectId}"]`).click();
    await page.locator('main [data-section="danger"]').getByRole("button", { name: "永久にアーカイブ", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel(/確認のため/).fill(name);
    await dialog.getByRole("button", { name: "永久にアーカイブ", exact: true }).click();
    await expect(page).toHaveURL(`${login.url}/`);

    const api = await evidence.save();
    process.stdout.write(`証拠: ${evidence.dir}（API の応答は ${api}）\n止めた要求の起点: ${blocked.join(", ") || "無し"}\n`);
  });
});

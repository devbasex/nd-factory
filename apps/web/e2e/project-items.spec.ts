import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, USER_ID } from "./support/network.ts";
import { changesOf, PROJECT, pull, type Row, serveNdfSettings } from "./support/ndf-settings-world.ts";
import { projectsPane } from "./support/projects-page.ts";

// プロジェクトの設定（R28）の 8 つの項目の行（docs/nd-factory/project-settings.md の「項目の表」「項目の行」。#2317）。
// 一覧と作成（19〜21 行目）は projects.spec.ts も見る。値は作り物だけを使う

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const LAB = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const URL = `/p/${PROJECT}/settings`;
const ROLE_ARN = "arn:aws:iam::123456789012:role/acme-deploy";

type Scene = { role?: "owner" | "member"; missing?: boolean; locale?: "ja" | "en" };

/** 項目がそろったプロジェクトか、missing なら足りないもののあるプロジェクトを開く */
async function open(page: Page, { role = "owner", missing = false, locale = "ja" }: Scene = {}, path = URL) {
  const world = await serveNdfSettings(page);
  const secret = (n: number, name: string, has_value = true): Row => ({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f41${n}`, holder_id: PROJECT, name, kind: "env", delivery: "always", description: "見本の用途", project_ids: null, has_value, tool: null, value_updated_at: null, sso_region: null, updated_by: USER_ID, updated_at: "2026-01-02T00:00:00.000Z", version: 1 });
  const cloud = { issuer: "https://api.example.com/oidc/cloud", subject: `${TEAM}:${PROJECT}`, aws: missing ? null : { role_arn: ROLE_ARN, delivery: "ask" }, gcp: null };
  Object.assign(world.replies, {
    "teams.list": listOf([
      { team_id: TEAM, name: "acme", my_role: role },
      { team_id: LAB, name: "acme-lab", my_role: "member" },
    ]),
    "users.get": { ok: true, item: { user_id: USER_ID, display_name: "acme", locale, conversation_language: "ja", color_theme: "standard", time_zone: "Asia/Tokyo", created_at: "2026-01-01T00:00:00.000Z", logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-01T00:00:00.000Z", delete_pending: false }], version: 1 } },
    "projects.get": { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 1, shared_document_repository: missing ? null : "acme/reports", cloud_federation: cloud } },
    "secrets.list": listOf(missing ? [secret(1, "NPM_TOKEN", false)] : [secret(1, "NPM_TOKEN"), secret(2, "SLACK_BOT_TOKEN")]),
    "ndf_setting_changes.get": changesOf([], { pulls: missing ? [] : [pull({ changes: [], dockerfile: "write", state: "open", number: 42 })] }),
    "github_installations.list": listOf([{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web", "acme/api", "acme/docs", "acme/reports"], private_repositories: ["acme/docs", "acme/reports"], readers: null }]),
    "projects.update": { ok: true, item: { project_id: PROJECT, version: 2 } },
    "shared_document_places.update": { ok: true, item: { project_id: PROJECT, version: 2 } },
    "project_transfers.list": listOf([]),
  });
  await signIn(page, path);
  await expect(row(page, "session-image").or(row(page, "assignment")).first()).toBeVisible();
  await expect(row(page, "secrets")).toHaveAttribute("data-item-state", missing ? "action" : "done");
  return world;
}

const row = (page: Page, id: string) => projectsPane(page).locator(`[data-item="${id}"]`);
const head = (page: Page, id: string) => row(page, id).locator(".nd-settings-head");
const value = (page: Page, id: string) => row(page, id).locator(".nd-settings-name small");
const quick = (page: Page, id: string) => row(page, id).locator('[data-part="quick"] button');
const below = (page: Page, id: string) => row(page, id).locator('[data-part="below"]');
const result = (page: Page, id: string) => below(page, id).locator("[data-save-result]");
const itemIds = (page: Page) => projectsPane(page).locator("[data-item]").evaluateAll((all) => all.map((el) => el.getAttribute("data-item")));
const buttonIn = (at: Locator, name: string) => at.getByRole("button", { name, exact: true });

async function openItem(page: Page, id: string): Promise<Locator> {
  await head(page, id).click();
  const body = row(page, id).locator(".nd-settings-body");
  await expect(body).toBeVisible();
  return body;
}

test("オーナーには、「項目の表」のどれもが、決めた所にある", async ({ page }) => {
  const world = await open(page);
  expect(await itemIds(page)).toEqual(["repositories", "secrets", "shared-documents", "session-image", "cloud-federation", "name", "assignment", "danger"]);
  // 閉じた行の今の値（1・7・9・12〜15）と、見出しの名前・チーム・役割（14・15）
  await expect(value(page, "repositories")).toHaveText("acme/web ・ サブ 1 件");
  await expect(value(page, "secrets")).toHaveText("NPM_TOKEN ・ SLACK_BOT_TOKEN");
  await expect(value(page, "shared-documents")).toHaveText("acme/reports");
  await expect(value(page, "session-image")).toContainText("Pull Request で変更中");
  await expect(value(page, "cloud-federation")).toHaveText("AWS");
  await expect(value(page, "name")).toHaveText("acme-web");
  await expect(value(page, "assignment")).toHaveText("acme");
  await expect(projectsPane(page).getByRole("heading", { name: "acme-web", exact: true })).toBeVisible();
  await expect(projectsPane(page).locator('[data-part="project-team"]')).toHaveText("acme ・ オーナー");
  // GitHub に聞くのは、候補を出すボタンを押してから
  const asksGithub = () => world.calls.filter((call) => call.name === "github_installations.list").length;
  expect(asksGithub()).toBe(0);

  // 行のボタン（2・8・10・14）
  await expect(quick(page, "repositories")).toHaveText("追加");
  await quick(page, "repositories").click();
  await expect(below(page, "repositories").getByRole("combobox", { name: "追加するリポジトリ" })).toBeVisible();
  await expect(below(page, "repositories")).toContainText("サブリポジトリで進めるのは"); // 6
  expect(asksGithub()).toBeGreaterThan(0);
  await expect(quick(page, "shared-documents")).toHaveText("変更");
  await quick(page, "shared-documents").click();
  await expect(below(page, "shared-documents").getByRole("radio", { name: "acme/docs" })).toBeVisible();
  await expect(quick(page, "secrets")).toHaveText("登録");
  await quick(page, "secrets").click();
  await expect(row(page, "secrets").getByLabel("ツールを検索")).toBeVisible();
  await quick(page, "name").click();
  await expect(row(page, "name").getByRole("textbox")).toBeFocused();

  // 項目の中（1〜6）
  const repositories = await openItem(page, "repositories");
  await expect(repositories.locator("[data-repository]")).toHaveCount(2);
  const sub = repositories.locator('[data-repository="acme/api"]');
  await expect(sub.getByRole("link", { name: "文書を読む" })).toBeVisible();
  await expect(sub.locator('[data-part="document-location"]')).toHaveText("文書の場所: docs");
  await buttonIn(sub, "acme/api のその他の操作").click();
  await expect(buttonIn(sub, "文書の場所を変更")).toBeVisible();
  await expect(buttonIn(sub, "プロジェクトから削除")).toBeVisible();
  const primary = repositories.locator('[data-repository="acme/web"]');
  await buttonIn(primary, "acme/web のその他の操作").click();
  await expect(buttonIn(primary, "文書の場所を変更")).toBeVisible();
  await expect(buttonIn(primary, "プロジェクトから削除")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(repositories).toContainText("サブリポジトリで進めるのは");
  await expect(repositories).toContainText("GitHub のリポジトリは残ります");
  // 11・12・13
  await expect(buttonIn(await openItem(page, "shared-documents"), "設定を削除")).toBeVisible();
  const image = await openItem(page, "session-image");
  await expect(image.locator('[data-part="session-image-pull"]')).toContainText("#42");
  await expect(buttonIn(image, "Pull Request を作成")).toBeVisible();
  const cloud = await openItem(page, "cloud-federation");
  await expect(cloud.locator('[data-cloud="aws"]').getByLabel("ロールの ARN")).toHaveValue(ROLE_ARN);
  await expect(cloud.locator('[data-cloud="gcp"] [data-part="cloud-guide"]')).toBeVisible();
  // 15・16・17
  const assignment = await openItem(page, "assignment");
  await expect(assignment).toContainText("移管していません");
  await expect(buttonIn(assignment, "移管")).toBeVisible();
  await expect(buttonIn(await openItem(page, "danger"), "永久にアーカイブ")).toBeVisible();

  // 18: 結果は、変えた項目の行のすぐ下にだけ出る
  await quick(page, "name").click();
  await row(page, "name").getByRole("textbox").fill("acme-web-2");
  await buttonIn(row(page, "name"), "保存").click();
  await expect(below(page, "name").getByRole("status")).toHaveText("名前を変更しました");
  await expect(buttonIn(below(page, "name"), "元に戻す")).toBeVisible();
  await expect(row(page, "name").getByRole("textbox")).toHaveCount(0);
  await expect(projectsPane(page).locator('[data-part="below"]')).toHaveCount(1);
  await buttonIn(await openItem(page, "shared-documents"), "設定を削除").click();
  await expect(below(page, "shared-documents").getByRole("status")).toHaveText("共有文書の置き場の設定を削除しました");
  await expect(buttonIn(below(page, "shared-documents"), "元に戻す")).toBeVisible();
  await expect(projectsPane(page).locator('[data-part="below"]')).toHaveCount(1);

  // 19・20: 一覧と作成
  await projectsPane(page).locator('[data-part="back-to-list"]').click();
  await expect(projectsPane(page).locator("li[data-project]")).toHaveCount(1);
  await expect(projectsPane(page).getByRole("link", { name: "プロジェクトを作成", exact: true })).toBeVisible();
});

test("名前と共有文書の置き場は、結果の「元に戻す」で前の値を、保存した後の版で送る（#2448）", async ({ page }) => {
  const world = await open(page);
  const sent = (name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
  await quick(page, "name").click();
  await row(page, "name").getByRole("textbox").fill("acme-web-2");
  await buttonIn(row(page, "name"), "保存").click();
  await expect(result(page, "name")).toContainText("名前を変更しました");
  await expect(value(page, "name")).toHaveText("acme-web-2");
  world.replies["projects.update"] = { ok: true, item: { project_id: PROJECT, version: 3 } };
  await buttonIn(below(page, "name"), "元に戻す").click();
  await expect(below(page, "name").getByRole("status")).toHaveText("名前を元に戻しました");
  await expect(value(page, "name")).toHaveText("acme-web");
  await expect(quick(page, "name")).toBeFocused();
  expect(sent("projects.update")).toEqual([{ project_id: PROJECT, name: "acme-web-2", version: 1 }, { project_id: PROJECT, name: "acme-web", version: 2 }]);

  world.replies["shared_document_places.update"] = { ok: true, item: { project_id: PROJECT, version: 4 } };
  await quick(page, "shared-documents").click();
  await below(page, "shared-documents").getByRole("radio", { name: "acme/docs" }).check();
  await expect(below(page, "shared-documents").locator('[data-part="readers"]')).toBeVisible();
  await buttonIn(below(page, "shared-documents"), "このリポジトリを使用").click();
  await expect(result(page, "shared-documents")).toContainText("前のリポジトリへ移りません");
  await expect(value(page, "shared-documents")).toHaveText("acme/docs");
  world.replies["shared_document_places.update"] = { ok: true, item: { project_id: PROJECT, version: 5 } };
  await buttonIn(below(page, "shared-documents"), "元に戻す").click();
  await expect(result(page, "shared-documents")).toContainText("共有文書の置き場を元に戻しました");
  await expect(value(page, "shared-documents")).toHaveText("acme/reports");
  expect(sent("shared_document_places.update")).toEqual([{ project_id: PROJECT, github_repo: "acme/docs", version: 3 }, { project_id: PROJECT, github_repo: "acme/reports", version: 4 }]);
});

test("移管の受け入れ待ちは、受け取るチームのオーナーにだけ、一覧の先頭に出る（21）", async ({ page }) => {
  const world = await open(page);
  world.replies["project_transfers.list"] = listOf([{ transfer_id: "trf_01935b4e-7c2a-7d10-8f3e-000000000001", project_id: "prj_01935b4e-7c2a-7d10-8f3e-000000000099", project_name: "partner-web", from_team_id: "team_01935b4e-7c2a-7d10-8f3e-000000000004", from_team_name: "acme-partner", to_team_id: TEAM, state: "waiting", version: 2, created_at: "2026-01-02T00:00:00.000Z" }]);
  await page.goto("/projects");
  const pane = projectsPane(page);
  await expect(pane.locator(`[data-transfers="${TEAM}"]`)).toContainText("partner-web");
  expect((await pane.locator("[data-transfers]").boundingBox())!.y).toBeLessThan((await pane.locator("[data-team]").first().boundingBox())!.y);
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "member" }]);
  await page.reload();
  await expect(pane.locator("li[data-project]")).toHaveCount(1);
  await expect(pane.locator("[data-transfers]")).toHaveCount(0);
  await expect(pane.getByRole("link", { name: "プロジェクトを作成", exact: true })).toHaveCount(0);
});

test("メンバーには、「項目の表」で全員に出すものだけが、決めた所に読む形である", async ({ page }) => {
  const world = await open(page, { role: "member" });
  expect(await itemIds(page)).toEqual(["repositories", "secrets", "shared-documents", "cloud-federation", "name", "assignment"]);
  await expect(projectsPane(page).locator('[data-part="quick"], [data-part="need"]')).toHaveCount(0);
  await expect(projectsPane(page).locator('[data-part="project-team"]')).toHaveText("acme ・ メンバー");
  await expect(value(page, "secrets")).toHaveText("NPM_TOKEN ・ SLACK_BOT_TOKEN");
  const repositories = await openItem(page, "repositories");
  await expect(repositories.locator("[data-repository]")).toHaveCount(2);
  await expect(repositories.getByRole("link", { name: "文書を読む" })).toHaveCount(2);
  await expect(repositories.locator('[data-part="document-location"]')).toHaveCount(2); // 4 の今の値
  await expect(repositories).toContainText("サブリポジトリで進めるのは");
  await expect(repositories).not.toContainText("GitHub のリポジトリは残ります");
  await expect((await openItem(page, "secrets")).locator("[data-secret]")).toHaveCount(2);
  await expect(await openItem(page, "shared-documents")).toContainText("acme/reports");
  await expect(await openItem(page, "cloud-federation")).toContainText(ROLE_ARN);
  await expect(await openItem(page, "name")).toContainText("acme-web");
  await expect(await openItem(page, "assignment")).toContainText("移管していません");
  // 変える操作は 1 つも無い。シークレットの行のボタンは、詳細を読むために開くだけである
  await expect(projectsPane(page).locator("[data-section]").locator("button:not([data-secret] [data-open]), select, input, textarea")).toHaveCount(0);
  expect(world.calls.filter((call) => call.name === "github_installations.list")).toEqual([]);
});

test("項目は 1 つだけ開き、?item= に載る。候補は項目を開かずに行のすぐ下に出る", async ({ page }) => {
  await open(page);
  const expanded = projectsPane(page).locator('.nd-settings-head[aria-expanded="true"]');
  await expect(expanded).toHaveCount(0);
  for (const id of await itemIds(page)) {
    await head(page, id!).click();
    await expect(expanded).toHaveCount(1);
    await expect(head(page, id!)).toHaveAttribute("aria-expanded", "true");
    await expect(page).toHaveURL(`${URL}?item=${id!}`);
  }
  await head(page, "danger").click();
  await expect(expanded).toHaveCount(0);
  await expect(page).toHaveURL(URL);
  await quick(page, "repositories").click();
  await expect(below(page, "repositories")).toBeVisible();
  await expect(expanded).toHaveCount(0);
  await quick(page, "shared-documents").click();
  await expect(projectsPane(page).locator('[data-part="below"]')).toHaveCount(1);
  // URL から直に開いても、その項目だけが開く
  await page.goto(`${URL}?item=assignment`);
  await expect(expanded).toHaveCount(1);
  await expect(head(page, "assignment")).toHaveAttribute("aria-expanded", "true");
});

test("足りないものは項目の上の 1 つの欄にまとめ、「対応する」と名前から項目が開く。行の順は変わらない", async ({ page }) => {
  await open(page, { missing: true });
  const need = projectsPane(page).locator('[data-part="need"]');
  await expect(need).toContainText("シークレット NPM_TOKEN の値がありません");
  await expect(need.locator('[data-need="unset"]')).toHaveText("未設定:共有文書の置き場セッションのイメージクラウドの連携");
  expect((await need.boundingBox())!.y).toBeLessThan((await row(page, "repositories").boundingBox())!.y);
  expect((await itemIds(page))[1]).toBe("secrets");
  await need.getByRole("button", { name: /^対応する/ }).click();
  await expect(row(page, "secrets").getByLabel("新しい値")).toBeFocused();
  await buttonIn(need, "クラウドの連携").click();
  await expect(head(page, "cloud-federation")).toBeFocused();
  await expect(head(page, "cloud-federation")).toHaveAttribute("aria-expanded", "true");
});

// 幅はこのテストが自分で変えるので、1 つの枠だけで打つ
for (const locale of ["ja", "en"] as const) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`1280・800・390 px で、どの項目を開いても、行・候補・足りないものの欄がはみ出さない（${locale}・${colorScheme}）`, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop", "幅を自分で変える");
      test.setTimeout(120_000);
      await page.emulateMedia({ colorScheme });
      const sound = async (scene: string) => {
        for (const width of [1280, 800, 390]) {
          await page.setViewportSize({ width, height: 844 });
          const at = `${scene} ${width}`;
          // 幅を変えた直後は、枠のパネルが前の幅のまま残ることがあるので、落ち着くまで測り直す
          await expect(async () => {
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), at).toBe(true);
            // 手順のコマンドは、枠の中で横に送る
            const spill = await projectsPane(page).evaluate((pane) => [...pane.querySelectorAll("*")].filter((e) => e.checkVisibility() && e.closest(".nd-scroll") === null && e.getBoundingClientRect().right > pane.getBoundingClientRect().right + 1).map((e) => e.outerHTML.slice(0, 100)));
            expect(spill, at).toEqual([]);
            expect(await overflowingLabels(page), at).toEqual([]);
            expect(await smallTargets(page), at).toEqual([]);
          }).toPass({ timeout: 5_000 });
          if (width === 390 || width === 1280) await page.screenshot({ path: info.outputPath(`${scene}-${width}.png`), fullPage: true });
        }
        expect((await new AxeBuilder({ page }).include('[data-settings="projects"]').analyze()).violations, scene).toEqual([]);
      };
      await open(page, { missing: true, locale });
      await expect(projectsPane(page).locator('[data-item="name"] strong')).toHaveText(locale === "ja" ? "名前" : "Name");
      await sound("missing");
      await quick(page, "repositories").click();
      await expect(below(page, "repositories").locator('[role="listbox"]')).toBeVisible();
      await sound("add");
      await quick(page, "shared-documents").click();
      await expect(below(page, "shared-documents").getByRole("radio").first()).toBeVisible();
      await sound("place");
      await below(page, "shared-documents").getByRole("radio", { name: "acme/docs" }).check();
      await below(page, "shared-documents").locator('button[data-variant="primary"]').click();
      await expect(result(page, "shared-documents").locator("button")).toBeVisible();
      await sound("place-result");
      for (const id of await itemIds(page)) {
        await openItem(page, id!);
        await sound(id!);
      }
      await quick(page, "name").click();
      await row(page, "name").locator("input").fill("acme-web-2");
      await sound("name-field");
      await row(page, "name").locator('[data-save-field] button[data-variant="primary"]').click();
      await expect(result(page, "name").locator("button")).toBeVisible();
      await sound("name-result");
    });
  }
}

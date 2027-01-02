import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { setupResultText } from "../../../packages/contracts/test/fixtures/cloud-setup-result.ts";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, USER_ID } from "./support/network.ts";
import { changesOf, PROJECT, pull, type Row, serveNdfSettings } from "./support/ndf-settings-world.ts";
import { pluginRow } from "./support/plugins-world.ts";
import { projectsPane } from "./support/projects-page.ts";

// プロジェクトの設定（R28）の項目の行の配置（docs/nd-factory/project-settings.md の「項目の表」「項目の行」。#2317）。
// 何を出すか・だれに出すか・保存と「元に戻す」は、apps/web/test の project-items・project-cloud・project-name-place の単体テストが見る。値は作り物だけを使う

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
// 折り返せる所の無い、長い名前
const LONG_ARN = `arn:aws:iam::123456789012:role/${"acmedeploy".repeat(6)}`;
const TRUST = { issuer: "https://api.example.com/oidc/cloud", subject: `${TEAM}:${PROJECT}` };
const ITEMS = ["repositories", "plugins", "secrets", "cloud-federation", "shared-documents", "session-image", "name", "assignment", "danger"];

const project = (aws: Row | null): Row => ({ ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 1, shared_document_repository: null, cloud_federation: { ...TRUST, aws, gcp: null } } });

/** 足りないもののあるプロジェクトを、オーナーが英語で開く */
async function open(page: Page) {
  const world = await serveNdfSettings(page);
  const secret: Row = { secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f411", holder_id: PROJECT, name: "NPM_TOKEN", kind: "env", delivery: "always", description: "見本の用途", project_ids: null, has_value: false, tool: null, value_updated_at: null, sso_region: null, account_group: null, updated_by: USER_ID, updated_at: "2026-01-02T00:00:00.000Z", version: 1 };
  Object.assign(world.replies, {
    "teams.list": listOf([
      { team_id: TEAM, name: "acme", my_role: "owner" },
      { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a002", name: "acme-lab", my_role: "member" },
    ]),
    "users.get": { ok: true, item: { user_id: USER_ID, display_name: "acme", locale: "en", conversation_language: "ja", color_theme: "standard", time_zone: "Asia/Tokyo", created_at: "2026-01-01T00:00:00.000Z", logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-01T00:00:00.000Z", delete_pending: false }], version: 1 } },
    "projects.get": project(null),
    "secrets.list": listOf([secret]),
    "feature_flags.get": { ok: true, item: { flags: ["plugins", "connectors", "connectors.notion"].map((name) => ({ name, on: true })) } },
    "plugins.list": listOf([pluginRow(1, { name: "acmedeploy".repeat(6), project_ids: [PROJECT] })]),
    "connections.list": listOf([{ connection_id: "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb01", connector: "notion", host: null, team_id: TEAM, account_group: "default", state: "connected", access: "read", enabled: true, stopped_teams: [{ team_id: TEAM, name: "acme" }], project_ids: [], future_projects: true, owner_only: false, connected_at: "2026-01-01T00:00:00.000Z", version: 1 }]),
    "ndf_setting_changes.get": changesOf([], { pulls: [pull({ changes: [], dockerfile: "write", state: "open", number: 42 })] }),
    "github_installations.list": listOf([{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: ["acme/web", "acme/api", "acme/docs", "acme/reports"], private_repositories: ["acme/docs", "acme/reports"], readers: null }]),
    "shared_document_places.update": { ok: true, item: { project_id: PROJECT, version: 2 } },
    "cloud_federations.update": { ok: false, status: 409, reason: "version_mismatch" },
    "project_transfers.list": listOf([]),
  });
  await signIn(page, `/p/${PROJECT}/settings`);
  await expect(row(page, "secrets")).toHaveAttribute("data-item-state", "action");
  await expect(row(page, "name").locator("strong")).toHaveText("Name");
  return world;
}

const row = (page: Page, id: string) => projectsPane(page).locator(`[data-item="${id}"]`);
const head = (page: Page, id: string) => row(page, id).locator(".nd-settings-head");
const quick = (page: Page, id: string) => row(page, id).locator('[data-part="quick"] button');
const below = (page: Page, id: string) => row(page, id).locator('[data-part="below"]');

// 幅はテストの中で変える。どの場面も一番狭い幅で、候補を出した一覧と食い違いは 1280・800 px でも見る。文の長い英語と、暗い配色で見る（日本語と明るい配色は、全ページを開く a11y.spec.ts と routes.spec.ts が見る）
test("どの項目を開いても、行・候補・足りないものの欄・クラウドの連携の確かめがはみ出さない", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const fits = async (scene: string, widths = [390]) => {
    for (const width of widths) {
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
    }
  };
  const readable = async (scene: string) => expect((await new AxeBuilder({ page }).include('[data-settings="projects"]').analyze()).violations, scene).toEqual([]);
  await open(page);
  await quick(page, "repositories").click();
  await expect(below(page, "repositories").locator('[role="listbox"]')).toBeVisible();
  await fits("add", [1280, 800, 390]);
  await readable("add");
  await quick(page, "shared-documents").click();
  await below(page, "shared-documents").getByRole("radio", { name: "acme/docs" }).check();
  await fits("place");
  await below(page, "shared-documents").locator('button[data-variant="primary"]').click();
  await expect(below(page, "shared-documents").locator("[data-save-result] button")).toBeVisible();
  await fits("place-result");
  for (const id of ITEMS) {
    await head(page, id).click();
    await expect(row(page, id).locator(".nd-settings-body")).toBeVisible();
    await fits(id);
  }
  // 返ってきた文字の確かめは、折り返せる所の無い長い名前の候補を並べる
  await head(page, "cloud-federation").click();
  const aws = row(page, "cloud-federation").locator('.nd-settings-body [data-cloud="aws"]');
  const candidates = [LONG_ARN, LONG_ARN.replace("acme", "ops")].map((value) => ({ value, permissions: ["AdministratorAccess"] }));
  await aws.locator("textarea").fill(setupResultText({ cloud: "aws", ...TRUST, account: { number: "123456789012", id: null }, candidates, hidden: true }));
  await expect(aws.getByRole("radio")).toHaveCount(2);
  await aws.locator("details summary").click();
  await fits("cloud-result", [1280, 800, 390]);
  await readable("cloud-result");
});

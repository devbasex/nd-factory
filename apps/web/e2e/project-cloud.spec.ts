import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { PROJECT, type Row, serveNdfSettings } from "./support/ndf-settings-world.ts";
import { signIn, USER_ID } from "./support/network.ts";
import { projectsPane } from "./support/projects-page.ts";

// プロジェクトの設定（R28）の項目「クラウドの連携」の保存と「元に戻す」（docs/nd-factory/project-settings.md の「保存と元に戻す」。
// 「項目の表」の 13・18 行目。#2449）。値は作り物だけを使う

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const ROLE_ARN = "arn:aws:iam::123456789012:role/acme-deploy";
// 折り返せる所の無い、長い名前
const LONG_ARN = `arn:aws:iam::123456789012:role/${"acmedeploy".repeat(6)}`;

type Scene = { role?: "owner" | "member"; locale?: "ja" | "en" };

/** AWS だけを連携したプロジェクトの、クラウドの連携を開く。変更は版を照らして効く */
async function open(page: Page, { role = "owner", locale = "ja" }: Scene = {}) {
  const world = await serveNdfSettings(page);
  const state = { version: 1, aws: { role_arn: ROLE_ARN, delivery: "ask" } as Row | null, gcp: null as Row | null };
  Object.assign(world.replies, {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: role }]),
    "users.get": { ok: true, item: { user_id: USER_ID, display_name: "acme", locale, conversation_language: "ja", color_theme: "standard", time_zone: "Asia/Tokyo", created_at: "2026-01-01T00:00:00.000Z", logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-01T00:00:00.000Z", delete_pending: false }], version: 1 } },
    "projects.get": () => ({ ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: state.version, transfer: null, running_sessions: 1, shared_document_repository: null, cloud_federation: { issuer: "https://api.example.com/oidc/cloud", subject: `${TEAM}:${PROJECT}`, aws: state.aws, gcp: state.gcp } } }),
    "secrets.list": listOf([]),
    "project_transfers.list": listOf([]),
    "cloud_federations.update": ({ project_id, version, cloud, ...values }: Row) => {
      if (version !== state.version) return { ok: false, status: 409, reason: "version_mismatch" };
      const kept = (cloud === "aws" ? values["role_arn"] : values["provider"]) !== null;
      Object.assign(state, { [cloud as string]: kept ? values : null, version: state.version + 1 });
      return { ok: true, item: { project_id, version: state.version } };
    },
  });
  await signIn(page, `/p/${PROJECT}/settings?item=cloud-federation`);
  await expect(part(page, "aws")).toBeVisible();
  return { state };
}

const row = (page: Page) => projectsPane(page).locator('[data-item="cloud-federation"]');
const part = (page: Page, cloud: "aws" | "gcp") => row(page).locator(`.nd-settings-body [data-cloud="${cloud}"]`);
const result = (page: Page, cloud: "aws" | "gcp") => part(page, cloud).locator("[data-save-result]");
const saveButton = (page: Page, cloud: "aws" | "gcp") => part(page, cloud).getByRole("button", { name: /^(保存|Save)$/ });
const removeButton = (page: Page, cloud: "aws" | "gcp") => part(page, cloud).getByRole("button", { name: /^(設定を削除|Remove)$/ });
const undoButton = (page: Page, cloud: "aws" | "gcp") => result(page, cloud).getByRole("button", { name: /^(元に戻す|Undo)$/ });

test("オーナーには、クラウドごとの欄のすぐ下に、保存と削除の結果と「元に戻す」が出る（13・18）", async ({ page }) => {
  const { state } = await open(page);
  const arn = part(page, "aws").getByLabel("ロールの ARN");
  await expect(arn).toHaveValue(ROLE_ARN);
  await expect(part(page, "gcp").getByLabel("プロバイダの名前")).toHaveValue("");
  await part(page, "gcp").getByLabel("プロバイダの名前").fill("書きかけ");

  await arn.fill(LONG_ARN);
  await saveButton(page, "aws").click();
  await expect(result(page, "aws").getByRole("status")).toHaveText("クラウドの連携を保存しました");
  await expect(saveButton(page, "aws")).toBeFocused();
  // 結果は、そのクラウドのボタンより下、次のクラウドより上にだけある。行のすぐ下には出さない
  const [button, note, next] = await Promise.all([saveButton(page, "aws"), result(page, "aws"), part(page, "gcp")].map((at) => at.boundingBox()));
  expect(note!.y).toBeGreaterThanOrEqual(button!.y + button!.height);
  expect(note!.y + note!.height).toBeLessThanOrEqual(next!.y);
  await expect(projectsPane(page).locator("[data-save-result]")).toHaveCount(1);
  await expect(row(page).locator('[data-part="below"]')).toHaveCount(0);

  await undoButton(page, "aws").click();
  await expect(result(page, "aws").getByRole("status")).toContainText("元に戻しました");
  await expect(arn).toHaveValue(ROLE_ARN);
  await removeButton(page, "aws").click();
  await expect(result(page, "aws").getByRole("status")).toHaveText("クラウドの連携の設定を削除しました");
  await expect(row(page).locator(".nd-settings-name small")).toHaveText("設定されていません");
  await undoButton(page, "aws").click();
  await expect(row(page).locator(".nd-settings-name small")).toHaveText("AWS");
  expect(state).toMatchObject({ version: 5, aws: { role_arn: ROLE_ARN, delivery: "ask" } });
  await expect(part(page, "gcp").getByLabel("プロバイダの名前")).toHaveValue("書きかけ");
});

test("メンバーには、クラウドごとの値だけが同じ所に出て、保存も「元に戻す」も無い（13・18）", async ({ page }) => {
  await open(page, { role: "member" });
  await expect(part(page, "aws")).toContainText(ROLE_ARN);
  await expect(part(page, "gcp")).toContainText("設定されていません");
  await expect(row(page).locator(".nd-settings-body").locator("button, input, select, [data-save-result]")).toHaveCount(0);
});

// 幅はこのテストが自分で変えるので、1 つの枠だけで打つ
for (const locale of ["ja", "en"] as const) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`1280・800・390 px で、欄と結果がはみ出さない（${locale}・${colorScheme}）`, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop", "幅を自分で変える");
      test.setTimeout(90_000);
      await page.emulateMedia({ colorScheme });
      const sound = async (scene: string) => {
        for (const width of [1280, 800, 390]) {
          await page.setViewportSize({ width, height: 844 });
          const at = `${scene} ${width}`;
          // 幅を変えた直後は、枠のパネルが前の幅のまま残ることがあるので、落ち着くまで測り直す
          await expect(async () => {
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), at).toBe(true);
            // 手順のコマンドは、枠の中で横に送る
            const spill = await row(page).evaluate((box) => [...box.querySelectorAll("*")].filter((e) => e.checkVisibility() && e.closest(".nd-scroll") === null && e.getBoundingClientRect().right > box.getBoundingClientRect().right + 1).map((e) => e.outerHTML.slice(0, 100)));
            expect(spill, at).toEqual([]);
            expect(await overflowingLabels(page), at).toEqual([]);
            expect(await smallTargets(page), at).toEqual([]);
          }).toPass({ timeout: 5_000 });
          await page.screenshot({ path: info.outputPath(`${scene}-${width}.png`), fullPage: true });
        }
        expect((await new AxeBuilder({ page }).include('[data-settings="projects"]').analyze()).violations, scene).toEqual([]);
      };
      const { state } = await open(page, { locale });
      await expect(saveButton(page, "aws")).toHaveText(locale === "ja" ? "保存" : "Save");
      await sound("fields");
      await part(page, "aws").locator("input").fill(LONG_ARN);
      await saveButton(page, "aws").click();
      await expect(undoButton(page, "aws")).toBeVisible();
      await sound("saved");
      await undoButton(page, "aws").click();
      await expect(result(page, "aws").getByRole("status")).toBeVisible();
      await expect(undoButton(page, "aws")).toHaveCount(0);
      await sound("undone");
      // ほかで先に変わったとき。入力を残し、今の設定を並べる
      await part(page, "aws").locator("input").fill(ROLE_ARN.replace("deploy", "admin"));
      Object.assign(state, { version: state.version + 1, aws: { role_arn: LONG_ARN, delivery: "always" } });
      await saveButton(page, "aws").click();
      await expect(result(page, "aws").getByRole("alert")).toBeVisible();
      await expect(part(page, "aws").locator('[data-part="cloud-current"]')).toContainText(LONG_ARN);
      await sound("conflict");
    });
  }
}

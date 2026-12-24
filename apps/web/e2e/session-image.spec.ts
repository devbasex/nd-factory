import { expect, type Page, test } from "@playwright/test";
import { listOf } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { signIn } from "./support/network.ts";
import { CHANGE, changesOf, MACHINE, PROJECT, pull, SES, serveNdfSettings } from "./support/ndf-settings-world.ts";

// プロジェクトの設定の「セッションのイメージ」（#1576。docs/nd-factory/detail/project-images.md の「編集のしかた」）。主リポジトリの .ndf/session.Dockerfile を、
// ndf設定のリポジトリの変更と同じ経路で Pull Request にする。作り物の世界は ndf設定の e2e と同じ（PC 1 台・acme/web のセッション 1 つ）

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const URL = `/t/${TEAM}?item=projects&project=${PROJECT}`;
const DOCKERFILE = "FROM ${ND_SESSION_IMAGE}\nUSER root\nRUN apt-get update && apt-get install -y graphviz\n";
const CURRENT = "FROM ${ND_SESSION_IMAGE}\nRUN echo current\n";

const section = (page: Page) => page.locator('main [data-section="session-image"]');
const field = (page: Page) => section(page).getByLabel(".ndf/session.Dockerfile の中身");
const create = (page: Page) => section(page).getByRole("button", { name: "Pull Request を作成", exact: true });

async function serve(page: Page) {
  const world = await serveNdfSettings(page);
  world.replies["projects.get"] = { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 1, shared_document_repository: null, cloud_federation: null } };
  world.replies["teams.get"] = { ok: true, item: { team_id: TEAM, name: "acme", version: 1, created_at: "2026-01-01T00:00:00.000Z" } };
  for (const op of ["seats.list", "invitations.list", "project_transfers.list", "given_secrets.list", "secrets.list"]) world.replies[op] = listOf([]);
  world.replies["github_installations.list"] = listOf([]);
  return world;
}

const sent = (world: Awaited<ReturnType<typeof serve>>) => world.calls.filter((call) => call.name === "ndf_setting_pulls.create").map((call) => call.item);

test("設定のページで Dockerfile を書き、主リポジトリのセッションの PC から Pull Request にする。確かめのモーダルは出さない", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, URL);
  await expect(section(page)).toContainText("acme/web の .ndf/session.Dockerfile に Dockerfile で書きます");
  await field(page).fill(DOCKERFILE);
  await create(page).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => sent(world)).toEqual([expect.objectContaining({ project_id: PROJECT, machine_id: MACHINE, place: SES, changes: [], dockerfile: { content: DOCKERFILE, expected: null } })]);
  await expect(section(page)).toContainText("変更を受け付けました。PC が Pull Request を作成します");
  // PC が作った Pull Request の状態と番号を出す
  world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ changes: [], dockerfile: "write", state: "open", number: 42 })] });
  await page.reload();
  await expect(section(page).locator('[data-part="session-image-pull"]')).toContainText("Pull Request で変更中");
  await expect(section(page).getByRole("link", { name: "#42" })).toHaveAttribute("href", "https://github.com/acme/web/pull/42");
  expect(await smallTargets(page)).toEqual([]);
});

test("守りの決まりに外れた Dockerfile は、外れた行と決まりを出し、送らない", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, URL);
  await field(page).fill("FROM alpine\nONBUILD RUN echo x\n");
  await create(page).click();
  const violations = section(page).locator('[data-part="session-image-violations"]');
  await expect(violations).toContainText("1 行目: FROM は ${ND_SESSION_IMAGE} か、前の段の名前にしてください");
  await expect(violations).toContainText("2 行目: ONBUILD は使えません");
  expect(sent(world)).toEqual([]);
});

test("リポジトリの Dockerfile が見ていた中身と違えば今の中身を出し、そこから編集して、その要約値を添えて作り直す", async ({ page }) => {
  const world = await serve(page);
  world.replies["ndf_setting_changes.get"] = changesOf([], { pulls: [pull({ change_id: CHANGE, changes: [], dockerfile: "write", state: "conflict", number: null, dockerfile_conflict: { current: CURRENT } })] });
  await signIn(page, URL);
  const conflict = section(page).locator('[data-part="session-image-conflict"]');
  await expect(conflict).toContainText("編集のもとにした中身と違うため、Pull Request を作成しませんでした");
  await expect(conflict).toContainText("RUN echo current");
  await conflict.getByRole("button", { name: "今の中身から編集する", exact: true }).click();
  await expect(field(page)).toHaveValue(CURRENT);
  await field(page).fill(`${CURRENT}RUN echo more\n`);
  await create(page).click();
  // 要約値は、今の中身の UTF-8 の SHA-256
  const expected = await page.evaluate(async (text) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join(""), CURRENT);
  await expect.poll(() => sent(world)).toEqual([expect.objectContaining({ dockerfile: { content: `${CURRENT}RUN echo more\n`, expected } })]);
});

test("主リポジトリのセッションが無ければ、始めるよう案内し、編集の欄を出さない。メンバーには項目を出さない", async ({ page }) => {
  const world = await serve(page);
  world.replies["session_containers.list"] = listOf([]);
  await signIn(page, URL);
  await expect(section(page).locator('[data-part="session-image-no-session"]')).toContainText("acme/web のセッション（相談でないもの）を始めると");
  await expect(field(page)).toHaveCount(0);
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "member" }]);
  await page.reload();
  await expect(page.locator('main [data-item="projects"] [data-section="name"]')).toContainText("acme-web");
  await expect(section(page)).toHaveCount(0);
});

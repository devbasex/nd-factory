import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 「新しいセッション」からのミッションのセッション（#1596。docs/nd-factory/mission-work.md の「セッションとしてのミッションモード」）。
// プロジェクトの欄の先頭の「ミッションモード（リポジトリ外の作業）」を選ぶと、リポジトリ・ブランチ・前のセッションから続けるの欄を隠し、
// マシンと名前だけで始める。同じ ndf-home のセッションがあっても知らせず、いくつでも始められる

type Row = Record<string, unknown>;
const USER = (JSON.parse(readFileSync(new URL("../../../packages/contracts/generated/dummy/users.get.json", import.meta.url), "utf8")) as { normal: { item: Row }[] }).normal[0]!.item;

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const SOLO = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
const WORK = "prj_01935b4e-7c2a-7d10-8f3e-00000000a102";
const FIRST = "ses_01935b4e-7c2a-7d10-8f3e-00000000e421";
const SECOND = "ses_01935b4e-7c2a-7d10-8f3e-00000000e422";

const mission = (session_id: string, name: string, over: Row = {}): Row => ({
  machine_id: MACHINE,
  session_id,
  project_id: WORK,
  repository: "acme/ndf-home",
  branch: `mission/${session_id}`,
  name,
  short_id: null,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: { theme_id: `thm_01935b4e-7c2a-7d10-8f3e-00000000c${session_id.slice(-3)}`, web: false, mission: true, push: null },
  state: "preparing",
  step: "image",
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

function world(home: boolean): LocalWorld {
  const w = newWorld();
  w.machine = { ...w.machine, free_memory_bytes: 8 * 1024 ** 3 };
  w.replies["users.get"] = { ok: true, item: { ...USER, user_id: USER_ID, ...(home ? { work_project_id: WORK } : {}) } };
  w.replies["teams.list"] = listOf([
    { team_id: TEAM, name: "acme", my_role: "owner" },
    { team_id: SOLO, name: "acme-dev", my_role: "owner", solo: true },
  ]);
  w.replies["projects.list"] = listOf([
    { project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null },
    ...(home ? [{ project_id: WORK, team_id: SOLO, name: "ndf-home", shared_document_repository: null }] : []),
  ]);
  w.replies["repositories.list"] = listOf([
    { repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] },
    ...(home ? [{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a202", project_id: WORK, github_repo: "acme/ndf-home", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] }] : []),
  ]);
  w.replies["session_containers.list"] = listOf([]);
  w.replies["ndf_auths.get"] = { ok: true, item: { machine_id: MACHINE, statuses: ["github", "claude"].map((kind) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null })), reported_at: "2026-01-02T23:59:00.000Z", running_sessions: 0, unused: [], logins: [] } };
  return w;
}

test("ミッションモードを選ぶと、リポジトリとブランチの欄を出さずにマシンと名前で始め、同時に 2 つ以上持てる", async ({ page }) => {
  const w = world(true);
  let created = 0;
  w.replies["consultations.create"] = () => ({ ok: true, item: { session_id: [FIRST, SECOND][created++], state: "preparing" } });
  await serveLocal(page, w);
  await signIn(page, "/");

  // スマートフォンの幅では、会話を開くとセッションの一覧が隠れるので、一覧へ戻ってから開く
  const toList = async () => {
    if (page.viewportSize()!.width < 640 && new URL(page.url()).pathname.startsWith("/m/")) await page.getByRole("link", { name: "セッションの一覧" }).click();
  };
  const open = async () => {
    await toList();
    await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
    const dialog = page.getByRole("dialog", { name: "新しいセッション" });
    await expect(dialog).toBeVisible();
    // ミッションモードはプロジェクトの欄の先頭にある
    const project = dialog.getByLabel("プロジェクト");
    await expect(project.locator("option").first()).toHaveText("ミッションモード（リポジトリ外の作業）");
    await project.selectOption({ label: "ミッションモード（リポジトリ外の作業）" });
    await expect(dialog.locator('[data-part="new-session"]')).toHaveAttribute("data-mission", "true");
    return dialog;
  };

  const dialog = await open();
  await expect(dialog.locator('[data-part="mission-note"]')).toBeVisible();
  // リポジトリ・ブランチ・前のセッションから続けるの欄は出さない。マシンと名前だけ
  await expect(dialog.locator('[data-part="repository"]')).toHaveCount(0);
  await expect(dialog.getByLabel("リポジトリ")).toHaveCount(0);
  await expect(dialog.getByLabel("ブランチ")).toHaveCount(0);
  await expect(dialog.locator('[data-part="handoffs"]')).toHaveCount(0);
  await expect(dialog.locator('[data-part="secrets"]')).toHaveCount(0);
  await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
  await dialog.getByLabel("セッションの名前").fill("来期の方針");
  w.replies["session_containers.list"] = listOf([mission(FIRST, "来期の方針")]);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${FIRST}/sessions/${FIRST}`));
  const calls = () => w.calls.filter((c) => c.name === "consultations.create").map((c) => c.item);
  expect(calls()).toEqual([expect.objectContaining({ project_id: WORK, machine_id: MACHINE, web: false, name: "来期の方針" })]);
  expect(calls()[0]).not.toHaveProperty("theme_id");
  expect(w.calls.filter((c) => c.name === "session_containers.create")).toEqual([]);

  // 1 つ目が動いていても、同じリポジトリのセッションの知らせを出さずに 2 つ目を始められる
  w.replies["session_containers.list"] = listOf([mission(FIRST, "来期の方針", { state: "running", step: null })]);
  const again = await open();
  await expect(again.locator('[data-part="existing-session"]')).toHaveCount(0);
  w.replies["session_containers.list"] = listOf([mission(FIRST, "来期の方針", { state: "running", step: null }), mission(SECOND, "採用の計画")]);
  await again.getByLabel("セッションの名前").fill("採用の計画");
  await again.getByRole("button", { name: "開始" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SECOND}/sessions/${SECOND}`));
  expect(calls()).toHaveLength(2);
  expect(calls()[1]).toMatchObject({ project_id: WORK, name: "採用の計画" });
  // 2 つとも、セッションの一覧に並ぶ
  await toList();
  const list = page.locator(".nd-sessions");
  await expect(list.getByText("来期の方針")).toBeVisible();
  await expect(list.getByText("採用の計画")).toBeVisible();
});

test("ndf-home がまだ無ければ、ダイアログの中に作る案内を出し、始めさせない", async ({ page }) => {
  const w = world(false);
  await serveLocal(page, w);
  await signIn(page, "/");
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await dialog.getByLabel("プロジェクト").selectOption({ label: "ミッションモード（リポジトリ外の作業）" });
  const guide = dialog.locator('[data-part="mission-no-home"]');
  await expect(guide).toContainText("ndf-home");
  await expect(guide.locator('[data-part="ndf-home-create"]')).toBeVisible();
  await expect(guide.getByRole("link", { name: "ndf-home をつなぐ" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "開始" })).toBeDisabled();
  expect(w.calls.filter((c) => c.name === "consultations.create")).toEqual([]);
});

import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, receive, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 新しいセッション（#627）。始める → 準備 → 会話ができるまで。勧める作業は入力欄に入れるだけで、送らない。
// 引継ぎ文書から始める流れと、空のセッションの片付けは、フロントの全体を描く単体テスト（session-app）が見る

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";

const container = (over: Record<string, unknown>) => ({
  machine_id: MACHINE,
  session_id: SES,
  project_id: PROJECT,
  repository: "acme/web",
  branch: null,
  name: null,
  short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [],
  consultation: null,
  state: "preparing",
  step: "image",
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

const issue = (number: number) => ({
  project_id: PROJECT,
  repository: "acme/web",
  issue: `acme/web#${number}`,
  number,
  title: `Issue ${number}`,
  url: `https://github.com/acme/web/issues/${number}`,
  author: "acme-dev",
  milestone: null,
  rank: null,
  updated_at: "2026-01-02T00:00:00.000Z",
});

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

// kinds は使える認証の種類
const auths = (...kinds: string[]) => ({
  ok: true,
  item: { machine_id: MACHINE, statuses: kinds.map((kind) => ({ kind, name: kind === "claude" ? "main" : null, state: "ready", usage_percent: null, resets_at: null })), reported_at: "2026-01-02T23:59:00.000Z", running_sessions: 0, unused: [], logins: [] },
});

function projectWorld(): LocalWorld {
  const world = newWorld();
  world.machine = { ...world.machine, free_memory_bytes: 8 * 1024 ** 3 };
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
  world.replies["projects.list"] = listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]);
  world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a201", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]);
  world.replies["session_containers.list"] = listOf([]);
  world.replies["ndf_auths.get"] = auths("github", "claude");
  return world;
}

const steps = (page: Page) => page.locator("[data-step]");

test("プロジェクトとマシンを選んで始め、準備の段階を見て、会話で勧める作業を入力欄へ入れられる", async ({ page }) => {
  const world = projectWorld();
  world.replies["session_containers.create"] = { ok: true, item: { session_id: SES, state: "preparing" } };
  world.replies["issue_candidates.list"] = listOf([101, 102, 103].map(issue));
  world.replies["local_inputs.list"] = listOf([]);
  await serveLocal(page, world);
  await signIn(page, "/");

  // 始める（2 手: ダイアログを開く → 開始）
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
  await expect(dialog).toContainText("書き込み権限のある人が作成した Issue だけ");
  world.replies["session_containers.list"] = listOf([container({ step: "repository" })]);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SES}/sessions/${SES}`));
  expect(world.calls.find((c) => c.name === "session_containers.create")?.item).toMatchObject({ machine_id: MACHINE, repository: "acme/web", project_id: PROJECT });

  // 準備の段階が出る
  await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible();
  await expect(steps(page).filter({ hasText: "コンテナを作成" })).toHaveAttribute("data-step-state", "done");
  await expect(steps(page).filter({ hasText: "リポジトリをクローン" })).toHaveAttribute("data-step-state", "running");
  // Docker のサイドカーの段階は、その段階にいるときだけ出す（Docker を使わないリポジトリでは通らない）
  await expect(page.locator('[data-step="sidecar"]')).toHaveCount(0);

  // 準備が終わり、Claude の会話ができたら、会話へ移る
  world.replies["session_containers.list"] = listOf([container({ state: "running", step: null })]);
  world.session = sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1" });
  await receive(page);
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SES}/sessions/claude-1`), { timeout: 10_000 });

  // 開始のページが、未着手の Issue の開発を勧める。押すと入力欄に入るだけで、送らない
  const start = page.locator('[data-part="start"]');
  await expect(start).toHaveAttribute("data-situation", "openIssues");
  await start.locator("[data-suggestion]").click();
  const field = page.locator(".nd-composer textarea");
  await expect(field).toHaveValue(/実行する順番の案を見せてください/);
  await expect(field).toBeFocused();
  await start.getByRole("button", { name: "バグを調査する" }).click();
  await expect(field).toHaveValue("次の不具合の原因を調査してください。");
  expect(world.calls.filter((c) => c.name === "local_inputs.create")).toEqual([]);
});

test("説明は、それぞれの欄のすぐ下に並び、幅からはみ出さない（#940）", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "phone", "一番狭い幅で見れば足りる");
  const world = projectWorld();
  const secret = (n: number, name: string, over: Record<string, unknown> = {}) => ({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${n}`, holder: "team", name, kind: "env", delivery: "always", has_value: true, ...over });
  world.replies["session_secrets.list"] = listOf([secret(1, "ACME_REGISTRY_TOKEN"), secret(2, "ACME_API_KEY", { delivery: "ask" }), secret(3, `ACME_${"LONG_NAME_".repeat(12)}`, { has_value: false })]);
  world.replies["repositories.get"] = { ok: true, item: { project_id: PROJECT, repository: "acme/web", private: false } };
  await serveLocal(page, world);
  await signIn(page, "/");
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  await expect(dialog.locator('[data-part="secrets"] [data-part="secrets-risk"]')).toBeVisible();
  // マシンの一覧と NDF の認証を読み終えるまで、PC の欄の下に理由の行が出入りして下の欄がずれる。PC が選ばれてから測る
  await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
  // 上から、欄・その説明の順に重ならずに並ぶ
  const parts = [
    dialog.locator('[data-part="repository"]'),
    dialog.locator('[data-part="public-note"]'),
    dialog.getByLabel("セッションの名前"),
    dialog.getByText("作業フォルダの名前で表示します"),
    dialog.getByLabel("ブランチ"),
    dialog.locator('[data-part="branch-note"]'),
    dialog.getByLabel("PC"),
    dialog.locator('[data-part="secrets-given"]'),
    dialog.locator('[data-part="secrets-ask"]'),
    dialog.locator('[data-part="secrets-risk"]'),
    dialog.locator('[data-part="secrets-missing"]'),
  ];
  const boxes = await Promise.all(parts.map((part) => part.evaluate((el) => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom }))));
  boxes.slice(1).forEach((box, i) => expect(box.top).toBeGreaterThanOrEqual(boxes[i]!.bottom - 1));
  expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

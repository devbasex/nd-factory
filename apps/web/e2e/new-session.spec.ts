import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 新しいセッション（#627）。始める → 準備 → 会話ができるまで。勧める作業は入力欄に入れるだけで、送らない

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

/** 会話ができたばかりのセッションを開く。mine は本人が担当者の Issue、unassigned は担当者のいない Issue の数 */
async function openStarted(page: Page, mine: number, unassigned: number) {
  const world = projectWorld();
  const issues = (n: number) => listOf(Array.from({ length: n }, (_, k) => issue(101 + k)));
  world.replies["session_containers.list"] = listOf([container({ state: "running", step: null, repository_facts: { ndf: true, branches: ["main"], github_login: "acme-dev" } })]);
  world.replies["issue_candidates.list"] = (item: Record<string, unknown>) => issues(item["assignee"] === "acme-dev" ? mine : item["assignee"] === "(none)" ? unassigned : 9);
  world.replies["local_inputs.list"] = listOf([]);
  world.session = sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1" });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  return page.locator('[data-part="start"]');
}

test("開始のページは本人の担当の未着手の Issue を数え、担当者のいない Issue の数と棚卸しの入口を別に出す（#2235）", async ({ page }) => {
  const start = await openStarted(page, 2, 3);
  await expect(start.getByRole("heading", { level: 2 })).toHaveText("未着手の Issue があります（2 件）");
  await expect(start.locator('[data-part="unassigned"]')).toContainText("担当者のいない Issue があります（3 件）");
  await start.getByRole("button", { name: "棚卸しで自分に割り当てる" }).click();
  await expect(page.locator(".nd-composer textarea")).toHaveValue(/担当者のいない Issue を棚卸しして/);
});

test("本人の担当が無く、担当者のいない Issue があるときは、棚卸しで自分に割り当てることを勧める（#2235）", async ({ page }) => {
  const start = await openStarted(page, 0, 3);
  await expect(start).toHaveAttribute("data-situation", "unassigned");
  await expect(start.getByRole("heading", { level: 2 })).toContainText("担当者のいない Issue があります（3 件）");
  await expect(start.locator("[data-suggestion]")).toContainText("開発の計画に入るのは、自分が担当者の Issue だけです");
  await start.locator("[data-suggestion]").click();
  await expect(page.locator(".nd-composer textarea")).toHaveValue(/自分を担当者に付けてください/);
});

test("前のセッションの引継ぎ文書を選んで始めると、前のセッションの停止を知らせ、準備で文書を置き、開始のページで続きから始める文を入力欄へ入れるだけで送らない（#1162）", async ({ page }) => {
  const BEFORE = "ses_01935b4e-7c2a-7d10-8f3e-00000000e409";
  const world = projectWorld();
  world.replies["session_containers.create"] = { ok: true, item: { session_id: SES, state: "preparing" } };
  world.replies["session_handoffs.list"] = listOf([
    { machine_id: MACHINE, session_id: BEFORE, short_id: 12, session_name: "ログインの改善", session_state: "running", repository: "acme/web", name: "organizer-acme", purpose: "ログインの改善を続ける", written_at: "2026-01-02T23:50:00.000Z", received_at: "2026-01-02T23:51:00.000Z" },
  ]);
  world.replies["issue_candidates.list"] = listOf([101].map(issue));
  world.replies["local_inputs.list"] = listOf([]);
  await serveLocal(page, world);
  await signIn(page, "/");

  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await expect(dialog.getByLabel("PC", { exact: true })).toHaveValue(MACHINE);
  const choices = dialog.locator('[data-part="handoffs"]');
  await expect(choices.getByLabel("続けない（新しく始める）")).toBeChecked();
  await choices.locator('[data-handoff="organizer-acme"] input').check();
  await expect(dialog.locator('[data-part="handoff-stops"]')).toHaveText("始めると、前のセッション S12 を停止します");
  const continued = { continue_from: { session_id: BEFORE, name: "organizer-acme" } };
  world.replies["session_containers.list"] = listOf([container({ step: "handoff", ...continued }), container({ session_id: BEFORE, short_id: 12, state: "stopping", step: "stop" })]);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SES}/sessions/${SES}`));
  expect(world.calls.find((c) => c.name === "session_containers.create")?.item).toMatchObject({ machine_id: MACHINE, repository: "acme/web", project_id: PROJECT, ...continued });

  // 準備の段階に、引継ぎ文書を置く段が出る
  await expect(steps(page).filter({ hasText: "リポジトリをクローン" })).toHaveAttribute("data-step-state", "done");
  await expect(steps(page).filter({ hasText: "引継ぎ文書を置く" })).toHaveAttribute("data-step-state", "running");

  world.replies["session_containers.list"] = listOf([container({ state: "running", step: null, ...continued }), container({ session_id: BEFORE, short_id: 12, state: "stopped", step: null })]);
  world.session = sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1" });
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SES}/sessions/claude-1`), { timeout: 10_000 });

  // 前のセッションを再開する勧めでなく、続きから始める文を勧める
  const start = page.locator('[data-part="start"]');
  await expect(start).toHaveAttribute("data-situation", "continued");
  await start.locator("[data-suggestion]").click();
  await expect(page.locator(".nd-composer textarea")).toHaveValue("前のセッション（S12）の引継ぎ文書 .ndf/handoff/organizer-acme.md を読み、「次に実行するコマンド」から続けてください。");
  expect(world.calls.filter((c) => c.name === "local_inputs.create")).toEqual([]);
});

test("説明は、それぞれの欄のすぐ下に並び、幅からはみ出さない。非公開リポジトリでは公開リポジトリの説明を出さない（#940）", async ({ page }, testInfo) => {
  const world = projectWorld();
  const secret = (n: number, name: string, over: Record<string, unknown> = {}) => ({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${n}`, holder: "team", name, kind: "env", delivery: "always", has_value: true, ...over });
  world.replies["session_secrets.list"] = listOf([secret(1, "ACME_REGISTRY_TOKEN"), secret(2, "ACME_API_KEY", { delivery: "ask" }), secret(3, `ACME_${"LONG_NAME_".repeat(12)}`, { has_value: false })]);
  await serveLocal(page, world);
  await signIn(page, "/");
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  const note = dialog.locator('[data-part="public-note"]');
  for (const isPrivate of [false, true]) {
    world.replies["repositories.get"] = { ok: true, item: { project_id: PROJECT, repository: "acme/web", private: isPrivate } };
    await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
    await expect(dialog.locator('[data-part="secrets"] [data-part="secrets-risk"]')).toBeVisible();
    // マシンの一覧と NDF の認証を読み終えるまで、PC の欄の下に理由の行が出入りして下の欄がずれる。PC が選ばれてから測る
    await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
    await expect(note).toHaveCount(isPrivate ? 0 : 1);
    // 上から、欄・その説明の順に重ならずに並ぶ
    const parts = [
      dialog.locator('[data-part="repository"]'),
      ...(isPrivate ? [] : [note]),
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
    await page.screenshot({ path: testInfo.outputPath(`new-session-${isPrivate ? "private" : "public"}.png`) });
    await dialog.locator('[data-part="secrets-missing"]').scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath(`new-session-${isPrivate ? "private" : "public"}-end.png`) });
    await dialog.getByRole("button", { name: "キャンセル" }).click();
  }
});

test("NDF の認証の足りないマシンでは始められず、直すページへ移れる", async ({ page }) => {
  const world = projectWorld();
  world.replies["ndf_auths.get"] = auths("github");
  await serveLocal(page, world);
  await signIn(page, "/");
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  const reason = dialog.locator('[data-machine-block="authMissing"]');
  await expect(reason).toContainText("acme-pc: 必須の NDF の認証");
  await expect(dialog.getByLabel("PC")).not.toHaveValue(MACHINE);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect(dialog).toBeVisible();
  expect(world.calls.some((c) => c.name === "session_containers.create")).toBe(false);

  await reason.getByRole("link", { name: "NDF の認証を設定する" }).click();
  await expect(page).toHaveURL(new RegExp(`/me/machines\\?machine=${MACHINE}&item=auth$`));
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-part="ndf-auth-claude"]')).toBeVisible();
});

test("準備に失敗したら、段階と直し方とやり直すボタンを出す", async ({ page }) => {
  const world = newWorld();
  world.replies["session_containers.list"] = listOf([container({ state: "failed", step: "access", problem: { code: "github_login_required", text: "gh auth login" } })]);
  world.replies["session_containers.resume"] = { ok: true, item: { session_id: SES, state: "resuming" } };
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/${SES}`);
  await expect(page.getByRole("heading", { name: "準備に失敗しました" })).toBeVisible();
  await expect(steps(page).filter({ hasText: "リポジトリへの権限を確認" })).toHaveAttribute("data-step-state", "failed");
  await expect(page.locator('[data-part="prep-problem"]')).toContainText("PC の GitHub のログインが必要です");
  await page.getByRole("button", { name: "やり直す" }).click();
  await expect.poll(() => world.calls.some((c) => c.name === "session_containers.resume")).toBe(true);
});

test("Docker のサイドカーを起こせなければ、リポジトリのクローンでなく、サイドカーの段階の失敗として出す（#1886）", async ({ page }) => {
  const world = newWorld();
  world.replies["session_containers.list"] = listOf([container({ state: "failed", step: "sidecar", problem: { code: "container_failed", text: "sh: 1: cannot create /work/.nd/run/docker-daemon.json.1: Permission denied" } })]);
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/${SES}`);
  await expect(page.getByRole("heading", { name: "準備に失敗しました" })).toBeVisible();
  await expect(steps(page).filter({ hasText: "リポジトリをクローン" })).toHaveAttribute("data-step-state", "done");
  await expect(steps(page).filter({ hasText: "Docker のサイドカーを起動" })).toHaveAttribute("data-step-state", "failed");
  await page.locator('[data-part="prep-problem"] summary').click();
  await expect(page.locator('[data-part="prep-problem"]')).toContainText("docker-daemon.json");
});

// 別の PC で再開した後の、元の PC の行（#2247）。まだどの処理も作らないが、状態が増えても表示が壊れない
test("移動済みのセッションは、準備の途中と見せず、再開を出さない", async ({ page }) => {
  const world = projectWorld();
  world.replies["session_containers.list"] = listOf([container({ state: "moved", step: null, name: "移したセッション" })]);
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/${SES}`);
  const view = page.locator('[data-container-state="moved"]');
  await expect(view.getByRole("heading", { name: "このセッションは停止しています" })).toBeVisible();
  await expect(view).not.toContainText("初回はイメージの取得に数分かかります");
  await expect(view.getByRole("button", { name: "再開" })).toHaveCount(0);
});

// 元のセッションがあるのに作った、空のセッション（#868）
const EMPTY = "ses_01935b4e-7c2a-7d10-8f3e-00000000e411";
const empty = (over: Record<string, unknown> = {}) => container({ session_id: EMPTY, state: "running", step: null, ...over });
const deleted = (world: LocalWorld) => world.calls.filter((c) => c.name === "session_containers.delete").map((c) => c.item);

test("同じリポジトリの停止中のセッションをダイアログで知らせ、新しく作らずに再開のページへ移れる", async ({ page }) => {
  const world = projectWorld();
  world.replies["session_containers.list"] = listOf([container({ state: "stopped", step: null, name: "とても長い名前のセッション".repeat(4) })]);
  await serveLocal(page, world);
  await signIn(page, "/");
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  const existing = dialog.locator('[data-part="existing-session"]');
  await expect(existing).toContainText("停止中のセッション");
  // 知らせは、上下の欄にもボタンにも重ならず、幅からはみ出さない
  const layout = await existing.evaluate((el) => {
    const inside = [...el.children].map((child) => child.getBoundingClientRect());
    const own = el.getBoundingClientRect();
    const around = [...el.parentElement!.children].filter((other) => other !== el).map((other) => other.getBoundingClientRect());
    const body = el.closest("dialog")!;
    return {
      overlaps: around.filter((box) => box.height > 0 && box.top < own.bottom - 1 && box.bottom > own.top + 1).length,
      inner: inside[0]!.right > inside[1]!.left + 1 && inside[0]!.bottom > inside[1]!.top + 1,
      wide: body.scrollWidth > body.clientWidth || inside.some((box) => box.right > own.right),
    };
  });
  expect(layout).toEqual({ overlaps: 0, inner: false, wide: false });
  await existing.getByRole("button", { name: "再開へ進む" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SES}/sessions/${SES}$`));
  await expect(page.getByRole("button", { name: "再開", exact: true })).toBeVisible();
  expect(world.calls.some((c) => c.name === "session_containers.create")).toBe(false);
});

const resumed = (world: LocalWorld) => world.calls.filter((c) => c.name === "session_containers.resume").map((c) => c.item);

// 停止中の元のセッションがあるときに、空のセッションの開始のページを開く
async function openStart(page: Page, queues: unknown[] = []): Promise<LocalWorld> {
  const world = projectWorld();
  world.replies["issue_candidates.list"] = listOf([]);
  world.replies["session_queues.list"] = listOf(queues);
  world.session = sessionRow({ container_id: EMPTY, place: { name: "web" }, place_state: "running", session_id: "claude-2" });
  world.others = [sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1" })];
  world.replies["session_containers.list"] = listOf([container({ state: "stopped", step: null, name: "元のセッション" }), empty()]);
  world.replies["session_containers.resume"] = { ok: true, item: { session_id: SES, state: "resuming" } };
  world.replies["session_containers.delete"] = { ok: true, item: { session_id: EMPTY, state: "deleting" } };
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${EMPTY}/sessions/claude-2`);
  return world;
}

async function openEmpty(page: Page): Promise<LocalWorld> {
  const world = await openStart(page);
  const suggestion = page.locator('[data-suggestion="stopped"]');
  await expect(suggestion).toContainText("空のセッションは自動で削除します");
  // 1 回押すだけで、再開が始まる（#897）
  await suggestion.click();
  await expect.poll(() => resumed(world)).toEqual([{ machine_id: MACHINE, session_id: SES }]);
  await expect(page).toHaveURL(new RegExp(`/c/${SES}/sessions/${SES}$`));
  expect(deleted(world)).toEqual([]);
  return world;
}

test("停止中のセッションの再開を選ぶと、動き始めた後に、空のセッションだけが消える", async ({ page }) => {
  const world = await openEmpty(page);
  world.replies["session_containers.list"] = listOf([container({ state: "running", step: null, name: "元のセッション" }), empty()]);
  await expect.poll(() => deleted(world), { timeout: 15_000 }).toEqual([{ machine_id: MACHINE, session_id: EMPTY }]);
  world.others = [];
  world.session = sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1" });
  world.replies["session_containers.list"] = listOf([container({ state: "running", step: null, name: "元のセッション" })]);
  await expect(page).toHaveURL(new RegExp(`/c/${SES}/sessions/claude-1$`), { timeout: 10_000 });
  if ((page.viewportSize()?.width ?? 0) < 640) await page.locator('[data-nav="list"]').click();
  await expect(page.locator(".nd-sessions [data-local-session]")).toHaveCount(1, { timeout: 10_000 });
  await expect(page.locator('[data-part="session-kept"]')).toHaveCount(0);
});

test("空のセッションに未保存の変更があれば消えず、残したことを移った先のページで読める", async ({ page }) => {
  const world = await openEmpty(page);
  const running = container({ state: "running", step: null, name: "元のセッション" });
  world.replies["session_containers.list"] = listOf([running, empty()]);
  await expect.poll(() => deleted(world).length, { timeout: 15_000 }).toBe(1);
  world.replies["session_containers.list"] = listOf([running, empty({ name: "空", unsaved: { changes: 0, commits: 1, stashes: 0, unknown: false }, updated_at: "2026-01-03T00:00:00.000Z" })]);
  const notice = page.locator('[data-part="session-kept"]');
  await expect(notice).toContainText("セッション「空」には未保存の変更があるため", { timeout: 10_000 });
  await expect(notice).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  await notice.getByRole("button", { name: "閉じる" }).click();
  await expect(notice).toHaveCount(0);
  expect(deleted(world)).toHaveLength(1);
});

test("選んで渡すシークレットがあれば、再開の前に選ぶ。やめれば何も始まらず、今のセッションに残る（#897・#1539）", async ({ page }) => {
  const world = await openStart(page);
  world.replies["session_secrets.list"] = listOf([{ secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401", holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "ask", has_value: true }]);
  const suggestion = page.locator('[data-suggestion="stopped"]');
  const dialog = page.getByRole("dialog", { name: "再開するセッションに渡すもの" });
  await suggestion.click();
  await expect(dialog).toContainText("ACME_REGISTRY_TOKEN");
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/\/sessions\/claude-2$/);
  expect(resumed(world)).toEqual([]);

  await suggestion.click();
  await dialog.getByLabel("ACME_REGISTRY_TOKEN").check();
  await dialog.getByRole("button", { name: "再開" }).click();
  await expect.poll(() => resumed(world)).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: ["sec_01935b4e-7c2a-7d10-8f3e-00000000f401"] }]);
  await expect(page).toHaveURL(new RegExp(`/c/${SES}/sessions/${SES}$`));
});

test("再開を断られたら、理由を出して今のセッションに残り、空のセッションを片付けない（#897）", async ({ page }) => {
  const world = await openStart(page);
  world.replies["session_containers.resume"] = { ok: false, status: 409, reason: "containers_unavailable", message: "" };
  await page.locator('[data-suggestion="stopped"]').click();
  await expect(page.locator('[data-part="start"] [role="alert"]')).toBeVisible();
  await expect(page).toHaveURL(/\/sessions\/claude-2$/);
  expect(deleted(world)).toEqual([]);
});

test("中断したキューがあるときだけ、そう書いて再開を勧める（#897）", async ({ page }) => {
  const item = (result: string) => ({ kind: "issue", repo: "web", name: "#101", result, reason: null, title: null, position: null, waits: null });
  const queue = (result: string) => ({ machine_id: MACHINE, session_id: SES, received_at: "2026-01-02T23:59:00.000Z", queue: { status_version: "1", state: "running", concurrency: 2, running: null, items: [item(result)], runs: [] } });
  const world = await openStart(page, [queue("done")]);
  const start = page.locator('[data-part="start"]');
  await expect(start.getByRole("heading", { name: "停止中のセッションがあります" })).toBeVisible();
  await expect(start).not.toContainText("中断");
  world.replies["session_queues.list"] = listOf([queue("queued")]);
  await expect(start.getByRole("heading", { name: "中断したキューがあります" })).toBeVisible({ timeout: 15_000 });
});

import { readFileSync } from "node:fs";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 「新しいセッション」からのミッションのセッション（#1596。docs/nd-factory/mission-work.md の「セッションとしてのミッションモード」）。
// プロジェクトの欄の上の切り替えで「ミッションモード（リポジトリ外の作業）」を選ぶと、プロジェクトを含む開発の欄を隠し、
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

const DEVELOP = "プロジェクト（リポジトリの開発）";
const MISSION = "ミッションモード（リポジトリ外の作業）";
const kindButton = (dialog: Locator, name: string) => dialog.getByRole("group", { name: "セッションの種類" }).getByRole("button", { name, exact: true });
const projectField = (dialog: Locator) => dialog.getByLabel("プロジェクト", { exact: true });

async function openDialog(page: Page, w: LocalWorld): Promise<Locator> {
  await serveLocal(page, w);
  await signIn(page, "/");
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await expect(projectField(dialog)).toBeVisible();
  return dialog;
}

/** 開発の欄がすべて出る組み合わせ。2 つ目のプロジェクトに 2 つのリポジトリ・引継ぎ文書・シークレット・動いているセッションがある */
function developWorld(): LocalWorld {
  const w = world(true);
  const API = "prj_01935b4e-7c2a-7d10-8f3e-00000000a103";
  const repository = (id: string, project_id: string, github_repo: string, primary: boolean) => ({ repo_id: `repo_01935b4e-7c2a-7d10-8f3e-00000000${id}`, project_id, github_repo, primary, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] });
  w.replies["projects.list"] = listOf([
    { project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null },
    { project_id: API, team_id: TEAM, name: "acme-api", shared_document_repository: null },
  ]);
  w.replies["repositories.list"] = (item: Row) => listOf(item["project_id"] === API ? [repository("a203", API, "acme/api", true), repository("a204", API, "acme/api-docs", false)] : [repository("a201", PROJECT, "acme/web", true)]);
  w.replies["session_containers.list"] = listOf([mission(FIRST, "説明の直し", { project_id: API, repository: "acme/api-docs", branch: null, consultation: null, state: "running", step: null })]);
  w.replies["session_handoffs.list"] = listOf([{ machine_id: MACHINE, session_id: FIRST, short_id: 12, session_name: "説明の直し", session_state: "stopped", repository: "acme/api-docs", name: "organizer-acme", purpose: "説明を直す", written_at: "2026-01-02T23:50:00.000Z", received_at: "2026-01-02T23:51:00.000Z" }]);
  w.replies["session_secrets.list"] = listOf([{ secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401", holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "always", has_value: true }]);
  return w;
}

test("切り替えは説明の文の下・プロジェクトの欄の上に出て、文が切れず横にはみ出さず、プロジェクトの一覧にミッションモードは無い（#2373）", async ({ page }) => {
  const dialog = await openDialog(page, world(true));
  const buttons = [kindButton(dialog, DEVELOP), kindButton(dialog, MISSION)];
  for (const button of buttons) {
    await expect(button).toBeInViewport({ ratio: 1 });
    expect(await button.evaluate((e) => e.scrollWidth <= e.clientWidth && e.scrollHeight <= e.clientHeight)).toBe(true);
  }
  expect(await dialog.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
  const lead = (await dialog.getByText("専用のコンテナを作成し").boundingBox())!;
  const group = (await dialog.getByRole("group", { name: "セッションの種類" }).boundingBox())!;
  const field = (await projectField(dialog).boundingBox())!;
  expect(group.y).toBeGreaterThanOrEqual(lead.y + lead.height);
  expect(field.y).toBeGreaterThanOrEqual(group.y + group.height);
  await expect(projectField(dialog).locator("option")).toHaveText(["acme-web", "ndf-home"]);
});

test("ミッションモードでは開発の欄がすべて消え、プロジェクトへ戻すと選んだものと書いたものが残っている（#2373）", async ({ page }) => {
  const dialog = await openDialog(page, developWorld());
  await projectField(dialog).selectOption({ label: "acme-api" });
  await dialog.getByLabel("リポジトリ", { exact: true }).selectOption("acme/api-docs");
  await dialog.getByLabel("セッションの名前").fill("説明の続き");
  await dialog.getByLabel("ブランチ").fill("feature/docs");
  const develop = [
    projectField(dialog),
    dialog.getByLabel("リポジトリ", { exact: true }),
    dialog.getByLabel("ブランチ"),
    dialog.locator('[data-part="handoffs"]'),
    dialog.locator('[data-part="secrets"]'),
    dialog.locator('[data-part="existing-session"]'),
    dialog.getByRole("link", { name: "プロジェクトを作成" }),
  ];
  for (const part of develop) await expect(part).toBeVisible();
  await dialog.locator('[data-handoff="organizer-acme"] input').check();

  await kindButton(dialog, MISSION).click();
  for (const part of develop) await expect(part).toHaveCount(0);
  await expect(dialog.locator('[data-part="mission-note"]')).toBeVisible();
  await expect(dialog.getByLabel("セッションの名前")).toHaveValue("説明の続き");
  await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);

  await kindButton(dialog, DEVELOP).click();
  await expect(projectField(dialog).locator("option:checked")).toHaveText("acme-api");
  await expect(dialog.getByLabel("リポジトリ", { exact: true })).toHaveValue("acme/api-docs");
  await expect(dialog.getByLabel("セッションの名前")).toHaveValue("説明の続き");
  await expect(dialog.getByLabel("ブランチ")).toHaveValue("feature/docs");
  await expect(dialog.locator('[data-handoff="organizer-acme"] input')).toBeChecked();
});

test("切り替えはキーボードだけで操作でき、名前と選択の状態が読み上げに出る（#2373）", async ({ page }) => {
  const dialog = await openDialog(page, world(true));
  const group = dialog.getByRole("group", { name: "セッションの種類" });
  await expect(group).toMatchAriaSnapshot(`
    - group "セッションの種類":
      - button "${DEVELOP}" [pressed]
      - button "${MISSION}"
  `);
  // プロジェクトの一覧が届く前に開くと、プロジェクトの欄は後から出て、開いた直後のフォーカスは名前の欄に入る。
  // 欄が出た（一覧が届いた）後に開き直して、届いた後の開いた直後を見る
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await expect(dialog).toHaveCount(0);
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  // 開いた直後のフォーカスは、切り替えの次のプロジェクトの欄にある
  await expect(projectField(dialog)).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(kindButton(dialog, MISSION)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(kindButton(dialog, MISSION)).toHaveAttribute("aria-pressed", "true");
  await expect(kindButton(dialog, DEVELOP)).toHaveAttribute("aria-pressed", "false");
  await expect(kindButton(dialog, MISSION)).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Space");
  await expect(kindButton(dialog, DEVELOP)).toHaveAttribute("aria-pressed", "true");
  await expect(projectField(dialog)).toBeVisible();
});

/** プロジェクトの一覧が届く前にダイアログを開く。arrive を呼ぶと一覧が届く。passLater を呼ぶと、待たせた読み出しは止めたまま、後から送る読み出しだけを通す */
async function openBeforeProjects(page: Page, w = world(true)): Promise<{ dialog: Locator; arrive: () => void; passLater: () => void }> {
  await serveLocal(page, w);
  let arrive = () => {};
  let holding = true;
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await page.route("**/v1/projects/list", async (route) => {
    if (holding) await arrived;
    await route.fallback();
  });
  await signIn(page, "/");
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await expect(dialog.getByLabel("セッションの名前")).toBeFocused();
  await expect(projectField(dialog)).toHaveCount(0);
  return { dialog, arrive, passLater: () => void (holding = false) };
}

test("プロジェクトの一覧を読んでいる途中は「プロジェクト」のまま読んでいることを出し、ミッションモードの説明と ndf-home の案内を出さない（#2391）", async ({ page }) => {
  // ndf-home が無いと、ミッションモードでは作る案内が出る
  const { dialog, arrive } = await openBeforeProjects(page, world(false));
  await expect(kindButton(dialog, DEVELOP)).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.locator('[data-part="projects-reading"]')).toBeVisible();
  await expect(dialog.locator('[data-part="mission-note"], [data-part="mission-no-home"]')).toHaveCount(0);
  await expect(dialog.getByText("ndf-home")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "開始" })).toBeDisabled();
  arrive();
  await expect(projectField(dialog)).toBeVisible();
  await expect(dialog.locator('[data-part="projects-reading"]')).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "開始" })).toBeEnabled();
});

test("プロジェクトの一覧を待たずに、ミッションモードを選んで始められる（#2391）", async ({ page }) => {
  const w = world(true);
  w.replies["consultations.create"] = { ok: true, item: { session_id: FIRST, state: "preparing" } };
  const { dialog, passLater } = await openBeforeProjects(page, w);
  await kindButton(dialog, MISSION).click();
  await expect(dialog.locator('[data-part="mission-note"]')).toBeVisible();
  await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
  // 送る直前に API の時刻を得るための projects.list（offline/resend-time.ts）は、枠の一覧とは別の読み出しなので通す
  passLater();
  // 枠の一覧はまだ届いていない
  await kindButton(dialog, DEVELOP).click();
  await expect(dialog.locator('[data-part="projects-reading"]')).toBeVisible();
  await kindButton(dialog, MISSION).click();
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect.poll(() => w.calls.filter((c) => c.name === "consultations.create").map((c) => c.item)).toEqual([expect.objectContaining({ project_id: WORK, machine_id: MACHINE })]);
});

test("プロジェクトの一覧を読めなければ「プロジェクト」のまま、読めないことを出す（#2391）", async ({ page }) => {
  await serveLocal(page, world(false));
  await page.route("**/v1/projects/list", (route) => route.abort());
  await signIn(page, "/");
  await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "新しいセッション" });
  await expect(dialog.locator('[data-part="projects-unread"]')).toBeVisible({ timeout: 15_000 });
  await expect(kindButton(dialog, DEVELOP)).toHaveAttribute("aria-pressed", "true");
  await expect(dialog.getByRole("button", { name: "開始" })).toBeDisabled();
});

test("プロジェクトの一覧が届く前に開いても、届いたらフォーカスがプロジェクトの欄へ移る（#2334）", async ({ page }) => {
  const { dialog, arrive } = await openBeforeProjects(page);
  arrive();
  await expect(projectField(dialog)).toBeFocused();
});

test("プロジェクトの一覧が届く前に名前を書き始めていたら、届いてもフォーカスを動かさない（#2334）", async ({ page }) => {
  const { dialog, arrive } = await openBeforeProjects(page);
  await page.keyboard.type("説明の");
  arrive();
  await expect(projectField(dialog)).toBeVisible();
  await page.keyboard.type("続き");
  await expect(dialog.getByLabel("セッションの名前")).toHaveValue("説明の続き");
  await expect(dialog.getByLabel("セッションの名前")).toBeFocused();
});

test("ミッションモードを選ぶと、リポジトリとブランチの欄を出さずにマシンと名前で始め、同時に 2 つ以上持てる", async ({ page }) => {
  const w = world(true);
  let created = 0;
  w.replies["consultations.create"] = () => ({ ok: true, item: { session_id: [FIRST, SECOND][created++], state: "preparing" } });
  await serveLocal(page, w);
  await signIn(page, "/");

  // スマートフォンの幅では、会話を開くとセッションの一覧が隠れるので、一覧へ戻ってから開く
  const toList = async () => {
    if (page.viewportSize()!.width < 640 && new URL(page.url()).pathname.startsWith("/m/")) await page.locator('[data-nav="list"]').click();
  };
  const open = async () => {
    await toList();
    await page.locator(".nd-sessions").getByRole("button", { name: "新しいセッション" }).click();
    const dialog = page.getByRole("dialog", { name: "新しいセッション" });
    await expect(dialog).toBeVisible();
    await kindButton(dialog, MISSION).click();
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
  await expect(dialog.getByText(/Web/)).toHaveCount(0);
  await expect(dialog.getByLabel("PC")).toHaveValue(MACHINE);
  await dialog.getByLabel("セッションの名前").fill("来期の方針");
  w.replies["session_containers.list"] = listOf([mission(FIRST, "来期の方針")]);
  await dialog.getByRole("button", { name: "開始" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${FIRST}/sessions/${FIRST}`));
  const calls = () => w.calls.filter((c) => c.name === "consultations.create").map((c) => c.item);
  expect(calls()).toEqual([expect.objectContaining({ project_id: WORK, machine_id: MACHINE, name: "来期の方針" })]);
  expect(calls()[0]).not.toHaveProperty("theme_id");
  expect(calls()[0]).not.toHaveProperty("web");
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
  await kindButton(dialog, MISSION).click();
  const guide = dialog.locator('[data-part="mission-no-home"]');
  await expect(guide).toContainText("ndf-home");
  await expect(guide.locator('[data-part="ndf-home-create"]')).toBeVisible();
  await expect(guide.getByRole("link", { name: "ndf-home を接続" })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "開始" })).toBeDisabled();
  expect(w.calls.filter((c) => c.name === "consultations.create")).toEqual([]);
});

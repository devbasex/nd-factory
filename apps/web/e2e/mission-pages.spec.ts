import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork, USER_ID } from "./support/network.ts";

// ミッションモードのページの移し替え（#1596。docs/nd-factory/mission-work.md の「今のページの扱い」）。
// ヘッダーのモードの切り替えと最初のページの右の列はやめ、前回の続き・ほかのテーマ・考える材料・新しく考えはじめるは、ミッションのセッションの開始のページへ移す。
// テーマのページは文書を読む所だけを残し、「このテーマで続ける」でミッションのセッションを始める

type Row = Record<string, unknown>;

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SOLO = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const WORK = "prj_01935b4e-7c2a-7d10-8f3e-00000000a102";
const SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e431";
const THEMES = themesListDoc.normal[0]!;
const [FIRST, SECOND] = THEMES.items[0]!.themes;
const DETAIL = themesGetDoc.normal[0]!.item;
const CONTINUE = `テーマ「${DETAIL.name}」（${DETAIL.path}）の続きを考えます。theme.md と同じフォルダの文書を読んでから始めてください`;

const mission = (over: Row = {}): Row => ({
  machine_id: MACHINE,
  session_id: SESSION,
  project_id: WORK,
  repository: "acme/ndf-home",
  branch: `mission/${SESSION}`,
  name: "来期の方針",
  short_id: null,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c431", web: false, mission: true, push: null },
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: "2026-01-02T23:59:00.000Z",
  ...over,
});

function world(): LocalWorld {
  const w = newWorld({ session: null });
  w.replies["users.get"] = { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: WORK } };
  w.replies["teams.list"] = listOf([{ team_id: SOLO, name: "acme-dev", my_role: "owner", solo: true }]);
  w.replies["projects.list"] = listOf([{ project_id: WORK, team_id: SOLO, name: "ndf-home", shared_document_repository: null }]);
  w.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a202", project_id: WORK, github_repo: "acme/ndf-home", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["."] }]);
  w.replies["session_containers.list"] = listOf([]);
  w.replies["themes.list"] = THEMES;
  w.replies["themes.get"] = themesGetDoc.normal[0];
  w.replies["local_inputs.list"] = listOf([]);
  return w;
}

// 会話ができたミッションのセッション
const opened = (w: LocalWorld) => {
  w.replies["session_containers.list"] = listOf([mission()]);
  w.session = sessionRow({ container_id: SESSION, place: { name: "ndf-home" }, place_state: "running", session_id: "claude-1" });
};

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("ヘッダーにモードの切り替えが無く、最初のページに判断と任せているものの右の列を出さない", async ({ page }) => {
  const w = world();
  await serveLocal(page, w);
  await signIn(page, "/");
  await expect(page.locator(".nd-header [data-nav='home']")).toBeVisible();
  await expect(page.locator(".nd-header [data-nav^='mode-']")).toHaveCount(0);
  await expect(page.getByRole("group", { name: "フロントのモード" })).toHaveCount(0);
  await expect(page.locator('[data-section="moving"]')).toHaveCount(0);
  await expect(page.locator('[data-part="urgent-band"]')).toHaveCount(0);
  // 判断と異常の入口は「承認待ち・問い合わせ」だけ
  await expect(page.locator('[data-nav="waiting"]').first()).toBeAttached();
});

test("ミッションのセッションの開始のページに、前回の続き・ほかのテーマ・新しく考えはじめるが出て、押すと入力欄に入るだけで送らない", async ({ page }) => {
  const w = world();
  opened(w);
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/claude-1`);

  const start = page.locator('[data-part="mission-start"]');
  await expect(start).toBeVisible();
  // 開発の作業の案内（勧める作業）は出さない
  await expect(page.locator('[data-part="start"]')).toHaveCount(0);
  await expect(start.locator('[data-part="continue"]')).toContainText(FIRST!.name);
  await expect(start.locator('[data-part="continue"]')).toContainText(FIRST!.next!);
  await expect(start.locator('[data-part="other-themes"]')).toContainText(SECOND!.name);
  await expect(start.getByRole("link", { name: "すべてのテーマ" })).toBeVisible();

  const field = page.locator(".nd-composer textarea");
  await start.getByRole("button", { name: "続きを考える" }).click();
  await expect(field).toHaveValue(CONTINUE);
  await start.locator('[data-part="other-themes"]').getByRole("button", { name: SECOND!.name }).click();
  await expect(field).toHaveValue(`テーマ「${SECOND!.name}」（${SECOND!.path}）の続きを考えます。theme.md と同じフォルダの文書を読んでから始めてください`);
  await start.getByRole("button", { name: "この会話で考えはじめる" }).click();
  await expect(field).toHaveValue("新しいテーマを考えはじめます。まず、ねらいを一緒に決めてください");
  expect(w.calls.filter((c) => c.name === "local_inputs.create")).toEqual([]);
});

test("ndf-home が公開に変わっても、見出しに 1 行だけ知らせ、文を送れて、再開もできる", async ({ page }) => {
  const w = world();
  opened(w);
  w.replies["themes.list"] = listOf([{ ...THEMES.items[0]!, repository: "acme/ndf-home", private: false }]);
  w.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e813" } };
  w.replies["session_containers.resume"] = { ok: true, item: { session_id: SESSION, state: "resuming" } };
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/claude-1`);

  const notice = page.locator('.nd-local-head > [data-part="exposed"]');
  await expect(notice).toHaveCount(1);
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("acme/ndf-home は、今は GitHub で非公開（private）ではありません");
  await expect(page.locator('[data-part="exposed"]')).toHaveCount(1);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const field = page.locator(".nd-composer textarea");
  await field.fill("続けて");
  await page.locator(".nd-composer").getByRole("button", { name: "送る", exact: true }).click();
  await expect.poll(() => w.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item["answers"])).toEqual([["続けて"]]);

  w.replies["session_containers.list"] = listOf([mission({ state: "stopped" })]);
  await page.reload();
  await expect(notice).toHaveCount(1);
  await page.locator(".nd-local-head").getByRole("button", { name: "再開" }).click();
  await expect.poll(() => w.calls.filter((c) => c.name === "session_containers.resume")).toHaveLength(1);
});

// サブパネルの「シナリオ」（#2771。docs/nd-factory/mission-scenarios.md の「フロントの一覧」）。ミッションのセッションを見ている間だけ出す
const scenariosOn = (w: LocalWorld, names: readonly string[] = ["onboarding", "mission_scenarios"]) => {
  w.replies["feature_flags.get"] = { ok: true, item: { flags: names.map((name) => ({ name, on: true })) } };
  w.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e813" } };
};
const sentTexts = (w: LocalWorld) => w.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item);
const SETUP_SENT = [expect.objectContaining({ machine_id: MACHINE, container_id: SESSION, question_id: null, answers: ["/nd-factory:setup"], feature: "mission_scenarios" })];
// 設定と登録を変える操作。一覧を出しても選んでも、フロントからは呼ばない
const settingWrites = (w: LocalWorld) => w.calls.filter((c) => /^(setting_plans\.(apply|revert)|secrets\.(create|update)|users\.update|projects\.(create|update)|teams\.(create|update))$/.test(c.name));
const TALK = `/m/${MACHINE}/c/${SESSION}/sessions/claude-1`;
const tab = (page: Page, id: string) => page.locator(`[data-layout-panel="${id}"]`);
const panel = (page: Page) => page.locator('.nd-panel[data-panel="scenarios"]');
const openMenuItem = async (page: Page) => {
  await page.locator(".nd-head-menu .nd-menu-button").click();
  await page.locator(".nd-head-menu").getByRole("button", { name: "設定を進める", exact: true }).click();
};
const humanLine = JSON.stringify({ type: "user", uuid: "u-0", timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: "初めの発言" } });
const answerLine = (n: number) =>
  JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp: "2026-01-02T00:00:01.000Z", message: { id: `msg-${n}`, role: "assistant", model: "example-model", content: [{ type: "text", text: `応答 ${n}` }] } });

test("ミッションのセッションを開くと、サブパネルの「シナリオ」に 2 つの一覧が出て、メインパネルには出ない。行は 1 行を保つ", async ({ page }) => {
  const w = world();
  opened(w);
  scenariosOn(w);
  await serveLocal(page, w);
  await signIn(page, TALK);

  await expect(tab(page, "scenarios")).toContainText("シナリオ");
  await expect(panel(page).getByRole("region", { name: "新しく作成" }).locator("[data-scenario]")).toHaveCount(3);
  const setup = panel(page).getByRole("region", { name: "設定を進める" });
  await expect(setup).toContainText("残っている設定を 1 つずつ案内します");
  expect(await panel(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  const heights = await panel(page).locator(".nd-scenario-row").evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().height));
  expect(new Set(heights).size).toBe(1);
  // 並ぶ行に塗りつぶしのボタンを使わない
  await expect(panel(page).locator('[data-variant="primary"]')).toHaveCount(0);

  const start = page.locator('[data-part="mission-start"]');
  await expect(start.locator('[data-part="continue"]')).toBeVisible();
  await expect(start.locator("[data-scenario], [data-mission-scenario], textarea")).toHaveCount(0);
  await expect(page.getByLabel("作りたいもの（書かなくてもよい）")).toHaveCount(0);
  expect(sentTexts(w)).toEqual([]);
});

test("「新しく作成」の行を選ぶと作りたいものの欄が出て、「始める」で一緒に会話へ送る", async ({ page }) => {
  const w = world();
  opened(w);
  scenariosOn(w);
  await serveLocal(page, w);
  await signIn(page, TALK);

  await panel(page).locator('[data-scenario="browser-game"] > button').click();
  await panel(page).getByLabel("作りたいもの（書かなくてもよい）").fill("上から落ちる岩をよけるゲーム");
  expect(sentTexts(w)).toEqual([]);
  await panel(page).getByRole("button", { name: "始める", exact: true }).click();
  await expect.poll(() => sentTexts(w)).toEqual([expect.objectContaining({ question_id: null, answers: ["シナリオ「ブラウザのゲーム」（browser-game）で始める\n作りたいもの: 上から落ちる岩をよけるゲーム"], feature: "onboarding" })]);
  await expect(page.locator(".nd-composer textarea")).toHaveValue("");
});

test("人の発言が読み込み済みの範囲より前にある長い会話では、開始のページを出さず、「シナリオ」からは始められる", async ({ page }) => {
  const w = world();
  opened(w);
  scenariosOn(w);
  pushLines(w, [humanLine, ...Array.from({ length: 60 }, (_, i) => answerLine(i + 1))]);
  await serveLocal(page, w);
  await signIn(page, TALK);

  await expect(page.getByText("応答 60", { exact: true })).toBeVisible();
  // 人の発言は、まだ読み込んでいない
  await expect(page.getByText("初めの発言", { exact: true })).toHaveCount(0);
  await expect(page.locator('[data-part="mission-start"]')).toHaveCount(0);

  await page.locator(".nd-composer textarea").fill("書きかけの文");
  await panel(page).locator('[data-mission-scenario="setup"] > button').click();
  await expect.poll(() => sentTexts(w)).toEqual(SETUP_SENT);
  await expect(page.locator(".nd-composer textarea")).toHaveValue("書きかけの文");
  await expect(tab(page, "scenarios")).toBeVisible();
  expect(settingWrites(w)).toEqual([]);
});

test("応答中は、一覧の行を押せず、理由が出る", async ({ page }) => {
  const w = world();
  opened(w);
  scenariosOn(w);
  w.session = { ...w.session!, state: { kind: "working", at: new Date().toISOString() } };
  await serveLocal(page, w);
  await signIn(page, TALK);

  await expect(panel(page).locator('[data-part="scenarios-blocked"]')).toContainText("応答中のため、始められません");
  await expect(panel(page).locator('[data-mission-scenario="setup"] > button')).toBeDisabled();
});

test("選んだ文を送れなくても、書きかけの文を消さない", async ({ page }) => {
  const w = world();
  opened(w);
  scenariosOn(w);
  w.replies["local_inputs.create"] = { ok: false, status: 409, reason: "question_closed" };
  await serveLocal(page, w);
  await signIn(page, TALK);

  const field = page.locator(".nd-composer textarea");
  await field.fill("書きかけの文");
  await panel(page).locator('[data-mission-scenario="setup"] > button').click();
  await expect(page.locator('[data-part="note"][role="alert"]')).toBeVisible();
  await expect(field).toHaveValue("書きかけの文");
});

test("ミッションでないセッションへ移ると「シナリオ」のタブが消え、進捗と動かした場所は残る。閉じたら「⋯」で開くまで出さない", async ({ page }) => {
  const OTHER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e432";
  const w = world();
  opened(w);
  scenariosOn(w);
  w.replies["session_containers.list"] = listOf([mission(), mission({ session_id: OTHER, name: "開発のセッション", branch: null, consultation: null })]);
  const row = (container: string, id: string) => sessionRow({ container_id: container, place: { name: "ndf-home" }, place_state: "running", session_id: id });
  w.replies["local_sessions.list"] = (item: Row) => listOf([row(SESSION, "claude-1"), row(OTHER, "claude-2")].filter((one) => item["session_id"] === undefined || one["session_id"] === item["session_id"]));
  await serveLocal(page, w);
  await signIn(page, `${TALK}?panel=queue`);

  const paneOf = (id: string) => tab(page, id).evaluate((el) => el.closest(".dv-groupview")?.querySelectorAll("[data-layout-panel]").length);
  await expect(tab(page, "progress")).toBeVisible();
  await expect(tab(page, "scenarios")).toBeVisible();
  // 進捗を選んだまま、シナリオは後ろのタブに出る
  await expect(page.locator('.nd-panel[data-panel="queue"]')).toBeVisible();
  expect(await paneOf("scenarios")).toBe(2);
  // シナリオを、下のペインへ動かす
  await tab(page, "scenarios").click();
  await page.getByRole("button", { name: "シナリオ のパネルの操作" }).click();
  await page.locator('[data-control="move-to-terminal"]').click();
  await expect.poll(() => paneOf("scenarios")).toBe(1);

  const list = page.getByRole("navigation").getByRole("link", { name: /開発のセッション/ });
  await list.click();
  await expect(tab(page, "scenarios")).toHaveCount(0);
  await expect(tab(page, "progress")).toBeVisible();

  await page.getByRole("navigation").getByRole("link", { name: /来期の方針/ }).click();
  await expect(tab(page, "scenarios")).toBeVisible();
  expect(await paneOf("scenarios")).toBe(1);

  await tab(page, "scenarios").click();
  await tab(page, "scenarios").locator(".dv-default-tab-action").click();
  await expect(tab(page, "scenarios")).toHaveCount(0);
  await page.reload();
  await expect(tab(page, "progress")).toBeVisible();
  await expect(tab(page, "scenarios")).toHaveCount(0);
  await openMenuItem(page);
  await expect(panel(page)).toBeVisible();
});

test("後から実行が動いて開いた進捗は、「シナリオ」の前に出す", async ({ page }) => {
  const w = world();
  opened(w);
  scenariosOn(w);
  w.replies["session_queues.list"] = listOf([]);
  await serveLocal(page, w);
  await signIn(page, TALK);
  await expect(panel(page)).toBeVisible();

  const at = new Date().toISOString();
  const run = { repo: "acme", issue: 86, title: null, result: "running", step: "check", reason: null, pr: null, usd: 0.5, started_at: at, updated_at: at, steps: [{ id: "check", label: "検査", state: "running", seconds: null, retries: 0, output: null }] };
  w.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SESSION, received_at: at, queue: { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [run] } }]);
  // キューは 10 秒ごとに読む
  await expect(page.locator('.nd-panel[data-panel="queue"]')).toBeVisible({ timeout: 20_000 });
  await expect(tab(page, "scenarios")).toBeVisible();
});

test("スマートフォンの幅では、「⋯」の「設定を進める」が一覧を全面に開き、選ぶと会話へ戻って送る。進捗のタブからも移れる", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const w = world();
  opened(w);
  scenariosOn(w);
  await serveLocal(page, w);
  await signIn(page, TALK);

  await expect(page.locator('[data-part="mission-start"]')).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await openMenuItem(page);
  await expect(panel(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await panel(page).getByRole("tab", { name: "進捗" }).click();
  await page.locator(".nd-panel").getByRole("tab", { name: "シナリオ" }).click();
  await panel(page).locator('[data-mission-scenario="setup"] > button').click();
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => sentTexts(w)).toEqual(SETUP_SENT);
});

test("トグルが両方 Off なら、「シナリオ」のタブも「⋯」の項目も出さない", async ({ page }) => {
  const w = world();
  opened(w);
  scenariosOn(w, ["local_browser"]);
  await serveLocal(page, w);
  await signIn(page, `${TALK}?panel=queue`);
  await expect(tab(page, "progress")).toBeVisible();
  await page.locator(".nd-head-menu .nd-menu-button").click();
  await expect(page.getByRole("button", { name: "ターミナルに接続" })).toBeVisible();
  await expect(page.getByText("設定を進める", { exact: true })).toHaveCount(0);
  await expect(page.getByText("シナリオ", { exact: true })).toHaveCount(0);
});

test("テーマのページは文書を読む所だけで、「このテーマで続ける」でミッションのセッションを始め、続きを頼む文が会話の入力欄に入る", async ({ page }) => {
  const w = world();
  w.replies["consultations.create"] = { ok: true, item: { session_id: SESSION, state: "preparing" } };
  await serveLocal(page, w);
  await signIn(page, `/p/${WORK}/themes/${DETAIL.theme_id}`);

  const main = page.locator("main");
  await expect(main.locator('[data-section="aim"]')).toContainText("製品を良くする提案");
  // 相談の欄・材料を足す・伝える・新しいプロジェクト・説明の資料・書く前の差分は無い
  await expect(page.getByRole("complementary", { name: "AI と相談" })).toHaveCount(0);
  for (const name of ["文書に書く", "既存のプロジェクトへ伝える", "新しいプロジェクトにする", "説明の資料にする"]) await expect(main.getByText(name, { exact: true })).toHaveCount(0);
  await expect(main.getByText("材料を追加")).toHaveCount(0);
  // Web はいつも使えるので、使うかを選ばせない（#2415）
  await expect(main.getByText(/Web/)).toHaveCount(0);

  w.replies["session_containers.list"] = listOf([mission({ state: "preparing", step: "image", name: DETAIL.name })]);
  await main.getByRole("button", { name: "このテーマで続ける" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SESSION}/sessions/${SESSION}`));
  const calls = w.calls.filter((c) => c.name === "consultations.create").map((c) => c.item);
  expect(calls).toEqual([expect.objectContaining({ project_id: WORK, machine_id: MACHINE, name: DETAIL.name })]);
  // テーマを指さずに、新しいミッションのセッションを始める
  expect(calls[0]).not.toHaveProperty("theme_id");
  expect(calls[0]).not.toHaveProperty("web");

  // 会話ができたら、続きを頼む文が入力欄に入る。送らない
  opened(w);
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SESSION}/sessions/claude-1`), { timeout: 10_000 });
  await expect(page.locator(".nd-composer textarea")).toHaveValue(CONTINUE);
  expect(w.calls.filter((c) => c.name === "local_inputs.create")).toEqual([]);
});

import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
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

// オンボーディング（#1813。docs/nd-factory/onboarding.md の「入口」）。トグル onboarding が On のときだけ、新しく考えはじめる所を「新しく作る」に広げる
const onboardingOn = (w: LocalWorld) => {
  w.replies["feature_flags.get"] = { ok: true, item: { flags: [{ name: "onboarding", on: true }] } };
  w.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e813" } };
};
const sentTexts = (w: LocalWorld) => w.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item);

test("「新しく作る」のシナリオを押すと、作りたいものと一緒にすぐ会話へ送り、入力欄には入れない", async ({ page }) => {
  const w = world();
  opened(w);
  onboardingOn(w);
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/claude-1`);

  const making = page.locator('[data-part="new-making"]');
  await expect(making).toBeVisible();
  await expect(page.locator('[data-part="new-thinking"]')).toHaveCount(0);
  await expect(making.locator("[data-scenario]")).toHaveCount(3);
  await expect(making.locator('[data-scenario="phone-game"]')).toContainText("スマホのゲーム");
  // 「作りたいもの」は書かなくても始められる。書けば、AI はそこに答えのある問いを飛ばす
  await making.getByLabel("作りたいもの（書かなくてもよい）").fill("上から落ちる岩をよけるゲーム");
  await making.getByRole("button", { name: "ブラウザのゲーム" }).click();
  await expect.poll(() => sentTexts(w)).toEqual([expect.objectContaining({ question_id: null, answers: ["シナリオ「ブラウザのゲーム」（browser-game）で始める\n作りたいもの: 上から落ちる岩をよけるゲーム"] })]);
  await expect(page.locator(".nd-composer textarea")).toHaveValue("");
});

test("作りたいものを書かずにシナリオを押すと、シナリオだけを送る。考えはじめる道も残る", async ({ page }) => {
  const w = world();
  opened(w);
  onboardingOn(w);
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/claude-1`);

  const making = page.locator('[data-part="new-making"]');
  await making.getByRole("button", { name: "この会話で考えはじめる" }).click();
  await expect(page.locator(".nd-composer textarea")).toHaveValue("新しいテーマを考えはじめます。まず、ねらいを一緒に決めてください");
  expect(sentTexts(w)).toEqual([]);
  await making.getByRole("button", { name: "自由" }).click();
  await expect.poll(() => sentTexts(w)).toEqual([expect.objectContaining({ answers: ["シナリオ「自由」（free）で始める"] })]);
});

test("会話が消えても、新しいミッションのセッションの「前回の続き」から、そのテーマの続きを頼める", async ({ page }) => {
  // 答えは theme.md と同じフォルダの requirements.md にあり、AI は案内に従って答えていない問いから続ける（会話の記録には頼らない）
  const w = world();
  opened(w);
  onboardingOn(w);
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/claude-1`);

  const start = page.locator('[data-part="mission-start"]');
  await expect(start.locator('[data-part="new-making"]')).toBeVisible();
  await start.getByRole("button", { name: "続きを考える" }).click();
  await expect(page.locator(".nd-composer textarea")).toHaveValue(CONTINUE);
  expect(sentTexts(w)).toEqual([]);
});

test("トグル onboarding が Off なら、「新しく作る」を出さず、今の「新しく考えはじめる」のまま", async ({ page }) => {
  const w = world();
  opened(w);
  await serveLocal(page, w);
  await signIn(page, `/m/${MACHINE}/c/${SESSION}/sessions/claude-1`);
  await expect(page.locator('[data-part="new-thinking"]')).toBeVisible();
  await expect(page.locator('[data-part="new-making"]')).toHaveCount(0);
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

  w.replies["session_containers.list"] = listOf([mission({ state: "preparing", step: "image", name: DETAIL.name })]);
  await main.getByRole("button", { name: "このテーマで続ける" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SESSION}/sessions/${SESSION}`));
  const calls = w.calls.filter((c) => c.name === "consultations.create").map((c) => c.item);
  expect(calls).toEqual([expect.objectContaining({ project_id: WORK, machine_id: MACHINE, web: false, name: DETAIL.name })]);
  // テーマを指さずに、新しいミッションのセッションを始める
  expect(calls[0]).not.toHaveProperty("theme_id");

  // 会話ができたら、続きを頼む文が入力欄に入る。送らない
  opened(w);
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SESSION}/sessions/claude-1`), { timeout: 10_000 });
  await expect(page.locator(".nd-composer textarea")).toHaveValue(CONTINUE);
  expect(w.calls.filter((c) => c.name === "local_inputs.create")).toEqual([]);
});

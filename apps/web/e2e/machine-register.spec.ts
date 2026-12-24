import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { snapshotCount } from "./support/device-db.ts";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { menuOutside, menuShape, smallTargets } from "./support/measure.ts";
import { claudeAccounts, openNdfAuths } from "./support/mobile-screens.ts";
import { CREATED_AT, goOffline, signIn, signInSaved, stubNetwork, USER_ID } from "./support/network.ts";
import { checkSecretEye } from "./support/secret-eye.ts";

// マシンの登録（R20）と NDF の認証（R19 の項目）を途中で読み直しても続きから進むことと、つながらないときの R19（#668）。
// 登録と認証の進みは作り物のサーバーが持ち、答えを変えて、ターミナルとマシンの側の進みを表す。コードはどれも作り物の値

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const LOGIN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e801";
const REG_CODE = "example-registration-code-1";
const CONFIRM = "123456";
const RENEWED = "654321";
const DOWNLOAD = { url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" };

const registration = (over: Record<string, unknown> = {}) => ({
  ok: true,
  item: { machine_id: MACHINE, step: "waiting", name: null, os: null, update: false, attempts_left: 3, containers: null, runtime_outdated: false, expires_at: "2026-01-03T00:10:00.000Z", ...over },
});
const auths = (over: Record<string, unknown> = {}) => ({ ok: true, item: { machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, unused: [], logins: [], ...over } });
const githubLogin = (over: Record<string, unknown>) => ({
  login_id: LOGIN,
  kind: "github",
  name: null,
  removal: false,
  state: "waiting",
  url: "https://github.com/login/device",
  user_code: "ABCD-1234",
  public_key: null,
  problem: null,
  phase: null,
  build_steps: null,
  image_started_at: null,
  phase_reported_at: null,
  created_at: "2026-01-03T00:00:00.000Z",
  expires_at: "2026-01-03T00:10:00.000Z",
  ...over,
});

function world(): LocalWorld {
  const w = newWorld();
  w.replies = {
    "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" }]),
    "projects.list": listOf([]),
    "repositories.list": listOf([]),
    "github_installations.list": listOf([]),
    "machine_downloads.list": listOf([DOWNLOAD]),
    "machine_registrations.create": {
      ok: true,
      item: { machine_id: MACHINE, code: REG_CODE, confirm_code: CONFIRM, commands: { macos: `nd-runtime setup --code ${REG_CODE}`, linux: `nd-runtime setup --code ${REG_CODE}` }, expires_at: "2026-01-03T00:10:00.000Z" },
    },
    "machine_registrations.get": registration(),
    "machine_registrations.confirm_code": { ok: true, item: { machine_id: MACHINE, confirm_code: RENEWED } },
    "ndf_auths.get": auths(),
  };
  return w;
}

const screen = (page: Page) => page.locator('main [data-part="machine-register"]');
const calls = (w: LocalWorld, name: string) => w.calls.filter((c) => c.name === name).length;
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

test("登録の途中で読み直しても、同じ登録の続きから完了まで進み、コードは URL に残らない", async ({ page }) => {
  const w = world();
  await serveLocal(page, w);
  await signIn(page, "/me/machines/new");
  await expect(screen(page).locator('[data-step="waiting"]')).toContainText(REG_CODE);
  await expect(page).toHaveURL(new RegExp(`/me/machines/new\\?machine=${MACHINE}$`));
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);

  // コマンドを打ちに離れて、戻ったときに読み直された。待つページから続き、登録は作り直さない
  await page.reload();
  await expect(screen(page).locator('[data-step="waiting"]')).toContainText("もう実行したなら、このまま待ってください");
  w.replies["machine_registrations.get"] = registration({ step: "found", name: "acme-linux", os: "linux" });
  await expect(screen(page).locator('[data-step="found"]')).toContainText("acme-linux");

  // 確認コードは出し直してから打つ
  await screen(page).getByRole("button", { name: "確認コードを出し直す" }).click();
  await expect(screen(page).locator('[data-part="confirm-code"]')).toHaveText(RENEWED);
  expect(await fits(page)).toBe(true);

  // 動作環境の段で読み直しても、同じ段から続く
  w.replies["machine_registrations.get"] = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "docker_unavailable" });
  await expect(screen(page).locator('[data-step="environment"]')).toContainText("Docker");
  await page.reload();
  await expect(screen(page).locator('[data-step="environment"]')).toContainText("Docker");
  w.replies["machine_registrations.get"] = registration({ step: "ready", name: "acme-linux", os: "linux", containers: "ready" });
  await expect(screen(page).locator('[data-step="done"]')).toContainText("acme-linux を登録しました");
  expect(calls(w, "machine_registrations.create")).toBe(1);
  for (const code of [REG_CODE, CONFIRM, RENEWED]) expect(page.url()).not.toContain(code);

  // 次の NDF の認証は、登録した PC の続けて許可を開く（#895）
  await screen(page).getByRole("link", { name: "次へ: NDF の認証を設定" }).click();
  await expect(page).toHaveURL(new RegExp(`/me\\?item=auth&machine=${MACHINE}$`));
  await expect(page.locator('main [data-part="auth-setup-wizard"]')).toBeVisible();
});

test("登録のコマンドは OS を替えてもそのまま出て、どの OS でも Node.js の用意を案内しない（#1718）", async ({ page }) => {
  const w = world();
  await serveLocal(page, w);
  await signIn(page, "/me/machines/new");
  const waiting = screen(page).locator('[data-step="waiting"]');
  await expect(waiting).toContainText(REG_CODE);
  for (const os of ["macOS", "Linux", "Windows（WSL2）"]) {
    await waiting.getByRole("button", { name: os, exact: true }).click();
    await expect(waiting.getByRole("button", { name: os, exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(waiting).toContainText(REG_CODE);
    await expect(waiting).not.toContainText("Node.js");
    await expect(waiting).not.toContainText("brew install node");
    // Mac でも許可の窓は出ないので、案内しない（#1965）
    await expect(waiting).not.toContainText("ほかのアプリのデータ");
    expect(await fits(page)).toBe(true);
  }
});

test("NDF の認証の途中で読み直しても、同じログインのコードから続き、設定済みになる", async ({ page }) => {
  const w = world();
  w.replies["ndf_auth_logins.create"] = { ok: true, item: { login_id: LOGIN, state: "requested" } };
  await serveLocal(page, w);
  await signIn(page, `/me/machines?machine=${MACHINE}&item=auth`);
  const github = page.locator('main [data-part="ndf-auth-github"]');
  const start = github.getByRole("button", { name: "設定する", exact: true });
  await expect(start).toBeVisible();
  // 押した直後の読み直しから、始めたログインが載る
  w.replies["ndf_auths.get"] = auths({ logins: [githubLogin({ state: "requested", url: null, user_code: null })] });
  await start.click();
  await expect.poll(() => calls(w, "ndf_auth_logins.create")).toBe(1);
  // 初回の準備の間は、段の数のバーと一文と経過時間を出し、行にも準備中と出す（#691）
  const now = new Date().toISOString();
  w.replies["ndf_auths.get"] = auths({ logins: [githubLogin({ state: "requested", url: null, user_code: null, phase: "image", build_steps: { step: 3, total: 8 }, image_started_at: now, phase_reported_at: now })] });
  const working = page.locator('main [data-part="ndf-auth-login"] [data-part="working"]');
  await expect(working.getByRole("status")).toHaveText("初回の準備をしています。数分かかります（2 回目からは不要です）", { timeout: 10_000 });
  await expect(working.locator("progress")).toHaveAttribute("value", "3");
  await expect(working).toContainText("経過");
  await expect(github).toContainText("準備中");
  w.replies["ndf_auths.get"] = auths({ logins: [githubLogin({})] });
  await expect(page.locator('main [data-part="ndf-auth-user-code"]')).toHaveText("ABCD-1234", { timeout: 10_000 });

  // GitHub の画面から戻ったときに読み直された
  await page.reload();
  await expect(page.locator('main [data-part="ndf-auth-user-code"]')).toHaveText("ABCD-1234");
  expect(calls(w, "ndf_auth_logins.create")).toBe(1);
  expect(page.url()).not.toContain("ABCD-1234");

  w.replies["ndf_auths.get"] = auths({ statuses: [{ kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null }], logins: [githubLogin({ state: "succeeded", url: null, user_code: null })] });
  await expect(github).toContainText("設定済み", { timeout: 10_000 });
});

test("workflow の権限が無い GitHub の行に案内と「権限を追加」が出て、追加すると消える（#781）", async ({ page }, testInfo) => {
  const w = world();
  const ready = { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null };
  w.replies["ndf_auths.get"] = auths({ statuses: [{ ...ready, workflow_missing: true }] });
  w.replies["ndf_auth_logins.create"] = { ok: true, item: { login_id: LOGIN, state: "requested" } };
  await serveLocal(page, w);
  await signIn(page, `/me/machines?machine=${MACHINE}&item=auth`);
  const github = page.locator('main [data-part="ndf-auth-github"]');
  await expect(github).toContainText("CI の定義を変更する権限がありません");
  await expect(github.locator(".nd-badge")).toContainText("設定済み");
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("ndf-auths-workflow-missing.png"), fullPage: true });

  w.replies["ndf_auths.get"] = auths({ statuses: [{ ...ready, workflow_missing: true }], logins: [githubLogin({})] });
  await github.getByRole("button", { name: "権限を追加" }).click();
  await expect(github.locator('[data-part="ndf-auth-user-code"]')).toHaveText("ABCD-1234", { timeout: 10_000 });
  expect(w.calls.find((c) => c.name === "ndf_auth_logins.create")?.item).toMatchObject({ kind: "github" });

  w.replies["ndf_auths.get"] = auths({ statuses: [ready], logins: [githubLogin({ state: "succeeded", url: null, user_code: null })] });
  await expect(github.getByRole("button", { name: "ログインし直す" })).toBeVisible({ timeout: 10_000 });
  await expect(github).not.toContainText("CI の定義を変更する権限がありません");
  await expect(github.getByRole("button", { name: "権限を追加" })).toHaveCount(0);
});

// 行の要素の左端の x 座標。行どうしで比べる
const lefts = async (rows: Locator, part: string): Promise<number[]> => {
  const xs: number[] = [];
  for (const row of await rows.all()) xs.push(Math.round((await row.locator(part).first().boundingBox())!.x));
  return xs;
};

test("NDF の認証は、どの行も左端・状態のラベル・操作のボタンの位置がそろい、途中の表示はその行の下に出る（#712）", async ({ page }, testInfo) => {
  const w = world();
  const statuses = [
    { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null },
    { kind: "claude", name: "main", state: "ready", usage_percent: 42, resets_at: "2026-01-03T05:00:00.000Z" },
    { kind: "claude", name: "sub", state: "relogin", usage_percent: null, resets_at: null },
    { kind: "codex", name: null, state: "unset", usage_percent: null, resets_at: null },
    { kind: "kiro", name: null, state: "unset", usage_percent: null, resets_at: null },
  ];
  // 済んだ後（GitHub・main）・失敗（sub）・未設定（Codex・Kiro）
  const failed = githubLogin({ kind: "claude", name: "sub", state: "failed", problem: "rejected", url: null, user_code: null });
  w.replies["ndf_auths.get"] = auths({ statuses, logins: [failed] });
  w.replies["ndf_auth_logins.create"] = { ok: true, item: { login_id: LOGIN, state: "requested" } };
  await serveLocal(page, w);
  await signIn(page, `/me/machines?machine=${MACHINE}&item=auth`);
  const panel = page.locator('main [data-part="ndf-auths"]');
  // Claude アカウントは表の行で並ぶので（#1319）、列をそろえるのは GitHub・Codex・Kiro の行
  const rows = panel.locator(".nd-auth-row:not([data-part='ndf-auth-add'])");
  await expect(rows).toHaveCount(3);
  await expect(panel.locator('[data-part="ndf-auth-account"]')).toHaveCount(2);
  await expect(panel.locator('[data-name="sub"]')).toContainText("認証コードが違うか");
  const aligned = async (label: string) => {
    for (const part of [".nd-auth-line", ".nd-badge", ".nd-auth-name", ".nd-auth-actions button"]) {
      const xs = await lefts(rows, part);
      expect(new Set(xs).size, `${label} ${part} ${xs.join(",")}`).toBe(1);
    }
    expect(await fits(page), label).toBe(true);
  };
  await aligned("light");
  await page.screenshot({ path: testInfo.outputPath("ndf-auths-done-failed-unset.png"), fullPage: true });

  // ダークモードでも同じ位置で、文字と背景の対比に当たりが無い
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await aligned("dark");
  const { violations } = await new AxeBuilder({ page }).include('main [data-part="ndf-auths"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => v.id)).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath("ndf-auths-dark.png"), fullPage: true });
  await page.emulateMedia({ colorScheme: "light" });

  // アカウントの追加はキーボードだけで、その場に開いた名前の欄から始められる
  const add = panel.locator('[data-part="ndf-auth-add"]');
  await add.getByRole("button", { name: "Claude アカウントを追加" }).focus();
  await page.keyboard.press("Enter");
  await expect(add.getByRole("textbox")).toBeFocused();
  await page.keyboard.type("third");
  // 押した直後の読み直しから、始めたログインがその行の下に載る
  w.replies["ndf_auths.get"] = auths({ statuses, logins: [githubLogin({}), githubLogin({ login_id: LOGIN.replace(/1$/, "2"), kind: "claude", name: "third", state: "requested", url: null, user_code: null, created_at: new Date().toISOString() })] });
  await page.keyboard.press("Enter");
  await expect.poll(() => w.calls.find((c) => c.name === "ndf_auth_logins.create")?.item).toMatchObject({ kind: "claude", name: "third" });

  // 設定の途中: GitHub の行の下にコードと許可の画面を開くボタンが、third の行の下に今の段階が出る
  const github = panel.locator('[data-part="ndf-auth-github"]');
  await expect(github.locator('[data-part="ndf-auth-login"] [data-part="ndf-auth-user-code"]')).toHaveText("ABCD-1234", { timeout: 10_000 });
  await expect(github.locator(".nd-badge")).toHaveText(["▶準備中"]);
  await expect(github.getByRole("button", { name: "コードをコピーして許可の画面を開く" })).toBeVisible();
  await expect(panel.locator('[data-name="third"] [data-part="working"]')).toContainText("PC に接続しています");
  await expect(rows).toHaveCount(3);
  await expect(panel.locator('[data-part="ndf-auth-account"]')).toHaveCount(3);
  for (const part of [".nd-auth-line", ".nd-badge", ".nd-auth-name"]) expect(new Set(await lefts(rows, part)).size, part).toBe(1);
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("ndf-auths-in-progress.png"), fullPage: true });
});

// 要素の文字が並ぶ行の数
const textLines = (locator: Locator) =>
  locator.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  });

for (const [locale, label] of [
  ["ja", "Claude アカウントを追加"],
  ["en", "Add Claude account"],
] as const) {
  test(`「${label}」のボタンは、名前の列の左端から 1 行で出て、横にはみ出さない（#926）`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "幅は試験の中で 1440・1280・360 px に変える");
    const w = world();
    const logins = [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false }];
    w.replies["users.get"] = { ok: true, item: { user_id: USER_ID, display_name: "acme", locale, conversation_language: locale, time_zone: "Asia/Tokyo", color_theme: "standard", created_at: CREATED_AT, logins, version: 1 } };
    const statuses = [
      { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null },
      { kind: "claude", name: "main", state: "ready", usage_percent: null, resets_at: null },
    ];
    w.replies["ndf_auths.get"] = auths({ statuses });
    await serveLocal(page, w);
    await signIn(page, `/me/machines?machine=${MACHINE}&item=auth`);
    const panel = page.locator('main [data-part="ndf-auths"]');
    const add = panel.locator('[data-part="ndf-auth-add"]').getByRole("button", { name: label, exact: true });
    await expect(add).toBeVisible();
    const rows = panel.locator(".nd-auth-row:not([data-part='ndf-auth-add'])");
    for (const width of [1440, 1280, 360]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await textLines(add), `${width}`).toBe(1);
      // 広い幅では名前の列の左端に、スマートフォンの幅では行の左端（状態のラベルの左端）にそろう
      const [x] = await lefts(rows, width < 640 ? ".nd-badge" : ".nd-auth-name");
      expect(Math.round((await add.boundingBox())!.x), `${width}`).toBe(x);
      expect(await fits(page), `${width}`).toBe(true);
    }
  });
}

test.describe("つながらないとき", () => {
  test.use({ serviceWorkers: "allow" });

  test("「自分のマシン」を端末の写しから読め、登録・認証・保存・解除は押せない", async ({ page }) => {
    const w = world();
    await serveLocal(page, w);
    await signInSaved(page, "/me/machines");
    const machines = page.locator('main [data-part="local-machines"]');
    await expect(machines).toHaveAttribute("data-state", "rows");
    await expect.poll(() => snapshotCount(page, "own-machines")).toBe(1);

    await goOffline(page);
    const before = w.calls.length;
    await page.goto("/me/machines?item=environment");
    await expect(machines.locator('[data-item="environment"] .nd-settings-body')).toContainText("acme-pc");
    await expect(machines.getByRole("button", { name: "PC を登録" })).toBeDisabled();
    await machines.locator('[data-item="containers"]').getByRole("button").click();
    await expect(machines.locator("[data-place]").first()).toBeVisible();
    // コンテナの項目には、押せる操作が無い
    await expect(machines.locator('[data-item="containers"] .nd-settings-body button:enabled')).toHaveCount(0);
    await machines.locator('[data-item="limits"] .nd-settings-head').click();
    await expect(machines.getByRole("button", { name: "保存" })).toBeDisabled();
    await machines.locator('[data-item="removal"] .nd-settings-head').click();
    await expect(machines.locator('[data-item="removal"] .nd-settings-body').getByRole("button")).toBeDisabled();
    await machines.locator('[data-item="auth"] .nd-settings-head').click();
    await expect(machines.locator('[data-item="auth"] .nd-settings-body')).toContainText("オンラインになると表示できます");
    await expect(machines.locator('[data-item="auth"] .nd-settings-body button:enabled')).toHaveCount(0);
    expect(await fits(page)).toBe(true);
    expect(w.calls).toHaveLength(before);
  });
});

// 足りない認証の続けて許可（#895）。1 台目の PC で、必須の 2 件を最後まで進める
test("アカウントの「NDF の認証」は、足りない認証を続けて許可でき、どの段でも横にはみ出さない", async ({ page }, testInfo) => {
  const w = world();
  const ready = (kind: string, name: string | null = null) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null });
  w.machine = { ...w.machine, name: "acme-very-long-machine-name-for-the-office-laptop" };
  await serveLocal(page, w);
  await signIn(page, "/me?item=auth");
  const setup = page.locator('main [data-part="auth-setup"]');
  const check = async (name: string) => {
    expect(await fits(page), name).toBe(true);
    expect(await smallTargets(page), name).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`auth-setup-${name}.png`), fullPage: true });
  };
  // 1 台目の PC なので、必須の 2 件だけが足りない
  await expect(setup).toContainText("あと 2 件");
  await check("list");

  w.replies["ndf_auth_logins.create"] = { ok: true, item: { login_id: LOGIN, state: "requested" } };
  await setup.getByRole("button", { name: "2 件を続けて許可" }).click();
  w.replies["ndf_auths.get"] = auths({ logins: [githubLogin({})] });
  await expect(setup.locator('[data-part="ndf-auth-user-code"]')).toHaveText("ABCD-1234", { timeout: 10_000 });
  await check("login");
  const { violations } = await new AxeBuilder({ page }).include('main [data-part="auth-setup"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => v.id)).toEqual([]);

  // 許可の画面から戻ったときに読み直されても、同じログインから続く
  await page.reload();
  await expect(setup.locator('[data-part="ndf-auth-user-code"]')).toHaveText("ABCD-1234");
  expect(calls(w, "ndf_auth_logins.create")).toBe(1);

  w.replies["ndf_auths.get"] = auths({ logins: [githubLogin({ state: "failed", problem: "expired", url: null, user_code: null })] });
  await expect(setup.getByRole("button", { name: "やり直す" })).toBeVisible({ timeout: 10_000 });
  await expect(setup.getByRole("button", { name: "飛ばす" })).toBeVisible();
  await check("stopped");
  // やり直した GitHub までは同じ ID で、その次に始める Claude アカウントは別の ID で答える
  const claude = LOGIN.replace(/1$/, "2");
  Object.defineProperty(w.replies, "ndf_auth_logins.create", { enumerable: true, get: () => ({ ok: true, item: { login_id: calls(w, "ndf_auth_logins.create") <= 2 ? LOGIN : claude, state: "requested" } }) });
  await setup.getByRole("button", { name: "やり直す" }).click();

  // GitHub が済むと、入っている名前 main で Claude アカウントのログインを続けて始める（#1543）
  w.replies["ndf_auths.get"] = auths({ statuses: [ready("github")], logins: [githubLogin({ state: "succeeded", url: null, user_code: null })] });
  await expect.poll(() => w.calls.filter((c) => c.name === "ndf_auth_logins.create").at(-1)?.item, { timeout: 10_000 }).toMatchObject({ machine_id: MACHINE, kind: "claude", name: "main" });
  w.replies["ndf_auths.get"] = auths({ statuses: [ready("github")], logins: [githubLogin({ login_id: claude, kind: "claude", name: "main", user_code: null, public_key: `B${"A".repeat(86)}` }), githubLogin({ state: "succeeded", url: null, user_code: null })] });
  await expect(setup.getByLabel("認証コード")).toBeVisible({ timeout: 10_000 });
  // 認証コードも、目のボタンで見せて隠せる（#2118）
  await checkSecretEye(setup, setup.getByLabel("認証コード"), "example-auth-code");
  await check("claude");
  w.replies["ndf_auths.get"] = auths({ statuses: [ready("github"), ready("claude", "main")], logins: [githubLogin({ login_id: claude, kind: "claude", name: "main", state: "succeeded", url: null, user_code: null })] });
  await expect(setup).toContainText("の認証がそろいました", { timeout: 10_000 });
  await check("finished");
});

// 「この PC では使わない」の表示と切り替え（#896）。設定の「アカウント」と「所有PC」の両方
test("「このPCでは使わない」は、アカウントと所有PC のどちらで切り替えても、横にはみ出さない", async ({ page }, testInfo) => {
  const w = world();
  const LONG = "account-with-a-very-long-name-01";
  const ready = (kind: string, name: string | null = null, state = "ready") => ({ kind, name, state, usage_percent: null, resets_at: null });
  const statuses = [ready("github"), ready("claude", "main"), ready("claude", LONG, "relogin"), ready("codex", null, "relogin")];
  w.replies["ndf_auths.get"] = auths({ statuses });
  w.replies["ndf_auths.update"] = { ok: true, item: { machine_id: MACHINE, unused: [] } };
  await serveLocal(page, w);
  await signIn(page, `/me?item=auth&machine=${MACHINE}`);
  const check = async (part: string, name: string) => {
    expect(await fits(page), name).toBe(true);
    expect(await smallTargets(page), name).toEqual([]);
    // 押せる要素が、上に固定した見出しの下へ半分流れた位置で測ると、大きさが足りないと数えられる。その位置はフォントで変わるので、上端に戻して測る
    await page.evaluate(() => window.scrollTo(0, 0));
    const { violations } = await new AxeBuilder({ page }).include(`main [data-part="${part}"]`).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => v.id), name).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`unused-${name}.png`), fullPage: true });
  };
  const setup = page.locator('main [data-part="auth-setup"]');
  await expect(setup.getByRole("button", { name: /このPCでは使わない/ })).toHaveCount(2);
  await check("auth-setup", "account-choose");
  const unused = [{ kind: "claude", name: LONG }, { kind: "codex", name: null }];
  w.replies["ndf_auths.get"] = auths({ statuses, unused });
  await setup.getByRole("button", { name: `このPCでは使わない: Claude アカウント ${LONG}` }).click();
  await expect(setup).toContainText("の認証がそろいました");
  expect(w.calls.find((c) => c.name === "ndf_auths.update")?.item).toEqual({ machine_id: MACHINE, kind: "claude", name: LONG, unused: true });
  await setup.getByRole("button", { name: "閉じる" }).click();
  await expect(setup.getByRole("button", { name: /^使う/ })).toHaveCount(2);
  await check("auth-setup", "account-list");

  await page.goto(`/me/machines?machine=${MACHINE}&item=auth`);
  const panel = page.locator('main [data-part="ndf-auths"]');
  const row = panel.locator(`[data-name="${LONG}"]`);
  await expect(row).toContainText("使わない");
  await check("ndf-auths", "machine-unused");
  // Claude アカウントの行の操作は、広い欄では「⋯」のメニュー、狭い欄では名前を押して開く所にある（#1319）
  const openActions = async () => {
    const opener = row.locator(".nd-account-open");
    if (await opener.isVisible()) {
      if ((await opener.getAttribute("aria-expanded")) !== "true") await opener.click();
    } else {
      await row.getByRole("button", { name: `${LONG} の操作` }).click();
    }
  };
  await openActions();
  w.replies["ndf_auths.get"] = auths({ statuses });
  await row.getByRole("button", { name: "使う" }).click();
  await openActions();
  await expect(row.getByRole("button", { name: "このPCでは使わない" })).toBeVisible();
  await check("ndf-auths", "machine-choose");
});

// Claude アカウントをまとめて追加するページ（#927）。どの段でも、ボタンは 1 行で出て、横にはみ出さない
for (const locale of ["ja", "en"] as const) {
  test(`アカウントの「NDF の認証」で Claude アカウントを追加する間、ボタンは 1 行で横にはみ出さない（${locale}・#927）`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "幅は試験の中で 1280・360 px に変える");
    const words = { ja: ["Claude アカウントを追加", "追加を始める"], en: ["Add Claude account", "Start adding"] }[locale] as [string, string];
    const w = world();
    const logins = [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false }];
    w.replies["users.get"] = { ok: true, item: { user_id: USER_ID, display_name: "acme", locale, conversation_language: locale, time_zone: "Asia/Tokyo", color_theme: "standard", created_at: CREATED_AT, logins, version: 1 } };
    w.machine = { ...w.machine, name: "acme-very-long-machine-name-for-the-office-laptop" };
    const NAME = "account-with-a-very-long-name-01";
    const ready = (kind: string, name: string | null = null) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null });
    const statuses = [ready("github"), ready("claude", "main")];
    w.replies["ndf_auths.get"] = auths({ statuses });
    w.replies["ndf_auth_logins.create"] = { ok: true, item: { login_id: LOGIN, state: "requested" } };
    await serveLocal(page, w);
    await signIn(page, "/me?item=auth");
    const setup = page.locator('main [data-part="auth-setup"]');
    const check = async (name: string) => {
      for (const width of [1280, 360]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await fits(page), `${name} ${width}`).toBe(true);
        expect(await smallTargets(page), `${name} ${width}`).toEqual([]);
        for (const button of await setup.locator("button, a.nd-button").all()) expect(await textLines(button), `${name} ${width} ${await button.textContent()}`).toBe(1);
        await page.screenshot({ path: testInfo.outputPath(`auth-add-${name}-${width}.png`), fullPage: true });
      }
      const { violations } = await new AxeBuilder({ page }).include('main [data-part="auth-setup"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
      expect(violations.map((v) => v.id), name).toEqual([]);
    };
    const add = setup.getByRole("button", { name: words[0], exact: true });
    await expect(add).toBeEnabled();
    await check("list");
    await add.click();
    await expect(setup.getByRole("textbox")).toBeFocused();
    await page.keyboard.type("main");
    await expect(setup.getByRole("button", { name: words[1] })).toBeDisabled();
    await check("exists");
    await setup.getByRole("textbox").fill(NAME);
    await check("form");
    await setup.getByRole("button", { name: words[1] }).click();
    await expect.poll(() => w.calls.find((c) => c.name === "ndf_auth_logins.create")?.item).toMatchObject({ machine_id: MACHINE, kind: "claude", name: NAME });
    const login = githubLogin({ kind: "claude", name: NAME, user_code: null, public_key: `B${"A".repeat(86)}` });
    w.replies["ndf_auths.get"] = auths({ statuses, logins: [login] });
    await expect(setup.locator('[data-part="ndf-auth-login"][data-state="waiting"]')).toBeVisible({ timeout: 10_000 });
    await check("login");
    w.replies["ndf_auths.get"] = auths({ statuses: [...statuses, ready("claude", NAME)], logins: [{ ...login, state: "succeeded", url: null, public_key: null }] });
    await expect(setup.locator('[data-part="auth-add-result"]')).toBeVisible({ timeout: 10_000 });
    await check("finished");
  });
}

// Claude アカウントの表（#1319）。行の高さを、見出しの行の高さを 1 行ぶんとして比べる
const accountTable = (page: Page) => page.locator('main [data-part="ndf-auth-accounts"]');
const heightOf = async (locator: Locator) => (await locator.boundingBox())!.height;

test("Claude アカウントは 1 件が表の 1 行に出て、3 件で表全体が見出しと 3 行の 4 行ぶんに収まる。列の名前は読み上げで分かる（#1319）", async ({ page }, testInfo) => {
  // 欄の狭い幅（スマートフォン・タブレット）の表は mobile-layout.spec.ts で見る
  test.skip(page.viewportSize()!.width < 1024, "PC の幅だけで見る");
  await openNdfAuths(page);
  const table = accountTable(page);
  const lines = table.locator("tr.nd-account-line");
  await expect(lines).toHaveCount(3);
  // 1 行ぶん: 行の高さが、押せるボタンの 1 段ぶん（44 px）と行の上下の余白を超えない
  const line = Math.max(await heightOf(table.locator("thead tr")), 44 + 2 * 8);
  for (const row of await lines.all()) expect(await heightOf(row)).toBeLessThanOrEqual(line);
  expect(await heightOf(table)).toBeLessThanOrEqual(4 * line);
  // 誤りの無いアカウントには、行の下の理由を出さない
  await expect(table.locator('[data-part="ndf-auth-account-error"]')).toHaveCount(0);
  expect(await fits(page)).toBe(true);

  // 見出しは列の名前で、どの見出しにも scope がある。行の見出しはアカウントの名前
  await expect(table.getByRole("columnheader")).toHaveText(["名前", "メール", "状態", "5 時間", "7 日", "固定", "操作"]);
  await expect(table.locator("thead th:not([scope='col'])")).toHaveCount(0);
  await expect(table.getByRole("rowheader")).toHaveText([/^g1/, /^g2/, /^key/]);
  await expect(table.getByRole("cell", { name: "ops@example.com" }).first()).toHaveAttribute("title", "Acme");
  // 読んだ時刻は表の上に 1 つだけ
  await expect(page.locator('main [data-part="ndf-auth-fetched-at"]')).toHaveCount(1);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const { violations } = await new AxeBuilder({ page }).include('main [data-part="ndf-auth-claude"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => v.id), colorScheme).toEqual([]);
  }
  await page.screenshot({ path: testInfo.outputPath("ndf-auth-accounts.png"), fullPage: true });
});

test("アカウントの行の「⋯」も、会話の見出しの「⋯」と同じ部品で同じ形に並び、削除は区切りの下に出る（#1496）", async ({ page }, testInfo) => {
  test.skip(page.viewportSize()!.width < 1024, "狭い欄では「⋯」を出さず、名前を押して開く所に操作を出す");
  await openNdfAuths(page);
  const row = accountTable(page).locator('[data-part="ndf-auth-account"][data-name="g1"]');
  const opener = row.getByRole("button", { name: "g1 の操作" });
  await opener.click();
  const panel = row.locator(".nd-menu-panel");
  const groups = panel.locator(".nd-menu-group");
  await expect(groups).toHaveText(["ログインし直す", "削除"]);
  expect(await menuOutside(panel)).toEqual([]);
  await expect(groups.last()).toHaveCSS("border-top-width", "1px");
  const shape = await menuShape(panel);
  expect([shape.heights, shape.icons, shape.names, shape.fonts].map((kinds) => kinds.length)).toEqual([1, 1, 1, 1]);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    // 色の出典: ui/tokens.json と ui/tokens.dark.json の color.danger.ink
    await expect(groups.last().getByRole("button")).toHaveCSS("color", colorScheme === "light" ? "rgb(180, 35, 24)" : "rgb(255, 155, 148)");
    const { violations } = await new AxeBuilder({ page }).include('main [data-part="ndf-auth-claude"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => v.id), colorScheme).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`account-menu-${colorScheme}.png`) });
  }
  expect(await smallTargets(page)).toEqual([]);
  expect(await fits(page)).toBe(true);
  await page.keyboard.press("ArrowDown");
  await expect(panel.getByRole("button", { name: "ログインし直す" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

test("使用率を読めなかった Claude アカウントだけ、その行の下に理由が 1 行出る（#1319）", async ({ page }, testInfo) => {
  await openNdfAuths(page, claudeAccounts("timeout"));
  const table = accountTable(page);
  const errors = table.locator('[data-part="ndf-auth-account-error"]');
  await expect(errors).toHaveCount(1);
  await expect(errors).toHaveText("読めなかった理由: timeout");
  // 理由は g2 の行のすぐ下で、1 行に収まる
  await expect(table.locator('[data-part="ndf-auth-account"][data-name="g2"] [data-part="ndf-auth-account-error"]')).toHaveCount(1);
  expect(await textLines(errors.locator("td"))).toBe(1);
  expect(await fits(page)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("ndf-auth-accounts-error.png"), fullPage: true });
});

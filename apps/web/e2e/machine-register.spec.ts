import { expect, type Page, test } from "@playwright/test";
import { snapshotCount } from "./support/device-db.ts";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { goOffline, signIn, signInSaved, stubNetwork } from "./support/network.ts";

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
const auths = (over: Record<string, unknown> = {}) => ({ ok: true, item: { machine_id: MACHINE, statuses: [], reported_at: null, running_sessions: 0, logins: [], ...over } });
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

  // コマンドを打ちに離れて、戻ったときに読み直された。待つ画面から続き、登録は作り直さない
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

  // 次の NDF の認証は、設定の同じ項目を開く
  await screen(page).getByRole("link", { name: "次へ: NDF の認証を設定" }).click();
  await expect(page).toHaveURL(new RegExp(`/me/machines\\?machine=${MACHINE}&item=auth$`));
  await expect(page.locator('main [data-part="ndf-auths"]')).toBeVisible();
});

test("NDF の認証の途中で読み直しても、同じログインのコードから続き、設定済みになる", async ({ page }) => {
  const w = world();
  w.replies["ndf_auth_logins.create"] = { ok: true, item: { login_id: LOGIN, state: "requested" } };
  await serveLocal(page, w);
  await signIn(page, `/me/machines?machine=${MACHINE}&item=auth`);
  const github = page.locator('main [data-part="ndf-auth-github"]');
  const start = github.getByRole("button", { name: "設定", exact: true });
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

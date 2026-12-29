import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { menuOutside, menuShape, smallTargets } from "./support/measure.ts";
import { openNdfAuths } from "./support/mobile-screens.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// NDF の認証（R19 の項目と R14 の続けて許可）の配置。行の位置・表の高さ・メニューの形・ボタンの行の数。
// 登録と認証の進みは、単体テストの test/me-machines.test.tsx・test/auth-setup.test.tsx・test/machines-app.test.tsx が見る。値はどれも作り物

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const LOGIN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e801";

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
    "ndf_auths.get": auths(),
  };
  return w;
}

const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

// 行の要素の左端の x 座標。行どうしで比べる
const lefts = async (rows: Locator, part: string): Promise<number[]> => {
  const xs: number[] = [];
  for (const row of await rows.all()) xs.push(Math.round((await row.locator(part).first().boundingBox())!.x));
  return xs;
};

test("NDF の認証は、どの行も左端・状態のラベル・操作のボタンの位置がそろい、途中の表示はその行の下に出る（#712）", async ({ page }) => {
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
  // 「Claude アカウントを追加」は 1 行で、広い幅では名前の列の左端に、スマートフォンの幅では行の左端（状態のラベルの左端）にそろう（#926）
  const adding = panel.locator('[data-part="ndf-auth-add"]').getByRole("button", { name: "Claude アカウントを追加", exact: true });
  for (const [width, part] of [[360, ".nd-badge"], [1280, ".nd-auth-name"]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(async () => Math.round((await adding.boundingBox())!.x) - (await lefts(rows, part))[0]!, `${width}`).toBe(0);
    expect(await textLines(adding), `${width}`).toBe(1);
    expect(await fits(page), `${width}`).toBe(true);
  }

  // ダークモードでも同じ位置で、文字と背景の対比に当たりが無い
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await aligned("dark");
  const { violations } = await new AxeBuilder({ page }).include('main [data-part="ndf-auths"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => v.id)).toEqual([]);
  await page.emulateMedia({ colorScheme: "light" });

  w.replies["ndf_auths.get"] = auths({ statuses, logins: [githubLogin({}), githubLogin({ login_id: LOGIN.replace(/1$/, "2"), kind: "claude", name: "third", state: "requested", url: null, user_code: null, created_at: new Date().toISOString() })] });
  await page.reload();
  // 設定の途中: GitHub の行の下にコードと許可の画面を開くボタンが、third の行の下に今の段階が出る
  const github = panel.locator('[data-part="ndf-auth-github"]');
  await expect(github.locator('[data-part="ndf-auth-login"] [data-part="ndf-auth-user-code"]')).toHaveText("ABCD-1234");
  await expect(github.locator(".nd-badge")).toHaveText(["▶準備中"]);
  await expect(github.getByRole("button", { name: "コードをコピーして許可の画面を開く" })).toBeVisible();
  await expect(panel.locator('[data-name="third"] [data-part="working"]')).toContainText("PC に接続しています");
  await expect(rows).toHaveCount(3);
  await expect(panel.locator('[data-part="ndf-auth-account"]')).toHaveCount(3);
  for (const part of [".nd-auth-line", ".nd-badge", ".nd-auth-name"]) expect(new Set(await lefts(rows, part)).size, part).toBe(1);
  expect(await fits(page)).toBe(true);
});

// 要素の文字が並ぶ行の数
const textLines = (locator: Locator) =>
  locator.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  });

// Claude アカウントをまとめて追加するページ（#927）。文の長い英語で見る
test("アカウントの「NDF の認証」で Claude アカウントを追加する間、ボタンは 1 行で横にはみ出さない（#927）", async ({ page }) => {
  const w = world();
  w.replies["users.get"] = { ok: true, item: { ...SELF, locale: "en" } };
  w.machine = { ...w.machine, name: "acme-very-long-machine-name-for-the-office-laptop" };
  const NAME = "account-with-a-very-long-name-01";
  const statuses = [["github", null], ["claude", "main"]].map(([kind, name]) => ({ kind, name, state: "ready", usage_percent: null, resets_at: null }));
  w.replies["ndf_auths.get"] = auths({ statuses });
  w.replies["ndf_auth_logins.create"] = () => {
    w.replies["ndf_auths.get"] = auths({ statuses, logins: [githubLogin({ kind: "claude", name: NAME, user_code: null, public_key: `B${"A".repeat(86)}` })] });
    return { ok: true, item: { login_id: LOGIN, state: "requested" } };
  };
  await serveLocal(page, w);
  await signIn(page, "/me?item=auth");
  const setup = page.locator('main [data-part="auth-setup"]');
  const check = async (name: string) => {
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await fits(page), `${name} ${width}`).toBe(true);
      expect(await smallTargets(page), `${name} ${width}`).toEqual([]);
      for (const button of await setup.locator("button, a.nd-button").all()) expect(await textLines(button), `${name} ${width} ${await button.textContent()}`).toBe(1);
    }
  };
  await setup.getByRole("button", { name: "Add Claude account", exact: true }).click();
  await setup.getByRole("textbox").fill(NAME);
  await check("form");
  await setup.getByRole("button", { name: "Start adding" }).click();
  await expect(setup.locator('[data-part="ndf-auth-login"][data-state="waiting"]')).toBeVisible({ timeout: 10_000 });
  await check("login");
});

// Claude アカウントの表（#1319）。行の高さを、見出しの行の高さを 1 行ぶんとして比べる
const accountTable = (page: Page) => page.locator('main [data-part="ndf-auth-accounts"]');
const heightOf = async (locator: Locator) => (await locator.boundingBox())!.height;

test("Claude アカウントは 1 件が表の 1 行に収まり、「⋯」は会話の見出しと同じ形で、窓に収まる（#1319・#1496）", async ({ page }) => {
  // 欄の狭い幅（スマートフォン・タブレット）の表は mobile-layout.spec.ts で見る
  await openNdfAuths(page);
  const table = accountTable(page);
  const lines = table.locator("tr.nd-account-line");
  await expect(lines).toHaveCount(3);
  // 1 行ぶん: 行の高さが、押せるボタンの 1 段ぶん（44 px）と行の上下の余白を超えない
  const line = Math.max(await heightOf(table.locator("thead tr")), 44 + 2 * 8);
  for (const row of await lines.all()) expect(await heightOf(row)).toBeLessThanOrEqual(line);
  expect(await heightOf(table)).toBeLessThanOrEqual(4 * line);

  const row = table.locator('[data-part="ndf-auth-account"][data-name="g1"]');
  await row.getByRole("button", { name: "g1 の操作" }).click();
  const panel = row.locator(".nd-menu-panel");
  const groups = panel.locator(".nd-menu-group");
  await expect(groups).toHaveText(["ログインし直す", "削除"]);
  expect(await menuOutside(panel)).toEqual([]);
  await expect(groups.last()).toHaveCSS("border-top-width", "1px");
  const shape = await menuShape(panel);
  expect([shape.heights, shape.icons, shape.names, shape.fonts].map((kinds) => kinds.length)).toEqual([1, 1, 1, 1]);
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  // 色の出典: ui/tokens.dark.json の color.danger.ink
  await expect(groups.last().getByRole("button")).toHaveCSS("color", "rgb(255, 155, 148)");
  const { violations } = await new AxeBuilder({ page }).include('main [data-part="ndf-auth-claude"]').withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(violations.map((v) => v.id)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
  expect(await fits(page)).toBe(true);
});

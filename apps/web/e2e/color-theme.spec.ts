import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type Request, test } from "@playwright/test";
import { resetDevice, settled } from "./support/combos.ts";
import { listOf, newWorld, serveLocal } from "./support/local-server.ts";
import { SELF, signIn, stubNetwork } from "./support/network.ts";

// 配色テーマ（#1586、docs/nd-factory/detail/web-ui.md の「配色テーマ」）。設定の「アカウント」の「一般」とアカウントのメニューから選び、
// アカウントの設定（users.update の color_theme）へ保存する。サーバーの値は、この試験の中の作り物のアカウントが持つ

// 地の色（tokens.json・tokens.dark.json・themes/*.json の color.ground）
const GROUND = {
  light: "rgb(250, 249, 245)",
  dark: "rgb(38, 38, 36)",
  "light-modern": "rgb(255, 255, 255)",
  "quiet-light": "rgb(245, 245, 245)",
  "solarized-light": "rgb(253, 246, 227)",
  "dark-modern": "rgb(31, 31, 31)",
  monokai: "rgb(39, 40, 34)",
  "solarized-dark": "rgb(0, 43, 54)",
} as const;
type Theme = Exclude<keyof typeof GROUND, "light" | "dark"> | "standard";
const THEMES = ["standard", "light-modern", "quiet-light", "solarized-light", "dark-modern", "monokai", "solarized-dark"] as const satisfies readonly Theme[];
const NAMES: Record<Theme, string> = {
  standard: "標準（OS の明暗に合わせる）",
  "light-modern": "Light Modern（ライト）",
  "quiet-light": "Quiet Light（ライト）",
  "solarized-light": "Solarized Light（ライト）",
  "dark-modern": "Dark Modern（ダーク）",
  monokai: "Monokai（ダーク）",
  "solarized-dark": "Solarized Dark（ダーク）",
};

type Account = { theme: Theme; version: number; updates: Record<string, unknown>[]; refuse: boolean };

// アカウントの設定を持つ作り物のサーバー。users.get は今の値を返し、users.update は版を照らして書く
async function serveAccount(page: Page, account: Account): Promise<void> {
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op: string, request: Request) => {
      if (op === "users.get") return { status: 200, json: [{ ok: true, item: { ...SELF, color_theme: account.theme, version: account.version } }] };
      if (op !== "users.update") return undefined;
      const item = (request.postDataJSON() as Record<string, unknown>[])[0]!;
      account.updates.push(item);
      if (account.refuse || item["version"] !== account.version) return { status: 200, json: [{ ok: false, status: 409, reason: "version_mismatch" }] };
      if (item["color_theme"] !== undefined) account.theme = item["color_theme"] as Theme;
      account.version += 1;
      return { status: 200, json: [{ ok: true, item: { version: account.version } }] };
    },
  });
}

const newAccount = (theme: Theme = "standard"): Account => ({ theme, version: 1, updates: [], refuse: false });

const ground = (page: Page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const settingsField = (page: Page) => page.locator('main [data-part="profile"]').getByRole("combobox", { name: "配色テーマ", exact: true });

async function openSettings(page: Page, account: Account): Promise<void> {
  await serveAccount(page, account);
  await signIn(page, "/me?item=profile");
  await expect(settingsField(page)).toBeVisible();
}

// アカウントのメニューを開く。横に並べる幅ではアクティビティバーに、スマートフォンの幅ではヘッダーにある
async function openAccountMenu(page: Page) {
  await page.locator(".nd-account > .nd-menu-button").filter({ visible: true }).click();
  return page.locator('.nd-account [data-account="theme"]').filter({ visible: true }).getByRole("combobox", { name: "配色テーマ", exact: true });
}

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("設定から標準と 6 つのテーマを選べ、選んだらすぐ変わり、保存のボタンも確認も出さずにアカウントの設定へ保存する", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const account = newAccount();
  await openSettings(page, account);
  await expect(settingsField(page).locator("option")).toHaveText(THEMES.map((theme) => NAMES[theme]));
  for (const theme of [...THEMES.slice(1), "standard"] as const) {
    await settingsField(page).selectOption(theme);
    await expect.poll(() => ground(page)).toBe(GROUND[theme === "standard" ? "light" : theme]);
    await expect.poll(() => account.theme).toBe(theme);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  }
  // ほかの欄は読んだ値のまま送る
  expect(account.updates.at(-1)).toMatchObject({ display_name: SELF.display_name, locale: SELF.locale, time_zone: SELF.time_zone, color_theme: "standard" });
});

test("選んだテーマは読み直しても残り、別の端末でサインインしてもアカウントの設定のテーマで出る", async ({ page, browser }) => {
  const account = newAccount();
  await openSettings(page, account);
  await settingsField(page).selectOption("solarized-dark");
  await expect.poll(() => account.theme).toBe("solarized-dark");
  await page.reload();
  await expect(settingsField(page)).toHaveValue("solarized-dark");
  expect(await ground(page)).toBe(GROUND["solarized-dark"]);

  // 端末の控えの無い別の端末
  const other = await browser.newPage();
  await serveAccount(other, account);
  await signIn(other, "/me?item=profile");
  await expect(settingsField(other)).toHaveValue("solarized-dark");
  await expect.poll(() => ground(other)).toBe(GROUND["solarized-dark"]);
  await other.close();
});

test("アカウントのメニューからも（スマートフォンの幅ではヘッダーから）選べ、設定と同じ値が変わる", async ({ page }) => {
  const account = newAccount();
  await openSettings(page, account);
  const field = await openAccountMenu(page);
  await expect(field).toHaveValue("standard");
  await field.selectOption("monokai");
  await expect.poll(() => ground(page)).toBe(GROUND.monokai);
  await expect.poll(() => account.theme).toBe("monokai");
  await expect(settingsField(page)).toHaveValue("monokai");
  // 設定で選び直すと、アカウントのメニューも同じ値になる
  await page.keyboard.press("Escape");
  await settingsField(page).selectOption("quiet-light");
  await expect.poll(() => account.theme).toBe("quiet-light");
  await expect(await openAccountMenu(page)).toHaveValue("quiet-light");
});

test("選んでいなければ OS の明暗に合わせて変わり、ダークのテーマは OS がライトでもダーク、ライトのテーマは OS がダークでもライトで出る", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  const account = newAccount();
  await openSettings(page, account);
  expect(await page.evaluate(() => document.documentElement.hasAttribute("data-theme"))).toBe(false);
  expect(await ground(page)).toBe(GROUND.dark);
  await page.emulateMedia({ colorScheme: "light" });
  await expect.poll(() => ground(page)).toBe(GROUND.light);

  await settingsField(page).selectOption("dark-modern");
  await expect.poll(() => ground(page)).toBe(GROUND["dark-modern"]);
  await page.emulateMedia({ colorScheme: "dark" });
  await settingsField(page).selectOption("light-modern");
  await expect.poll(() => ground(page)).toBe(GROUND["light-modern"]);
  // 書式の部品も、テーマの明暗に合わせる
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe("light");
});

test("開いた直後の最初の描画から、選んだテーマの色で出る（別のテーマの色が一瞬も出ない）", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const account = newAccount();
  await openSettings(page, account);
  await settingsField(page).selectOption("monokai");
  await expect.poll(() => account.theme).toBe("monokai");
  // フロントの束ねを読む前（最初の描画のフレーム）の地の色を控える
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __grounds: string[] }).__grounds = seen;
    const record = () => {
      if (document.body !== null) seen.push(getComputedStyle(document.body).backgroundColor);
    };
    new MutationObserver(record).observe(document, { childList: true, subtree: true });
    requestAnimationFrame(record);
  });
  await page.reload();
  await expect(settingsField(page)).toHaveValue("monokai");
  const grounds = await page.evaluate(() => (window as unknown as { __grounds: string[] }).__grounds);
  expect(grounds.length).toBeGreaterThan(0);
  expect(new Set(grounds)).toEqual(new Set([GROUND.monokai]));
});

test("サインインの前も、端末に控えたテーマで出る", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await stubNetwork(page, { loginReady: true, finishLogin: false });
  await page.addInitScript(() => localStorage.setItem("nd-theme", "solarized-dark"));
  await page.goto("/");
  await expect(page.locator('[data-state="signin"]')).toBeVisible();
  expect(await ground(page)).toBe(GROUND["solarized-dark"]);
});

test("保存できなかったときは前のテーマへ戻り、理由を出す", async ({ page }) => {
  const account = newAccount("quiet-light");
  await openSettings(page, account);
  await expect.poll(() => ground(page)).toBe(GROUND["quiet-light"]);
  account.refuse = true;
  await settingsField(page).selectOption("monokai");
  const alert = page.locator('main [data-part="color-theme"] [role="alert"]');
  await expect(alert).toContainText("配色テーマを保存できなかったので、前の配色テーマに戻しました。");
  await expect(settingsField(page)).toHaveValue("quiet-light");
  await expect.poll(() => ground(page)).toBe(GROUND["quiet-light"]);
  expect(account.theme).toBe("quiet-light");
});

test("キーボードだけで選べ、読み上げで欄の名前と今のテーマが分かる", async ({ page }) => {
  const account = newAccount("dark-modern");
  await openSettings(page, account);
  const field = settingsField(page);
  // 読み上げの名前は「配色テーマ」、選んだ値は今のテーマの名前
  await expect(field).toHaveAccessibleName("配色テーマ");
  await expect(field.locator("option:checked")).toHaveText(NAMES["dark-modern"]);
  await field.focus();
  await page.keyboard.press("ArrowDown");
  await expect(field).toHaveValue("monokai");
  await expect(field.locator("option:checked")).toHaveText(NAMES.monokai);
  await expect.poll(() => account.theme).toBe("monokai");
  await expect.poll(() => ground(page)).toBe(GROUND.monokai);
});

test("ダークのテーマでは、OS がライトでも mermaid の図をダークで描き、コードの色分けをテーマの色で出す", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  const PATH = "docs/design.md";
  const MARKDOWN = ["# 設計", "```mermaid\nflowchart LR\n  A[フロント] --> B[API]\n```", "```ts\nconst name = 1;\n```"].join("\n\n");
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(
    page,
    newWorld({
      replies: {
        "users.get": { ok: true, item: { ...SELF, color_theme: "monokai" } },
        "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]),
        "documents.list": listOf([
          {
            project_id: PROJECT,
            repository: "acme/web",
            branch: "main",
            commit: COMMIT,
            committed_at: "2026-01-02T03:04:05.000Z",
            pull_request: null,
            documents: [{ kind: "document", depth: 0, title: "設計", path: PATH, format: "markdown", size: 100, listed: true, changed: false }],
            outline_errors: [],
            truncated: false,
            untitled: 0,
          },
        ]),
        "documents.get": { ok: true, item: { project_id: PROJECT, repository: "acme/web", commit: COMMIT, path: PATH, format: "markdown", text: MARKDOWN } },
      },
    }),
  );
  await signIn(page, `/p/${PROJECT}/docs?repo=acme/web&path=${PATH}`);
  const body = page.locator(".nd-docs-body");
  await expect(body).toContainText("設計");
  await expect.poll(() => ground(page)).toBe(GROUND.monokai);
  // mermaid のダークの配色（theme: dark の主の色 #1f2020）で描き、ライトの配色（#ECECFF）を使わない
  const svg = decodeURIComponent((await body.locator('[data-diagram="drawn"] img').getAttribute("src", { timeout: 30_000 })) ?? "");
  expect(svg).toMatch(/#1f2020/i);
  expect(svg).not.toMatch(/#ececff/i);
  // 色分けの色は、テーマの code.keyword（Monokai の #ff5c8d）
  await expect(body.locator(".hljs-keyword").first()).toHaveCSS("color", "rgb(255, 92, 141)");
});

test("どのテーマでも、設定と最初のページに WCAG 2.2 AA の当たり（文字と地の対比を含む）が無い", async ({ page }) => {
  test.setTimeout(120_000);
  // 見本（ダミー）は、アカウントの設定を読まずに端末の控えのテーマで出す
  for (const theme of THEMES.slice(1)) {
    for (const url of ["http://localhost:4174/", "http://localhost:4174/me?item=profile"]) {
      await test.step(`${theme} ${url}`, async () => {
        await page.addInitScript((chosen) => localStorage.setItem("nd-theme", chosen), theme);
        await page.goto(url);
        await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
        await settled(page, url);
        await page.emulateMedia({ reducedMotion: "reduce" });
        expect(await page.evaluate(() => document.documentElement.getAttribute("data-theme"))).toBe(theme);
        const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
        expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), `${theme} ${url}`).toEqual([]);
      });
    }
  }
});

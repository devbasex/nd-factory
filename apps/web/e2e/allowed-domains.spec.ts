import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, pushLines, serveLocal, urlOf } from "./support/local-server.ts";
import { oddChoices, smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 許可されたドメイン（#770）。会話・文書・NDF の認証の 3 か所のリンクと、設定の「アカウント」の一覧。
// ポップアップの止めと、開いたタブの opener・Referer は、本物のブラウザーでだけ確かめられる

// Playwright は既定でポップアップの止めを切り、既定の headless shell は止めを持たない。普通の Chromium の headless で、止めを効かせて確かめる
test.use({ channel: "chromium", launchOptions: { ignoreDefaultArgs: ["--disable-popup-blocking"] } });

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const MACHINE = String(machineRow()["machine_id"]);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const PATH = "docs/design.md";
const DOMAIN = "docs.example.com";
const SETTINGS = "/me?item=domains";

type Place = { name: string; url: string; link: string };
const PLACES: readonly Place[] = [
  { name: "会話", url: urlOf(), link: "外のサイト" },
  { name: "文書", url: `/p/${PROJECT}/docs?repo=acme/web&path=${PATH}`, link: "外のサイト" },
  // 行き先が NDF の認証の決まったホストでないので、外のリンクの確認を省かない（#1543）
  { name: "NDF の認証", url: `/me/machines?machine=${MACHINE}&item=auth`, link: "コードをコピーして許可の画面を開く" },
];

// 一覧は、呼ばれた追加と削除の記録から作る（ページを開き直しても、サーバーに残っている）
function serverDomains(world: LocalWorld): string[] {
  const domains = new Set<string>();
  for (const { name, item } of world.calls) {
    if (name === "allowed_domains.create") domains.add(String(item["domain"]));
    if (name === "allowed_domains.delete") domains.delete(String(item["domain"]));
  }
  return [...domains];
}

async function serve(page: Page): Promise<LocalWorld> {
  const href = `https://${DOMAIN}/outer`;
  const world = newWorld();
  pushLines(world, [
    JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: `[外のサイト](${href}) と [紛らわしい](https://${DOMAIN}@evil.example.net/)` }] } }),
  ]);
  const row = (domain: unknown) => ({ domain, created_at: CREATED_AT });
  world.replies = {
    "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" }]),
    "users.get": {
      ok: true,
      item: {
        user_id: USER_ID,
        display_name: "acme",
        locale: "ja",
        conversation_language: "ja",
        color_theme: "standard",
        time_zone: "Asia/Tokyo",
        created_at: CREATED_AT,
        logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false }],
        version: 1,
      },
    },
    "notification_targets.list": listOf([]),
    "machine_downloads.list": listOf([]),
    "repositories.list": listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: "acme/web", primary: true, added_at: CREATED_AT, doc_branch: null, doc_paths: ["docs"] }]),
    "documents.list": listOf([
      {
        project_id: PROJECT,
        repository: "acme/web",
        branch: "main",
        commit: COMMIT,
        committed_at: CREATED_AT,
        pull_request: null,
        documents: [{ kind: "document", depth: 0, title: "設計", path: PATH, format: "markdown", size: 100, listed: true, changed: false }],
        outline_errors: [],
        truncated: false,
        untitled: 0,
      },
    ]),
    "documents.get": { ok: true, item: { project_id: PROJECT, repository: "acme/web", commit: COMMIT, path: PATH, format: "markdown", text: `# 設計\n\n[外のサイト](${href})` } },
    "ndf_auths.get": {
      ok: true,
      item: {
        machine_id: MACHINE,
        statuses: [],
        reported_at: null,
        running_sessions: 0,
        unused: [],
        logins: [{ login_id: "aul_01935b4e-7c2a-7d10-8f3e-00000000e801", kind: "github", name: null, removal: false, state: "waiting", url: href, user_code: "ABCD-1234", public_key: null, problem: null, phase: null, build_steps: null, image_started_at: null, phase_reported_at: null, created_at: "2026-01-03T00:00:00.000Z", expires_at: "2026-01-03T00:10:00.000Z" }],
      },
    },
    // 呼ばれたときの記録から答える
    get "allowed_domains.list"() {
      return listOf(serverDomains(world).sort().map(row));
    },
    get "allowed_domains.create"() {
      return { ok: true, item: row(world.calls.at(-1)?.item["domain"]) };
    },
    get "allowed_domains.delete"() {
      return { ok: true, item: { domain: world.calls.at(-1)?.item["domain"] } };
    },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await page.context().route("https://*.example.com/outer", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: "<p>外</p>" }));
  return world;
}

const link = (page: Page, name: string) => page.locator("main").getByRole("button", { name, exact: true });
const dialog = (page: Page) => page.getByRole("dialog");
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

// 押して開いた新しいタブが、開いた側を触れず、行き先に開いた側の URL を渡していないこと
async function opensTab(page: Page, press: () => Promise<void>) {
  const opened = page.context().waitForEvent("page");
  const requested = page.context().waitForEvent("request", (request) => request.url() === `https://${DOMAIN}/outer`);
  await press();
  const tab = await opened;
  await tab.waitForLoadState();
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  expect((await requested).headers()["referer"]).toBeUndefined();
  await tab.close();
}

// チェックを付けて開く。アプリは登録の結果を待たずにタブを開くので、登録を確かめる前に応答を待つ
async function opensTabAndAllows(page: Page, press: () => Promise<void>) {
  const created = page.waitForResponse((response) => response.url().endsWith("/v1/allowed_domains/create"));
  await opensTab(page, press);
  await (await created).finished();
}

for (const place of PLACES) {
  test(`${place.name}のリンクは、チェックを付けて開くと、次から確認を出さずに別タブで開く`, async ({ page }) => {
    const world = await serve(page);
    await signIn(page, place.url);

    // チェックを付けずに開くと、次も確かめる
    await link(page, place.link).click();
    await expect(dialog(page).getByRole("checkbox")).not.toBeChecked();
    await opensTab(page, () => dialog(page).getByRole("button", { name: "開く" }).click());
    await link(page, place.link).click();
    expect(serverDomains(world)).toEqual([]);

    await dialog(page).getByLabel(`今後、${DOMAIN} は確認せずに開く`).check();
    await opensTabAndAllows(page, () => dialog(page).getByRole("button", { name: "開く" }).click());
    expect(serverDomains(world)).toEqual([DOMAIN]);
    await opensTab(page, () => link(page, place.link).click());
    await expect(dialog(page)).toHaveCount(0);

    // 開き直しても、サーバーの一覧で同じに開く
    const read = page.waitForResponse((response) => response.url().endsWith("/v1/allowed_domains/list"));
    await page.reload();
    await read;
    await expect(link(page, place.link)).toBeVisible();
    await opensTab(page, () => link(page, place.link).click());
    await expect(dialog(page)).toHaveCount(0);
  });
}

test("この試験のブラウザーは、押した操作の外で開くタブを止める（上の試験が、止めの効いた所で通っている）", async ({ page }) => {
  await page.route("https://popup.example.com/", (route) => route.fulfill({ contentType: "text/html; charset=utf-8", body: '<script>document.title = window.open("about:blank") === null ? "止めた" : "開いた"</script>' }));
  await page.goto("https://popup.example.com/");
  await expect(page).toHaveTitle("止めた");
});

test("登録したドメインに見せかけたリンクは、確かめる", async ({ page }) => {
  const world = await serve(page);
  world.calls.push({ name: "allowed_domains.create", item: { domain: DOMAIN } });
  await signIn(page, urlOf());
  await link(page, "紛らわしい").click();
  await expect(dialog(page)).toContainText("evil.example.net");
  // ユーザー名つきの URL は登録できない
  await expect(dialog(page).getByRole("checkbox")).toHaveCount(0);
});

test("設定で一覧を見て、追加と削除ができ、削除するとまた確かめる", async ({ page }) => {
  const world = await serve(page);
  await signIn(page, SETTINGS);
  const section = page.locator('main [data-part="allowed-domains"]');
  await expect(section).toContainText("許可されたドメインはまだありません");

  const field = section.getByLabel("追加するドメイン");
  await field.fill("https://docs.example.com/a");
  await section.getByRole("button", { name: "追加" }).click();
  await expect(section).toContainText("ドメインだけを入力してください");
  expect(serverDomains(world)).toEqual([]);

  // キーボードだけで追加する
  await field.fill("*.Example.com");
  await field.press("Tab");
  await page.keyboard.press("Enter");
  const row = section.locator('[data-domain="*.example.com"]');
  await expect(row).toBeVisible();

  // ページを読み込み直さずに会話へ移っても、追加と削除が効く
  const go = (url: string) => page.evaluate((to) => { history.pushState(null, "", to); dispatchEvent(new PopStateEvent("popstate")); }, url);
  await go(urlOf());
  await opensTab(page, () => link(page, "外のサイト").click());
  await go(SETTINGS);
  await row.getByRole("button", { name: "*.example.com を削除" }).click();
  await expect(row).toHaveCount(0);
  await go(urlOf());
  await link(page, "外のサイト").click();
  await expect(dialog(page)).toContainText(`https://${DOMAIN}/outer`);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`確認のダイアログと設定の一覧は、長いドメインでも崩れず、文字の対比とキーボードの操作を満たす（${colorScheme}）`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    const world = await serve(page);
    world.calls.push({ name: "allowed_domains.create", item: { domain: `*.${`${"long-name".repeat(6)}.`.repeat(3)}example.com` } });
    const sound = async (selector: string) => {
      expect(await fits(page)).toBe(true);
      expect(await smallTargets(page)).toEqual([]);
      expect((await new AxeBuilder({ page }).include(selector).analyze()).violations).toEqual([]);
    };
    await signIn(page, SETTINGS);
    await expect(page.locator("main [data-domain]")).toBeVisible();
    await sound('[data-part="allowed-domains"]');

    await page.goto(urlOf());
    await link(page, "外のサイト").focus();
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toBeVisible();
    await sound("dialog");
    expect(await oddChoices(page)).toEqual([]);
    // 初めのフォーカスは「キャンセル」。Tab を回すとチェックに届き、Space で付けて、「開く」を押せる
    await expect(dialog(page).getByRole("button", { name: "キャンセル" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog(page).getByRole("checkbox")).toBeFocused();
    await page.keyboard.press("Space");
    await expect(dialog(page).getByRole("checkbox")).toBeChecked();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await opensTabAndAllows(page, () => page.keyboard.press("Enter"));
    expect(serverDomains(world)).toContain(DOMAIN);
  });
}

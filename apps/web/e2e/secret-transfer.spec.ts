import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, newWorld, serveLocal } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 設定の「アカウント」の「シークレット」の「PC から転送」（docs/nd-factory/secret-transfer.md の「フロント」の 1・2）。PC に探すよう頼み、
// 返った候補の名前・種類・場所・推す扱いが出て、値の欄がどこにも無いことを確かめる。候補は作り物だけを使う

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SCAN = "scn_01935b4e-7c2a-7d10-8f3e-00000000e901";

type Row = Record<string, unknown>;

const candidate = (over: Row): Row => ({ name: null, kind: "env", location: "~/.zshrc", bytes: null, advice: "copy", reason: "secret_suffix", tool: null, delivery: "ask", selected: true, ...over });
const CANDIDATES = [
  candidate({ name: "ACME_API_TOKEN" }),
  candidate({ name: "SSH_PRIVATE_KEY_FILE", kind: "file", location: "~/.ssh/id_ed25519", bytes: 411, reason: "ssh_key", tool: "ssh", selected: false }),
  candidate({ name: null, kind: "file", location: "~/.aws/sso/cache", advice: "login", reason: "session_login", tool: "aws_sso", selected: false }),
  candidate({ name: "GH_TOKEN", advice: "refused", reason: "name_not_allowed", selected: false }),
  candidate({ name: "EDITOR", advice: "unneeded", reason: "local_setting", selected: false }),
];

// 探した結果。scanned が偽なら、まだ PC が返していない
const scan = (scanned: boolean): Row => ({
  scan_id: SCAN,
  machine_id: MACHINE,
  state: scanned ? "scanned" : "requested",
  candidates: scanned ? CANDIDATES : [],
  scanned_at: scanned ? CREATED_AT : null,
  created_at: CREATED_AT,
  expires_at: "2099-01-01T00:00:00.000Z",
});

async function serve(page: Page, state: { scanned: boolean }): Promise<LocalWorld> {
  const world = newWorld();
  const requested = () => world.calls.some((call) => call.name === "secret_scans.create");
  world.replies = {
    "teams.list": listOf([]),
    "projects.list": listOf([]),
    "users.get": {
      ok: true,
      item: {
        user_id: USER_ID,
        display_name: "acme",
        locale: "ja",
        conversation_language: "ja",
        time_zone: "Asia/Tokyo",
        created_at: CREATED_AT,
        logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false }],
        version: 1,
      },
    },
    "notification_targets.list": listOf([]),
    "allowed_domains.list": listOf([]),
    "secrets.list": listOf([]),
    get "secret_scans.list"() {
      return listOf(requested() ? [scan(state.scanned)] : []);
    },
    get "secret_scans.create"() {
      return { ok: true, item: scan(false) };
    },
  };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  return world;
}

const part = (page: Page) => page.locator('main [data-item="secrets"] [data-part="secret-transfer"]');

test("PC に探すよう頼むと、PC が返した候補の名前・種類・場所・推す扱いが出て、値の欄はどこにも無い", async ({ page }) => {
  const state = { scanned: false };
  const world = await serve(page, state);
  await signIn(page, "/me?item=secrets");
  await part(page).getByRole("button", { name: "PC から探す" }).click();
  await expect(part(page)).toContainText("PC がオンラインになると探します");
  expect(world.calls.filter((call) => call.name === "secret_scans.create").map((call) => call.item)).toEqual([expect.objectContaining({ machine_id: MACHINE })]);

  // PC が返すと、読み直して候補を出す
  state.scanned = true;
  const copy = part(page).locator('[data-advice="copy"]');
  await expect(copy).toContainText("コピーする（2 件）");
  await expect(copy.locator('[data-candidate="ACME_API_TOKEN"]')).toContainText("環境変数");
  await expect(copy.locator('[data-candidate="ACME_API_TOKEN"]')).toContainText("~/.zshrc");
  await expect(copy.locator('[data-candidate="SSH_PRIVATE_KEY_FILE"]')).toContainText("411 バイト");
  await expect(copy.locator('[data-candidate="SSH_PRIVATE_KEY_FILE"]')).toContainText("はじめは選びません");
  await expect(part(page).locator('[data-advice="login"]')).toContainText("aws_sso のログイン");
  await expect(part(page).locator('[data-advice="refused"] [data-candidate="GH_TOKEN"]')).toContainText("NDF の認証を使ってください");
  // 「不要」は畳む
  const unneeded = part(page).locator('[data-advice="unneeded"] details');
  await expect(unneeded).not.toHaveAttribute("open", "");
  await expect(unneeded.locator('[data-candidate="EDITOR"]')).toBeHidden();
  // 値の欄は形の上で無い
  await expect(part(page).locator("input, textarea")).toHaveCount(0);
  await expect(part(page).getByRole("button", { name: "もう一度探す" })).toBeEnabled();
});

test("候補の一覧は、幅が狭くても横にはみ出さず、文字の対比を満たす", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await serve(page, { scanned: true });
  await signIn(page, "/me?item=secrets");
  await part(page).getByRole("button", { name: "PC から探す" }).click();
  await expect(part(page).locator("[data-candidate]").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('[data-part="secret-transfer"]').analyze()).violations).toEqual([]);
});

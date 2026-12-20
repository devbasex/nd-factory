import { expect, type Request, test } from "@playwright/test";
import { CREATED_AT, signIn, stubNetwork } from "./support/network.ts";

// ログインの移し（#720）。Google の利用者の設定から GitHub で認証し直し、空の利用者に結ばれた GitHub のログインを統合する。
// API は差し替えるので、表の書き換えは API のテスト（apps/api/test/modules/users-move.test.ts）が確かめる

const AUTH = "https://acme-test.auth.example.com";
const LINK_ID = "01935b4e-7c2a-7d10-8f3e-00000000f0b1";
const GITHUB = { idp: "github", subject: "acme-github", account_label: "ops@example.com", is_current: false, bound_auth_time: CREATED_AT, delete_pending: false };

type Item = Record<string, unknown>;
const itemsOf = (request: Request) => request.postDataJSON() as Item[];

// login_links.create・logins.create を答え、確定の後の users.get に GitHub のログインを足す
function linkAnswers(exchange: Item, baseURL: string) {
  let linked = false;
  const sent: Item[] = [];
  const answer = (op: string, request: Request) => {
    if (op === "login_links.create") {
      const url = `${AUTH}/oauth2/authorize?response_type=code&identity_provider=github&state=${LINK_ID}&redirect_uri=${encodeURIComponent(`${baseURL}/me/logins/return`)}`;
      return { status: 200, json: [{ ok: true, item: { link_id: LINK_ID, authorization_url: url } }] };
    }
    if (op === "logins.create") {
      const [item] = itemsOf(request);
      sent.push(item!);
      if (item!["confirm"] === true) {
        linked = true;
        return { status: 200, json: [{ ok: true, item: { idp: "github", account_label: "ops@example.com", linked: true } }] };
      }
      return { status: 200, json: [exchange] };
    }
    if (op === "users.get" && linked) {
      return {
        status: 200,
        json: [
          {
            ok: true,
            item: {
              user_id: "usr_01935b4e-7c2a-7d10-8f3e-00000000b001",
              display_name: "acme",
              locale: "ja",
              conversation_language: "ja",
              color_theme: "standard",
              time_zone: "Asia/Tokyo",
              created_at: CREATED_AT,
              logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: CREATED_AT, delete_pending: false }, GITHUB],
              version: 1,
            },
          },
        ],
      };
    }
    return undefined;
  };
  return { answer, sent };
}

test("空の利用者に結ばれた GitHub のログインを、Google の利用者の設定から認証し直して統合できる", async ({ page, baseURL }) => {
  const exchange = { ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false, move: { remaining: [] } } };
  const { answer, sent } = linkAnswers(exchange, baseURL!);
  await stubNetwork(page, { loginReady: true, finishLogin: true, answer });
  await signIn(page, "/me?item=logins");
  await page.getByRole("button", { name: "GitHub と連携する" }).click();
  // GitHub での認証を終えて戻ると、サインイン方法の項目を開いた設定の「アカウント」が開く
  await expect(page).toHaveURL(/\/me\?item=logins$/);

  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("あなたのユーザーへ統合し、そのユーザーを削除します");
  await expect(dialog).toContainText("ops@example.com");
  expect(sent.map((item) => item["confirm"] === true)).toEqual([false]);

  await dialog.getByRole("button", { name: "統合する" }).click();
  await expect(page.locator('[data-part="link-note"]')).toHaveText("GitHub の ops@example.com と連携しました。違うアカウントなら「連携を解除」を押してください");
  // 読み直した一覧に、統合した GitHub のログインが並ぶ
  await expect(page.locator('main [data-login="github"]')).toContainText("ops@example.com");
  expect(sent.map((item) => item["confirm"] === true)).toEqual([false, true]);
});

test("別のユーザーに結ばれていない GitHub のログインは、確認のダイアログを出さずに結び、アカウントの名前と「連携を解除」を結果に出す（#1546）", async ({ page, baseURL }) => {
  const exchange = { ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false } };
  const { answer, sent } = linkAnswers(exchange, baseURL!);
  await stubNetwork(page, { loginReady: true, finishLogin: true, answer });
  await signIn(page, "/me?item=logins");
  await page.getByRole("button", { name: "GitHub と連携する" }).click();
  await expect(page).toHaveURL(/\/me\?item=logins$/);

  const link = page.locator('main [data-part="link"]');
  await expect(link.locator('[data-part="link-note"]')).toHaveText("GitHub の ops@example.com と連携しました。違うアカウントなら「連携を解除」を押してください");
  await expect(link.getByRole("button", { name: "連携を解除", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('main [data-login="github"]')).toContainText("ops@example.com");
  expect(sent.map((item) => item["confirm"] === true)).toEqual([false, true]);
});

test("移しの元にチームと PC が残っていれば、統合の確定を出さずに残っているものを示す", async ({ page, baseURL }) => {
  const exchange = { ok: true, item: { idp: "github", account_label: "ops@example.com", linked: false, move: { remaining: ["teams", "machines"] } } };
  const { answer, sent } = linkAnswers(exchange, baseURL!);
  await stubNetwork(page, { loginReady: true, finishLogin: true, answer });
  await signIn(page, "/me?item=logins");
  await page.getByRole("button", { name: "GitHub と連携する" }).click();
  // GitHub での認証を終えて戻ると、サインイン方法の項目を開いた設定の「アカウント」が開く
  await expect(page).toHaveURL(/\/me\?item=logins$/);

  const blocked = page.locator('[data-part="link-blocked"]');
  await expect(blocked).toContainText("統合できません");
  await expect(blocked.locator("li")).toHaveText(["チーム", "PC"]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(sent.some((item) => item["confirm"] === true)).toBe(false);
});

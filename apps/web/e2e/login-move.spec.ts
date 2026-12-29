import { expect, test } from "@playwright/test";
import { AUTH, CREATED_AT, SELF, signIn, stubNetwork } from "./support/network.ts";

// ログインの移し（#720）。Google の利用者の設定から GitHub の認証のページへ移り、戻ってから、空の利用者に結ばれた GitHub のログインを統合する。
// 確認の出し分けと断られたときの表示は test/me-screen.test.tsx、流れの再開は test/link-flow.test.ts と test/boot.test.ts、
// 表の書き換えは API のテスト（apps/api/test/modules/users-move.test.ts）が見る

const LINK_ID = "01935b4e-7c2a-7d10-8f3e-00000000f0b1";
const GITHUB = { idp: "github", subject: "acme-github", account_label: "ops@example.com", is_current: false, bound_auth_time: CREATED_AT, delete_pending: false };

test("空の利用者に結ばれた GitHub のログインを、Google の利用者の設定から認証し直して統合できる", async ({ page, baseURL }) => {
  const confirms: boolean[] = [];
  const ok = (item: object) => ({ status: 200, json: [{ ok: true, item }] });
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    answer: (op, request) => {
      if (op === "login_links.create") return ok({ link_id: LINK_ID, authorization_url: `${AUTH}/oauth2/authorize?response_type=code&identity_provider=github&state=${LINK_ID}&redirect_uri=${encodeURIComponent(`${baseURL}/me/logins/return`)}` });
      if (op === "logins.create") {
        const confirm = (request.postDataJSON() as { confirm?: boolean }[])[0]!.confirm === true;
        confirms.push(confirm);
        return ok({ idp: "github", account_label: "ops@example.com", linked: confirm, ...(confirm ? {} : { move: { remaining: [] } }) });
      }
      // 確定の後は、統合した GitHub のログインが並ぶ
      return op === "users.get" && confirms.includes(true) ? ok({ ...SELF, logins: [...SELF.logins, GITHUB] }) : undefined;
    },
  });
  await signIn(page, "/me?item=logins");
  await page.getByRole("button", { name: "GitHub と連携する" }).click();
  // GitHub での認証を終えて戻ると、サインイン方法の項目を開いた設定の「アカウント」が開く
  await expect(page).toHaveURL(/\/me\?item=logins$/);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("あなたのユーザーへ統合し、そのユーザーを削除します");
  expect(confirms).toEqual([false]);
  await dialog.getByRole("button", { name: "統合する" }).click();
  await expect(page.locator('main [data-login="github"]')).toContainText("ops@example.com");
  expect(confirms).toEqual([false, true]);
});

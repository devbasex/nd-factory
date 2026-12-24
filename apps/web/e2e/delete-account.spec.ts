import { expect, type Page, type Request, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { listOf } from "./support/local-server.ts";
import { AUTH, signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 退会とチームの削除（#131。docs/nd-factory/detail/users-and-teams.md の「退会とチームの削除」）。本番の配信物を、利用者プールと API を
// ネットワークの手前で差し替えて通す。消すものの一覧と確認のダイアログを出してから消し、退会の後はサインアウトの手順でサインインのページへ移る。
// 値は作り物だけ（見本の ID は packages/contracts/src/operations/ の見本と同じ）

const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";

const main = (page: Page) => page.locator("main");
const bodyOf = (request: Request) => request.postDataJSON() as Record<string, unknown>[];
const callsOf = (api: readonly Request[], op: string) => api.filter((request) => new URL(request.url()).pathname === `/v1/${op.replace(".", "/")}`);

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

// サインアウトの終わり（refresh token の取り消しと、黙ったサインインが「サインインしていない」と答えること）を、利用者プールの偽物に足す。
// ほかの端点は stubNetwork が答える
async function fakeSignout(page: Page): Promise<void> {
  await page.route(`${AUTH}/**`, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/oauth2/revoke") return route.fulfill({ status: 200, headers: { "access-control-allow-origin": route.request().headers()["origin"] ?? "*" } });
    if (url.pathname === "/oauth2/authorize" && url.searchParams.get("prompt") === "none") {
      const back = new URL(url.searchParams.get("redirect_uri") ?? "/");
      back.searchParams.set("error", "login_required");
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return route.fulfill({ status: 302, headers: { location: back.toString() } });
    }
    return route.fallback();
  });
}

test("退会は、消すものの一覧と確認のダイアログを出してから、読んだ版で users.delete を送り、サインアウトしてサインインのページへ移る", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) => (op === "users.delete" ? { status: 200, json: [{ ok: true, item: { user_id: USER_ID } }] } : undefined),
  });
  await fakeSignout(page);
  await signIn(page, "/me?item=delete");
  const section = main(page).locator('[data-section="delete-account"]');
  await expect(section.locator('[data-part="delete-list"]')).toContainText("サインイン方法と、受け取ったメールアドレス（ops@example.com）");
  await expect(section.locator('[data-part="delete-list"]')).toContainText("登録した PC と、PC の会話の記録");

  await section.getByRole("button", { name: "退会する", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("元に戻せません");
  await expect(dialog.locator('[data-part="delete-list"]')).toContainText("通知先・許可されたドメイン・シークレット");
  // やめれば何も送らない
  await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(callsOf(rec.api, "users.delete")).toEqual([]);

  await section.getByRole("button", { name: "退会する", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "退会する", exact: true }).click();
  await expect(page).toHaveURL(`${baseURL}/signed-out`);
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  const sent = callsOf(rec.api, "users.delete");
  expect(sent).toHaveLength(1);
  expect(bodyOf(sent[0]!)[0]).toMatchObject({ version: 1 });
  expect(rec.logout).toHaveLength(1);
});

test("オーナーが自分だけのチームがあれば退会は断られ、理由を出してサインインのまま残る", async ({ page, baseURL }) => {
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) => (op === "users.delete" ? { status: 200, json: [{ ok: false, status: 409, reason: "last_owner" }] } : undefined),
  });
  await signIn(page, "/me?item=delete");
  const section = main(page).locator('[data-section="delete-account"]');
  await section.getByRole("button", { name: "退会する", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "退会する", exact: true }).click();
  await expect(section).toContainText("チームのオーナーが 0 人になるため、操作できません。先に別の人をオーナーにしてください");
  await expect(page).toHaveURL(`${baseURL}/me?item=delete`);
});

test("チームの持ち主は、消すものの一覧と確認のダイアログを見てから、読んだ版で teams.delete を送り、設定の「アカウント」へ移る", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) => {
      // プロジェクトの無いチーム
      if (op === "projects.list") return { status: 200, json: [listOf([])] };
      if (op === "teams.delete") return { status: 200, json: [{ ok: true, item: { team_id: TEAM_A } }] };
      return undefined;
    },
  });
  await signIn(page, `/t/${TEAM_A}?item=delete`);
  const section = main(page).locator('[data-section="delete-team"]');
  await expect(section.locator('[data-part="delete-list"]')).toContainText("メンバーの登録");
  await expect(section.locator('[data-part="delete-blocked"]')).toHaveCount(0);
  await section.getByRole("button", { name: "チームを消す", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("元に戻せません");
  await expect(dialog.locator('[data-part="delete-list"]')).toContainText("GitHub との接続");
  await dialog.getByRole("button", { name: "チームを消す", exact: true }).click();
  await expect(page).toHaveURL(`${baseURL}/me`);
  const sent = callsOf(rec.api, "teams.delete");
  expect(sent).toHaveLength(1);
  expect(bodyOf(sent[0]!)[0]).toEqual({ team_id: TEAM_A, version: 1 });
});

import { expect, test } from "@playwright/test";
import { CLIENT_ID, CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";

// サインインの主な流れ。認可の頁へ移って戻り、利用者を表示し、読み直しても続ける。
// 初めて見るログイン・失敗・設定の待ち・ほかのタブの知らせは test/boot.test.ts と test/screens.test.tsx が見る

test("認可コードと PKCE（S256）でサインインし、開いていたページに利用者を表示する。読み直しは IdP へ送らない", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true });
  const grants = () => rec.token.map((request) => new URLSearchParams(request.postData() ?? "").get("grant_type"));
  const called = () => rec.api.map((request) => new URL(request.url()).pathname);
  await signIn(page, "/me?item=profile");
  await expect(page.getByText(USER_ID)).toBeVisible();
  await expect(page.locator(`time[datetime="${CREATED_AT}"]`).first()).toBeVisible();

  const authorize = Object.fromEntries(rec.authorize[0]!.searchParams);
  expect(authorize).toMatchObject({ identity_provider: "Google", response_type: "code", code_challenge_method: "S256", code_challenge: expect.stringMatching(/./), client_id: CLIENT_ID, redirect_uri: `${baseURL}/` });
  // 認可コードの交換は PKCE の検証子つきで 1 回
  expect(grants()).toEqual(["authorization_code"]);
  const form = new URLSearchParams(rec.token[0]!.postData() ?? "");
  expect(form.get("code")).toBe("example-code");
  expect(form.get("code_verifier")).toBeTruthy();
  // 起動は sessions.create、users.get の順に呼ぶ。その後の呼び出しは開いたページの読み込み
  expect(called().slice(0, 2)).toEqual(["/v1/sessions/create", "/v1/users/get"]);
  for (const call of rec.api) expect(call.headers()["authorization"]).toMatch(/^Bearer \S+$/);
  // 認可コードを URL に残さず、token を sessionStorage に置かない
  expect(page.url()).toBe(`${baseURL}/me?item=profile`);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("oidc.user:")))).toEqual([]);

  // 読み直しの後は、端末のキャッシュの refresh token で取り直す
  await page.reload();
  await expect(page.getByText(USER_ID)).toBeVisible();
  expect(grants()).toEqual(["authorization_code", "refresh_token"]);
  expect(called().filter((path) => path === "/v1/sessions/create")).toHaveLength(1);
  expect(rec.authorize).toHaveLength(1);
  expect(rec.other).toHaveLength(0);
});

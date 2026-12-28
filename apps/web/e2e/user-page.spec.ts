import { expect, type Request, test } from "@playwright/test";
import { CLIENT_ID, CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";

// 利用者の表示（R14）と、サインインの流れの振る舞い

const FAILED = "サインインを完了できませんでした。もう一度サインインしてください";
const pathsOf = (requests: Request[]) => requests.map((r) => new URL(r.url()).pathname);
const createdOf = (requests: Request[]) => pathsOf(requests).filter((path) => path === "/v1/sessions/create");
const grantsOf = (requests: Request[]) => requests.map((r) => new URLSearchParams(r.postData() ?? "").get("grant_type"));

test("サインインしていないと IdP の選択肢を出し、選ぶと認可コードと PKCE（S256）で認可の頁へ送る", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: false });
  await page.goto("/");
  const github = page.getByRole("button", { name: "GitHub でサインイン" });
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  await expect(github).toBeVisible();
  expect(rec.authorize).toHaveLength(0);

  await github.click();
  await expect.poll(() => rec.authorize.length).toBe(1);
  const url = rec.authorize[0]!;
  expect(url.searchParams.get("identity_provider")).toBe("github");
  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("code_challenge")).toBeTruthy();
  expect(url.searchParams.get("client_id")).toBe(CLIENT_ID);
  expect(url.searchParams.get("redirect_uri")).toBe(`${baseURL}/`);
  expect(rec.api).toHaveLength(0);
});

test("login_ready が偽なら、設定の待ちを示してログインへ送らない", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: false, finishLogin: false });
  await page.goto("/");
  await expect(page.getByText("サインインの設定を待っています")).toBeVisible();
  expect(page.url()).toBe(`${baseURL}/`);
  expect(rec.authorize).toHaveLength(0);
  expect(rec.token).toHaveLength(0);
  expect(rec.api).toHaveLength(0);
});

test("サインインの戻りの後に sessions.create、users.get の順に呼び、利用者を表示する。読み直しは IdP へ送らない", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true });
  await signIn(page, "/me?item=profile");

  await expect(page.getByText(USER_ID)).toBeVisible();
  await expect(page.locator(`time[datetime="${CREATED_AT}"]`).first()).toBeVisible();

  // 認可コードの交換は PKCE の検証子つきで 1 回
  expect(grantsOf(rec.token)).toEqual(["authorization_code"]);
  const form = new URLSearchParams(rec.token[0]!.postData() ?? "");
  expect(form.get("code")).toBe("example-code");
  expect(form.get("code_verifier")).toBeTruthy();

  // 起動は sessions.create、users.get の順に呼ぶ。その後の呼び出しは開いたページの読み込み
  expect(pathsOf(rec.api).slice(0, 2)).toEqual(["/v1/sessions/create", "/v1/users/get"]);
  for (const call of rec.api) {
    expect(call.method()).toBe("POST");
    expect(call.headers()["authorization"]).toMatch(/^Bearer \S+$/);
  }

  // 認可コードを URL に残さず、サインインの前に開いていたページへ戻す
  expect(page.url()).toBe(`${baseURL}/me?item=profile`);
  // token を sessionStorage に置かない
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("oidc.user:")))).toEqual([]);

  // 読み直しの後は、端末のキャッシュの refresh token で取り直す
  await page.reload();
  await expect(page.getByText(USER_ID)).toBeVisible();
  expect(grantsOf(rec.token)).toEqual(["authorization_code", "refresh_token"]);
  expect(createdOf(rec.api)).toHaveLength(1);
  expect(rec.authorize).toHaveLength(1);
  expect(rec.other).toHaveLength(0);
});

// 初めて見るログイン（#720）。start_new の無い sessions.create は 409 first_signin で、利用者を作らない
const firstSigninAnswer = (op: string, req: Request) => {
  if (op !== "sessions.create") return undefined;
  const [item] = req.postDataJSON() as [{ start_new?: true }];
  return item.start_new === true ? undefined : { status: 200, json: [{ ok: false, status: 409, reason: "first_signin" }] };
};

test("初めて見るログインでは案内を出し、「新しく始める」を押したときだけ start_new で利用者を作って入る（#720）", async ({ page }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true, answer: firstSigninAnswer });
  await signIn(page, "/me?item=profile");

  const guide = page.locator('[data-state="first_signin"]');
  await expect(guide.getByRole("heading", { name: "初めてのサインインです" })).toBeVisible();
  await expect(guide).toContainText("既に別の方法で使っているなら、そちらでサインインしてから、設定でこの方法を追加してください");
  expect(createdOf(rec.api)).toHaveLength(1);
  expect(rec.api[0]!.postDataJSON()).toEqual([{ idempotency_key: expect.any(String) }]);

  await guide.getByRole("button", { name: "新しく始める" }).click();
  await expect(page.getByText(USER_ID)).toBeVisible();
  expect(createdOf(rec.api)).toHaveLength(2);
  expect(rec.api.find((r, i) => i > 0 && new URL(r.url()).pathname === "/v1/sessions/create")!.postDataJSON()).toEqual([{ idempotency_key: expect.any(String), start_new: true }]);
});

test("初めて見るログインの案内で「別の方法でサインインする」を押すと、利用者を作らずにサインインのページへ戻る（#720）", async ({ page }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true, answer: firstSigninAnswer });
  await signIn(page, "/");

  await page.locator('[data-state="first_signin"]').getByRole("button", { name: "別の方法でサインインする" }).click();
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(createdOf(rec.api)).toHaveLength(1);
});

test("sessions.create が失敗するとサインインのページに戻り、自動で送り直さず、端末に何も残さない", async ({ page }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true, apiStatus: [401] });
  await signIn(page, "/me");

  await expect(page.getByRole("alert")).toHaveText(FAILED);
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  expect(rec.authorize).toHaveLength(1);
  expect(rec.api).toHaveLength(1);

  await page.reload();
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(grantsOf(rec.token)).toEqual(["authorization_code"]);
  expect(rec.api).toHaveLength(1);
});

test("フロントの設定の値が読めなければエラーと「もう一度」を出し、押すと読み直す", async ({ page }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: false, configStatus: 404 });
  await page.goto("/");
  const retry = page.getByRole("button", { name: /もう一度/ });
  await expect(page.getByRole("alert")).toBeVisible();

  const reread = page.waitForRequest("**/config.json");
  await retry.click();
  await reread;
  expect(rec.authorize).toHaveLength(0);
});

test("ログインの戻りが失敗するとエラーを出し、「もう一度」でサインインのページへ戻る", async ({ page }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true, tokenStatus: 400 });
  await signIn(page, "/");

  await expect(page.getByRole("alert")).toBeVisible();
  expect(rec.api).toHaveLength(0);
  expect(new URL(page.url()).search).toBe("");
  await page.getByRole("button", { name: /もう一度/ }).click();
  await expect(page.getByRole("button", { name: "Google でサインイン" })).toBeVisible();
  expect(rec.authorize).toHaveLength(1);
});

// 試験の部品 signIn の約束。往復を待たずに返すと、呼んだ側の最初の表示の確認の時間に往復が入り、遅いランナーで落ちる（#2379）
test("signIn は、認可の頁からの戻りが遅くても、認可コードを持って戻った頁を読み込んでから返る", async ({ page, baseURL }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await page.route((url) => url.href.startsWith(`${baseURL}/?code=`), async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fallback();
  });
  const loaded: string[] = [];
  page.on("framenavigated", (frame) => loaded.push(frame.url()));
  await signIn(page, "/me?item=profile");
  expect(loaded.filter((url) => url.startsWith(`${baseURL}/?code=`))).toHaveLength(1);
});

test("IdP へ移る途中に端末のデータが変わった知らせが届いても、読み直さずにサインインを終える", async ({ page, baseURL }) => {
  const rec = await stubNetwork(page, { loginReady: true, finishLogin: true });
  const home = page.getByRole("heading", { level: 1, name: "セッション" });
  await signIn(page, "/signin");
  await expect(home).toBeVisible();
  // 同じ端末の別のタブ。フロントは動かさず、知らせを送るだけに使う
  const other = await page.context().newPage();
  await other.route("**/blank", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await other.goto("/blank");
  await page.goto("/signin");
  await page.waitForLoadState("networkidle");

  // サインインし直すと、ログインの行を消してから認可の頁へ移る。認可の頁が答える前に知らせを届ける
  await page.route("**/oauth2/authorize?*", async (route) => {
    await other.evaluate(() => new BroadcastChannel("nd-device").postMessage("changed"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    await route.fallback();
  });
  await page.locator('[data-state="signin"]').getByRole("button", { name: "Google でサインイン" }).click();
  await expect(home).toBeVisible();
  await expect(page).toHaveURL(`${baseURL}/`);
  expect(rec.authorize).toHaveLength(2);
});

import { readFile } from "node:fs/promises";
import { expect, type Page, type Request, type Route } from "@playwright/test";

// 利用者プールの認可と token、API、フロントの設定の値をブラウザーのネットワークの手前で差し替える。
// 製品のコードは本物の URL を /config.json から読むだけで、試験のための分岐を持たない

export const AUTH = "https://acme-test.auth.example.com";
export const API = "https://api.example.com";
export const CLIENT_ID = "example-app-client";
const SUB = "example-user-sub";
const LOGIN_CODE = "example-code";
export const USER_ID = "usr_01935b4e-7c2a-7d10-8f3e-00000000b001";
export const CREATED_AT = "2026-01-02T03:04:05.000Z";

export const SELF = {
  user_id: USER_ID,
  display_name: "acme",
  locale: "ja",
  conversation_language: "ja",
  color_theme: "standard",
  time_zone: "Asia/Tokyo",
  created_at: CREATED_AT,
  logins: [
    {
      idp: "google",
      subject: "acme-google",
      account_label: "ops@example.com",
      is_current: true,
      bound_auth_time: CREATED_AT,
      delete_pending: false,
    },
  ],
  version: 1,
};

/**
 * サインインのページを開き、Google を選び、認可の頁から認可コードを持って戻った頁を読み込むまで待つ（finishLogin が true の差し替えで使う）。
 * 往復を待たずに返すと、2 回の頁の読み込みが、呼んだ側の最初の表示の確認の時間に入り、遅いランナーで落ちる。
 * 戻りの後の表示は、呼んだ側が待つ
 */
export async function signIn(page: Page, path: string): Promise<void> {
  await page.goto(path);
  // フロントは戻るとすぐに認可コードを URL から消すので、押す前から移動を待つ
  await Promise.all([
    page.waitForURL((url) => url.searchParams.get("code") === LOGIN_CODE),
    page.locator('[data-state="signin"]').getByRole("button", { name: /Google/ }).click(),
  ]);
}

/** Service Worker の取得は差し替えを通らないので、設定の値の保存が済んでからサインインの頁の移動を始める */
export async function signInSaved(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await page.evaluate(async () => void (await navigator.serviceWorker.ready));
  await expect.poll(() => page.evaluate(async () => (await caches.match("/config.json")) !== undefined)).toBe(true);
  await signIn(page, path);
}

/** 利用者プールと API への要求をすべて失敗にし、ブラウザーもオフラインにする */
export async function goOffline(page: Page): Promise<void> {
  await page.route(/^https:\/\/(acme-test\.auth|api)\.example\.com\//, (route) => route.abort("internetdisconnected"));
  await page.context().setOffline(true);
}

function config(loginReady: boolean, originMoved: boolean) {
  return { api_url: API, authority: AUTH, client_id: CLIENT_ID, login_ready: loginReady, idps: ["google", "github"], service_version: "2027.01.05-0903+0123456789ab", ...(originMoved ? { origin_moved: true } : {}) };
}

function cors(origin: string): Record<string, string> {
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PUT, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    // 本番の API が公開するヘッダーと同じ（infra/lib/app-stack.ts）
    "access-control-expose-headers": "date, retry-after",
  };
}

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

// 署名を照らさない部品なので、形だけの JWT で足りる
function fakeJwt(claims: Record<string, unknown>): string {
  return `${base64url({ alg: "RS256", typ: "JWT" })}.${base64url(claims)}.c2lnbmF0dXJl`;
}

type Recorder = { authorize: URL[]; token: Request[]; api: Request[]; logout: URL[]; other: string[] };

export type StubOptions = {
  loginReady: boolean;
  finishLogin: boolean;
  // API が順に返す状態コード。尽きた後は 200
  apiStatus?: number[];
  configStatus?: number;
  // フロントを独自のドメインへ移した設置の設定の値（origin_moved）にする
  originMoved?: boolean;
  tokenStatus?: number;
  // 起動の 2 つの操作のほかも、生成した見本（packages/contracts）で答える
  samples?: boolean;
  // 利用者プールの token と API が答えるまでの時間。差し替えた応答には回線の絞りが効かないので、ここで足す
  delayMs?: number;
  // 操作ごとの答え。返さなければ見本で答える
  answer?: (op: string, request: Request) => { status: number; headers?: Record<string, string>; json?: unknown } | undefined;
};

type Sample = { normal: unknown[] };

// 生成した見本の正常の答え。プロジェクトを指す一覧は、そのプロジェクトの行だけにする
async function sampleOf(op: string, request: Request): Promise<unknown[] | null> {
  const file = new URL(`../../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url);
  const text = await readFile(file, "utf8").catch(() => null);
  if (text === null) return null;
  const sample = JSON.parse(text) as Sample;
  return (request.postDataJSON() as { project_id?: string }[]).map((item) => {
    const answer = sample.normal[0] as { items?: { project_id?: string }[] };
    if (item.project_id === undefined || answer.items === undefined) return answer;
    return { ...answer, items: answer.items.filter((row) => row.project_id === undefined || row.project_id === item.project_id) };
  });
}

export async function stubNetwork(page: Page, opts: StubOptions): Promise<Recorder> {
  const apiStatus = [...(opts.apiStatus ?? [])];
  const rec: Recorder = { authorize: [], token: [], api: [], logout: [], other: [] };
  const wait = () => new Promise((resolve) => setTimeout(resolve, opts.delayMs ?? 0));

  await page.route("**/config.json", (route) =>
    route.fulfill({ status: opts.configStatus ?? 200, json: config(opts.loginReady, opts.originMoved === true) }),
  );

  await page.route(`${AUTH}/**`, async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const origin = req.headers()["origin"] ?? "*";
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors(origin) });

    if (url.pathname === "/oauth2/authorize") {
      rec.authorize.push(url);
      if (!opts.finishLogin) {
        return route.fulfill({ status: 200, contentType: "text/html", body: "<p>sign in</p>" });
      }
      // Google でのログインを終えた体で、認可コードを持たせて戻り先へ返す
      const back = new URL(url.searchParams.get("redirect_uri") ?? "/");
      back.searchParams.set("code", LOGIN_CODE);
      back.searchParams.set("state", url.searchParams.get("state") ?? "");
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: `<script>location.replace(${JSON.stringify(back.toString())})</script>`,
      });
    }

    // ブラウザーセッションを消した体で、logout_uri へ戻す
    if (url.pathname === "/logout") {
      rec.logout.push(url);
      return route.fulfill({ status: 302, headers: { location: url.searchParams.get("logout_uri") ?? "/" } });
    }

    if (url.pathname === "/oauth2/token") {
      rec.token.push(req);
      await wait();
      if (opts.tokenStatus !== undefined) {
        return route.fulfill({ status: opts.tokenStatus, headers: cors(origin), json: { error: "invalid_grant" } });
      }
      // refresh token での取り直しには nonce が無く、ID token を返さない
      const refresh = new URLSearchParams(req.postData() ?? "").get("grant_type") === "refresh_token";
      const nonce = rec.authorize.at(-1)?.searchParams.get("nonce");
      const now = Math.floor(Date.now() / 1000);
      const claims = { sub: SUB, iss: AUTH, aud: CLIENT_ID, iat: now, exp: now + 3600, ...(nonce ? { nonce } : {}) };
      const session = { sub: SUB, origin_jti: "example-origin-jti", auth_time: now };
      return route.fulfill({
        status: 200,
        headers: cors(origin),
        json: {
          access_token: fakeJwt({ ...session, client_id: CLIENT_ID, iat: now, exp: now + 3600 }),
          ...(refresh ? {} : { id_token: fakeJwt(claims), refresh_token: "example-refresh" }),
          token_type: "Bearer",
          expires_in: 3600,
        },
      });
    }

    rec.other.push(req.url());
    return route.fulfill({ status: 404, headers: cors(origin) });
  });

  await page.route(`${API}/**`, async (route: Route) => {
    const req = route.request();
    const origin = req.headers()["origin"] ?? "*";
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors(origin) });
    rec.api.push(req);
    await wait();
    const status = apiStatus.shift() ?? 200;
    if (status !== 200) return route.fulfill({ status, headers: cors(origin) });
    const path = new URL(req.url()).pathname;
    const op = path.split("/").slice(-2).join(".");
    const own = opts.answer?.(op, req);
    if (own !== undefined) return route.fulfill({ ...own, headers: { ...cors(origin), ...own.headers } });
    const item = path === "/v1/sessions/create" ? { user_id: USER_ID } : path === "/v1/users/get" ? SELF : null;
    const sample = item === null && opts.samples === true ? await sampleOf(op, req) : null;
    if (sample !== null) return route.fulfill({ status: 200, headers: cors(origin), json: sample });
    if (item === null) return route.fulfill({ status: 404, headers: cors(origin) });
    return route.fulfill({ status: 200, headers: cors(origin), json: [{ ok: true, item }] });
  });

  return rec;
}

/** サインアウトの終わり（refresh token の取り消しと、黙ったサインインが「サインインしていない」と答えること）を、利用者プールの偽物に足す */
export async function fakeSignout(page: Page): Promise<void> {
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

// @vitest-environment node
import { MFA_REQUEST_NOTICE } from "@nd-factory/contracts/rows/notices";
import { SAMPLE_SELF_ID } from "@nd-factory/contracts/operations";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import { requestProblem } from "@nd-factory/contracts/reasons";
import { ErrorResponse, User } from "oidc-client-ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiSessionOf, type AuthClient, boot, type BootDeps, type BootState, SELF_OFFLINE } from "../src/app/boot.ts";
import type { SignoutPort } from "../src/app/signout.ts";
import { SessionUnavailableError } from "../src/offline/api-transport.ts";
import { serviceVersion } from "../src/app/service-version.ts";
import { forgetDeviceMemory } from "../src/offline/erase.ts";
import { createLoginStore, LOGIN_FORM_VERSION, sessionFingerprint } from "../src/offline/login-store.ts";
import { freshIndexedDb, openDb } from "./offline/support.ts";

const CONFIG = {
  api_url: "https://api.example.com",
  authority: "https://acme-test.auth.example.com",
  client_id: "example-app-client",
  login_ready: true,
  idps: ["google", "github"],
};
const STORE_KEY = `user:${CONFIG.authority}:${CONFIG.client_id}`;
// 前の版のフロントが sessionStorage に token を置いた鍵
const OLD_KEY = `oidc.${STORE_KEY}`;
const SELF: Record<string, unknown> = { ...(usersGetDoc as unknown as { normal: { item: Record<string, unknown> }[] }).normal[0]!.item, user_id: SAMPLE_SELF_ID };
// 作り物の VAPID の公開鍵（形だけを満たす）
const PUSH_KEY = `B${"A".repeat(86)}`;
const RETURN = "https://app.example.com/?code=abc&state=xyz";

beforeEach(freshIndexedDb);

// 署名の無い作り物の access token。フロントは claim を読むだけで署名を検証しない
function jwt(claims: Record<string, unknown>): string {
  const part = (v: unknown) => btoa(JSON.stringify(v)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

// サインインの時刻。呼ぶたびに今の時刻を読むと、秒をまたいだときに同じセッションの token が別の値になる
const AUTH_TIME = Math.floor(Date.now() / 1000);
const tokenOf = (session: string, serial = 1) => jwt({ sub: "sub-1", origin_jti: session, auth_time: AUTH_TIME, serial });
const fingerprintOf = (session: string) => sessionFingerprint("sub-1", session);

// oidc-client-ts が userStore へ渡す、利用者の値の直列化
const stored = (accessToken: string) =>
  JSON.stringify({
    access_token: accessToken,
    refresh_token: "refresh-example",
    token_type: "Bearer",
    scope: "openid",
    profile: { sub: "sub-1" },
    expires_at: Math.floor(Date.now() / 1000) + 900,
  });

type ApiReply = { status: number; body?: unknown } | "network";
const created: ApiReply = { status: 200, body: [{ ok: true, item: { user_id: SAMPLE_SELF_ID } }] };
const self: ApiReply = { status: 200, body: [{ ok: true, item: SELF }] };
const failure = (reason: "unauthorized" | "unavailable"): ApiReply => requestProblem(reason);

type ApiCall = { op: string; authorization: string | null; body: unknown; cached: number };

async function loginRows(): Promise<number> {
  const db = await openDb();
  try {
    return await db.count("login");
  } finally {
    db.close();
  }
}

function setup(
  opts: {
    config?: unknown;
    configStatus?: number;
    href?: string;
    callback?: "fail";
    returnTo?: unknown;
    // サインインの戻りで受ける token
    token?: string;
    refresh?: "invalid_grant" | "network";
    // 並べたときは、sessions.create の応答を 1 回ごとに前から使う
    sessions?: ApiReply | ApiReply[];
    users?: ApiReply;
    // sessions.create の応答を返す前に起きること
    inFlight?: () => Promise<void> | void;
  } = {},
) {
  const flag = { on: false, watchers: new Set<() => void>() };
  const log = { info: vi.fn(), warn: vi.fn() };
  const loginStore = createLoginStore({ openDb: () => openDb(), flagged: () => flag.on, log });
  const apiCalls: ApiCall[] = [];
  const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === "/config.json") {
      return new Response(JSON.stringify(opts.config ?? CONFIG), { status: opts.configStatus ?? 200 });
    }
    const op = new URL(url).pathname.split("/").slice(-2).join(".");
    apiCalls.push({
      op,
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)),
      cached: await loginRows(),
    });
    if (op === "sessions.create") await opts.inFlight?.();
    const sessions = Array.isArray(opts.sessions) ? opts.sessions.shift() : opts.sessions;
    const reply = op === "sessions.create" ? (sessions ?? created) : (opts.users ?? self);
    if (reply === "network") throw new TypeError("offline");
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status });
  });
  const token = opts.token ?? tokenOf("jti-new");
  const auth = {
    getUser: vi.fn(async () => {
      const value = await loginStore.get(STORE_KEY);
      return value === null ? null : User.fromStorageString(value);
    }),
    signinRedirect: vi.fn(async (_args?: unknown) => {}),
    signinRedirectCallback: vi.fn(async (href?: string) => {
      if (opts.callback === "fail") throw new Error("state mismatch");
      // oidc-client-ts は error 付きの戻りを ErrorResponse で投げる
      const error = new URL(href ?? "https://app.example.com/").searchParams.get("error");
      if (error !== null) throw new ErrorResponse({ error });
      await loginStore.set(STORE_KEY, stored(token));
      return { access_token: token, expired: false, state: { returnTo: opts.returnTo } };
    }),
    // refresh token での取り直し。キャッシュの token のセッションを引き継ぐ
    signinSilent: vi.fn(async () => {
      if (opts.refresh === "invalid_grant") throw new ErrorResponse({ error: "invalid_grant" });
      if (opts.refresh === "network") throw new TypeError("offline");
      await loginStore.set(STORE_KEY, stored(tokenOf("jti-cached", 2)));
      return null;
    }),
    removeUser: vi.fn(async () => void (await loginStore.remove(STORE_KEY))),
  };
  const session = new Map<string, string>();
  const sessionStorage = {
    getItem: vi.fn((k: string) => session.get(k) ?? null),
    setItem: vi.fn((k: string, v: string) => void session.set(k, v)),
    removeItem: vi.fn((k: string) => void session.delete(k)),
  };
  const deps: BootDeps = {
    fetch: fetchFn as unknown as typeof fetch,
    location: { href: opts.href ?? "https://app.example.com/", reload: vi.fn(), assign: vi.fn() },
    history: { replaceState: vi.fn() },
    sessionStorage,
    createAuth: vi.fn(() => auth as unknown as AuthClient),
    loginStore,
    signoutFlag: {
      present: () => flag.on,
      watch: (onFlag) => {
        flag.watchers.add(onFlag);
        return () => void flag.watchers.delete(onFlag);
      },
    },
  };
  const refreshWith = (refresh: typeof opts.refresh) => void (opts.refresh = refresh);
  return { deps, auth, apiCalls, loginStore, flag, session, sessionStorage, refreshWith };
}

/** 前に確定したサインインのキャッシュを置き、再読み込みの後のようにメモリを捨てる */
async function cachedSignin(session = "jti-cached"): Promise<void> {
  const store = createLoginStore({ openDb: () => openDb(), flagged: () => false, log: { info: () => {}, warn: () => {} } });
  await store.set(STORE_KEY, stored(tokenOf(session)));
  await store.confirmSignin(SAMPLE_SELF_ID);
  forgetDeviceMemory();
}

function as<K extends BootState["kind"]>(state: BootState, kind: K): Extract<BootState, { kind: K }> {
  if (state.kind !== kind) throw new Error(`${kind} でなく ${state.kind}`);
  return state as Extract<BootState, { kind: K }>;
}

const opsOf = (calls: ApiCall[]) => calls.map((c) => c.op);

describe("Service Worker の登録", () => {
  it("設定を読めた後に登録し、失敗しても起動を続ける", async () => {
    const { deps } = setup({ config: { ...CONFIG, login_ready: false } });
    const register = vi.fn(async () => {
      throw new Error("unsupported");
    });
    const failed = vi.fn();
    expect(await boot({ ...deps, serviceWorker: { register, failed } })).toEqual({ kind: "login_waiting" });
    expect(register).toHaveBeenCalledWith({ ...CONFIG, login_ready: false });
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());
  });

  it("設定を読めなければ登録しない", async () => {
    const { deps } = setup({ configStatus: 500 });
    const register = vi.fn(async () => {});
    await boot({ ...deps, serviceWorker: { register, failed: () => {} } });
    expect(register).not.toHaveBeenCalled();
  });
});

describe("サインインの前", () => {
  it("config.json のサービスのバージョンを覚え、番号の無い config.json でも起動して、番号は無しになる（#3071）", async () => {
    const waiting = { ...CONFIG, login_ready: false };
    expect(await boot(setup({ config: { ...waiting, service_version: "2026.12.16-2230+0123456789ab" } }).deps)).toEqual({ kind: "login_waiting" });
    expect(serviceVersion()).toEqual({ version: "2026.12.16-2230", commit: "0123456789ab" });
    expect(await boot(setup({ config: waiting }).deps)).toEqual({ kind: "login_waiting" });
    expect(serviceVersion()).toBeNull();
  });

  it("設定が読めなければ config_unavailable", async () => {
    expect(await boot(setup({ configStatus: 404 }).deps)).toEqual({ kind: "config_unavailable" });
  });

  it("login_ready が偽なら login_waiting で、認証を組まない", async () => {
    const s = setup({ config: { ...CONFIG, login_ready: false } });
    expect(await boot(s.deps)).toEqual({ kind: "login_waiting" });
    expect(s.deps.createAuth).not.toHaveBeenCalled();
    expect(s.apiCalls).toHaveLength(0);
  });

  it("キャッシュが無ければ IdP を選ぶページを返し、自分では認可の頁へ移らず、API も呼ばない", async () => {
    const s = setup();
    const state = as(await boot(s.deps), "signin");
    expect(state.idps).toEqual(["google", "github"]);
    expect(state.failed).toBeUndefined();
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
    expect(s.apiCalls).toHaveLength(0);
  });

  it.each([
    ["google", "Google"],
    ["github", "github"],
  ] as const)("%s を選ぶと、identity_provider に %s を渡して認可の頁へ移る（条件 39）", async (idp, provider) => {
    const s = setup({ href: "https://app.example.com/p/prj_1?x=1" });
    await as(await boot(s.deps), "signin").signin(idp);
    expect(s.auth.signinRedirect).toHaveBeenCalledWith({
      state: { returnTo: "/p/prj_1?x=1" },
      extraQueryParams: { identity_provider: provider },
    });
  });

  it("idps は設定の値のまま渡す（GitHub の無い設置。条件 2）", async () => {
    const state = as(await boot(setup({ config: { ...CONFIG, idps: ["google"] } }).deps), "signin");
    expect(state.idps).toEqual(["google"]);
  });

  it("独自のドメインへ移した設置で、古い URL から移ってきた（印のクエリがある）ときだけ、サインインの状態に知らせの印が付き、URL から印を消す（#693・#718）", async () => {
    const arrived = setup({ config: { ...CONFIG, origin_moved: true }, href: "https://app.example.com/me?tab=a&moved=1#x" });
    expect(as(await boot(arrived.deps), "signin").moved).toBe(true);
    expect(arrived.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/me?tab=a#x");
    // 移した設置でも、新しい URL を直に開いたときは出さない
    const direct = setup({ config: { ...CONFIG, origin_moved: true } });
    expect(as(await boot(direct.deps), "signin")).not.toHaveProperty("moved");
    expect(direct.deps.history.replaceState).not.toHaveBeenCalled();
    // 移していない設置では、印があっても出さない
    expect(as(await boot(setup({ href: "https://app.example.com/?moved=1" }).deps), "signin")).not.toHaveProperty("moved");
  });

  it("サインアウトか解除の途中のフラグがあれば、キャッシュを使わず、サインインの流れも始めない", async () => {
    await cachedSignin();
    const s = setup();
    s.flag.on = true;
    const state = as(await boot(s.deps), "signin");
    await state.signin("google");
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
    expect(s.auth.signinSilent).not.toHaveBeenCalled();
    expect(s.apiCalls).toHaveLength(0);
  });

  it("サインアウトの部品の無い /signed-out は、URL を保ったまま専用の処理へ渡す", async () => {
    const s = setup({ href: "https://app.example.com/signed-out?code=a&state=b" });
    expect(await boot(s.deps)).toEqual({ kind: "returning", target: "return:signout" });
    expect(s.auth.signinRedirectCallback).not.toHaveBeenCalled();
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
    expect(s.deps.history.replaceState).not.toHaveBeenCalled();
  });
});

// #4 の受け入れ条件 9。連携の戻りは通常のサインインの戻りより先に見て、認可コードを signinRedirectCallback へ渡さない
describe("ログインをつなぐ戻り", () => {
  const LINK_RETURN = "https://app.example.com/me/logins/return?code=a&state=b";

  it("キャッシュのサインインで始め、履歴をサインイン方法の項目を開いた /me へ置き換えて、検索の値を R14 へ渡す", async () => {
    await cachedSignin();
    const s = setup({ href: LINK_RETURN });
    const state = as(await boot(s.deps), "ready");
    expect(state.linkReturn).toBe("?code=a&state=b");
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/me?item=logins");
    expect(s.auth.signinRedirectCallback).not.toHaveBeenCalled();
    expect(opsOf(s.apiCalls)).toEqual(["users.get"]);
  });

  it("履歴を置き換える前に、認可コードをつなぐ流れのキャッシュへ保存する", async () => {
    await cachedSignin();
    const s = setup({ href: LINK_RETURN });
    s.session.set("nd.link", JSON.stringify({ link_id: "b", exchange_key: "k1", confirm_key: "k2", user_id: "u", fingerprint: "f", expires_at: Number.MAX_SAFE_INTEGER }));
    let saved: unknown = null;
    vi.mocked(s.deps.history.replaceState).mockImplementation(() => void (saved = JSON.parse(s.session.get("nd.link")!)));
    as(await boot(s.deps), "ready");
    expect(saved).toMatchObject({ link_id: "b", code: "a", stage: "exchanging" });
  });

  it("サインインしていなければ、認可コードを履歴から消してサインインのページを出す", async () => {
    const s = setup({ href: LINK_RETURN });
    as(await boot(s.deps), "signin");
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/me?item=logins");
    expect(s.auth.signinRedirectCallback).not.toHaveBeenCalled();
  });

  it("token を取り直せない間は、読み直して続けられるように URL を保つ", async () => {
    await cachedSignin();
    const s = setup({ href: LINK_RETURN, refresh: "network" });
    as(await boot(s.deps), "restore_unavailable");
    expect(s.deps.history.replaceState).not.toHaveBeenCalled();
  });

  it("ほかの起動は、連携の戻りの値を持たない", async () => {
    await cachedSignin();
    expect(as(await boot(setup().deps), "ready").linkReturn).toBeUndefined();
  });
});

describe("GitHub App を結ぶ戻り（#259）", () => {
  const GITHUB_RETURN = "https://app.example.com/github/return?code=a&state=b";
  const FLOW = JSON.stringify({ teamId: "team_acme", state: "b" });

  it("認可コードを保存してから、始めたチームの設定の GitHub の項目へ履歴を置き換え、サインインの戻りとして扱わない", async () => {
    await cachedSignin();
    const s = setup({ href: GITHUB_RETURN });
    s.session.set("nd.github", FLOW);
    let saved: unknown = null;
    vi.mocked(s.deps.history.replaceState).mockImplementation(() => void (saved = JSON.parse(s.session.get("nd.github")!)));
    as(await boot(s.deps), "ready");
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/t/team_acme?item=github");
    expect(saved).toMatchObject({ returned: { code: "a" } });
    expect(s.auth.signinRedirectCallback).not.toHaveBeenCalled();
  });

  it("token を取り直せない間は、読み直して続けられるように URL を保つ", async () => {
    await cachedSignin();
    const s = setup({ href: GITHUB_RETURN, refresh: "network" });
    as(await boot(s.deps), "restore_unavailable");
    expect(s.deps.history.replaceState).not.toHaveBeenCalled();
  });

  it("始めた記録が無ければ / を開く", async () => {
    await cachedSignin();
    const s = setup({ href: GITHUB_RETURN });
    as(await boot(s.deps), "ready");
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/");
  });
});

describe("コネクタの相手の許可のページからの戻り（#3320）", () => {
  const CONNECTOR_RETURN = "https://app.example.com/connectors/return?code=a&state=b";
  const FLOW = JSON.stringify({ connector: "notion", state: "b" });

  it("認可コードを保存してから、「プラグイン」のページへ履歴を置き換え、サインインの戻りとして扱わない", async () => {
    await cachedSignin();
    const s = setup({ href: CONNECTOR_RETURN });
    s.session.set("nd.connector", FLOW);
    let saved: unknown = null;
    vi.mocked(s.deps.history.replaceState).mockImplementation(() => void (saved = JSON.parse(s.session.get("nd.connector")!)));
    as(await boot(s.deps), "ready");
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/me?item=plugins");
    expect(saved).toMatchObject({ returned: { state: "b", code: "a" } });
    expect(s.auth.signinRedirectCallback).not.toHaveBeenCalled();
  });

  it("token を取り直せない間は、読み直して続けられるように URL を保つ", async () => {
    await cachedSignin();
    const s = setup({ href: CONNECTOR_RETURN, refresh: "network" });
    s.session.set("nd.connector", FLOW);
    as(await boot(s.deps), "restore_unavailable");
    expect(s.deps.history.replaceState).not.toHaveBeenCalled();
  });
});

describe("確かめの依頼の通知（#4173）", () => {
  it("サインインが切れているときに押すと、サインインを済ませた後に、通知の指す所へ戻る", async () => {
    const before = setup({ href: `https://app.example.com${MFA_REQUEST_NOTICE.path}` });
    await as(await boot(before.deps), "signin").signin("google");
    const [sent] = before.auth.signinRedirect.mock.calls[0] as [{ state: { returnTo: string } }];
    const after = setup({ href: "https://app.example.com/?code=c&state=s", returnTo: sent.state.returnTo });
    as(await boot(after.deps), "ready");
    expect(after.deps.history.replaceState).toHaveBeenLastCalledWith(null, "", MFA_REQUEST_NOTICE.path);
  });
});

describe("Google につなぐページ（#3955）", () => {
  const PAGE = "/connect/google-workspace?team=team_acme";

  it("サインインしていない人が開くと、サインインを済ませた後に、同じチームのページへ戻る", async () => {
    const before = setup({ href: `https://app.example.com${PAGE}` });
    await as(await boot(before.deps), "signin").signin("google");
    const [sent] = before.auth.signinRedirect.mock.calls[0] as [{ state: { returnTo: string } }];
    const after = setup({ href: "https://app.example.com/?code=c&state=s", returnTo: sent.state.returnTo });
    as(await boot(after.deps), "ready");
    expect(after.deps.history.replaceState).toHaveBeenLastCalledWith(null, "", PAGE);
  });

  it.each([
    ["ログインのあるまま戻った", true, "ready"],
    ["ログインが無くなって戻った", false, "signin"],
  ] as const)("このページから始めて%sときは、認可コードを保存してから、このページへ履歴を置き換える", async (_name, hasLogin, kind) => {
    if (hasLogin) await cachedSignin();
    const s = setup({ href: "https://app.example.com/connectors/return?code=a&state=b" });
    s.session.set("nd.connector", JSON.stringify({ connector: "google_workspace", state: "b", team: "team_acme" }));
    as(await boot(s.deps), kind);
    expect(vi.mocked(s.deps.history.replaceState).mock.calls).toEqual([[null, "", PAGE]]);
    expect(JSON.parse(s.session.get("nd.connector")!)).toMatchObject({ returned: { state: "b", code: "a" } });
  });
});

describe("別のウィンドウで開いた GitHub の戻り（#2568）", () => {
  it.each([
    ["始めた元のタブへ認可コードを渡して閉じる", "b", 1],
    ["始めた記録と合わなければ閉じない", "other", 0],
  ])("%s", async (_label, state, closed) => {
    await cachedSignin();
    const s = setup({ href: "https://app.example.com/github/return?code=a&state=b" });
    const owner = new Map([["nd.github", JSON.stringify({ teamId: "team_acme", state, back: "/me?item=work" })]]);
    const close = vi.fn();
    const opener = { sessionStorage: { getItem: (k: string) => owner.get(k) ?? null, setItem: (k: string, v: string) => void owner.set(k, v), removeItem: (k: string) => void owner.delete(k) } };
    await boot({ ...s.deps, opened: { opener, close } });
    expect(close).toHaveBeenCalledTimes(closed);
    expect(owner.get("nd.github")!.includes('"returned"')).toBe(closed === 1);
  });
});

describe("サインインの戻り", () => {
  it("キャッシュの無い初めてのサインインは、sessions.create の後にだけキャッシュを置き、users.get を読んで ready（条件 76）", async () => {
    const token = tokenOf("jti-new");
    const s = setup({ href: RETURN, returnTo: "/me", token });
    const state = as(await boot(s.deps), "ready");

    expect(s.auth.signinRedirectCallback).toHaveBeenCalledWith(RETURN);
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/me");
    expect(opsOf(s.apiCalls)).toEqual(["sessions.create", "users.get"]);
    // sessions.create を送る時点では端末に何も無く、users.get の時点ではキャッシュがある
    expect(s.apiCalls.map((c) => c.cached)).toEqual([0, 1]);
    expect(s.apiCalls.map((c) => c.authorization)).toEqual([`Bearer ${token}`, `Bearer ${token}`]);
    expect(s.apiCalls[0]!.body).toEqual([{ idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
    await expect(s.loginStore.readSession()).resolves.toMatchObject({ userId: SAMPLE_SELF_ID });
    expect(state.self).toEqual({
      kind: "ok",
      user: { id: SAMPLE_SELF_ID, created_at: SELF["created_at"], display_name: SELF["display_name"], locale: SELF["locale"], time_zone: SELF["time_zone"], color_theme: SELF["color_theme"], conversation_language: SELF["conversation_language"], guide_mode: SELF["guide_mode"], github_signin: true },
    });
    expect(state.idps).toEqual(["google", "github"]);
    expect(await state.api.session()).toMatchObject({ accessToken: token });
    expect(state.api.opened).toEqual({ userId: SAMPLE_SELF_ID, fingerprint: await fingerprintOf("jti-new") });
  });

  // サインインのページ（R1）からサインインし直したときは、サインインのページへ戻さずオーガナイザー（R2）を開く（web-routes.md の「手数の目標」の「サインインから」）
  it.each([[undefined], ["https://evil.example.com/"], ["//evil.example.com"], ["/nowhere"], ["/signin"], ["/signin?x=1"]])(
    "戻す先がルートマップの path でないかサインインのページなら（%s）/ にする",
    async (returnTo) => {
      const s = setup({ href: RETURN, returnTo });
      await boot(s.deps);
      expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/");
    },
  );

  it("戻りの失敗は login_failed で、やり直すと読み直して IdP を選ぶページへ戻る", async () => {
    const s = setup({ href: "https://app.example.com/?code=abc&state=bad", callback: "fail" });
    const state = as(await boot(s.deps), "returning");
    expect(state).toMatchObject({ target: "return:signin", error: "login_failed" });
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/");
    expect(s.apiCalls).toHaveLength(0);
    await state.retry?.();
    expect(s.deps.location.reload).toHaveBeenCalledOnce();
  });

  it.each([
    ["アイテムの 409 state_mismatch（条件 74）", { status: 200, body: [{ ok: false, status: 409, reason: "state_mismatch" }] }],
    ["401", failure("unauthorized")],
    ["503", failure("unavailable")],
    ["通信の失敗", "network" as const],
  ])("sessions.create の %s は、token を捨てて失敗を知らせ、取り直しもサインアウトもしない", async (_label, sessions) => {
    const s = setup({ href: RETURN, sessions });
    const state = as(await boot(s.deps), "signin");
    expect(state.failed).toBe(true);
    expect(opsOf(s.apiCalls)).toEqual(["sessions.create"]);
    expect(s.auth.signinSilent).not.toHaveBeenCalled();
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
    expect(s.auth.removeUser).toHaveBeenCalledOnce();
    await expect(s.loginStore.get(STORE_KEY)).resolves.toBeNull();
    expect(await loginRows()).toBe(0);
    // 捨てた token では、後から確定できない
    await expect(s.loginStore.confirmSignin(SAMPLE_SELF_ID)).rejects.toThrow();
  });

  it("claim を読めない token は、送らずに失敗を知らせる", async () => {
    const s = setup({ href: RETURN, token: "not-a-jwt" });
    expect(as(await boot(s.deps), "signin").failed).toBe(true);
    expect(s.apiCalls).toHaveLength(0);
  });
});

describe("IdP か Cognito が断った戻りと、最初からのやり直し（#1157）", () => {
  const PORT = { apiUrl: CONFIG.api_url } as unknown as SignoutPort;

  it.each([
    ["access_denied", "denied"],
    ["server_error", "other"],
  ] as const)("error=%s の戻りは、サインインのページに理由（%s）を出し、交換も API も送らず、URL から error を消す", async (error, idpError) => {
    const s = setup({ href: `https://app.example.com/?error=${error}&error_description=x&state=xyz` });
    s.deps.signout = () => PORT;
    const state = as(await boot(s.deps), "signin");
    expect(state.idpError).toBe(idpError);
    expect(state.failed).toBeUndefined();
    // 入り直す道として、各社のボタンと、最初からやり直す操作を持つ
    expect(state.idps).toEqual(["google", "github"]);
    expect(state.restart).toBeTypeOf("function");
    expect(s.apiCalls).toHaveLength(0);
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/");
  });

  it("最初からやり直すと、Cognito の /logout へ移り、専用の戻り先（/signed-out）へ戻させる", async () => {
    const s = setup({ href: "https://app.example.com/me" });
    s.deps.signout = () => PORT;
    await as(await boot(s.deps), "signin").restart?.();
    expect(s.deps.location.assign).toHaveBeenCalledWith(
      `${CONFIG.authority}/logout?client_id=${CONFIG.client_id}&logout_uri=${encodeURIComponent("https://app.example.com/signed-out")}`,
    );
  });

  it("サインアウトの途中のフラグがあれば、最初からやり直す操作は何もしない", async () => {
    const s = setup();
    s.deps.signout = () => PORT;
    const state = as(await boot(s.deps), "signin");
    s.flag.on = true;
    await state.restart?.();
    expect(s.deps.location.assign).not.toHaveBeenCalled();
  });

  it("サインアウトの手順の無いダミーでは、最初からやり直す操作を出さない", async () => {
    const s = setup();
    expect(as(await boot(s.deps), "signin").restart).toBeUndefined();
  });
});

describe("初めて見るログインの案内（#720）", () => {
  const firstSignin: ApiReply = { status: 200, body: [{ ok: false, status: 409, reason: "first_signin" }] };

  it("sessions.create が first_signin なら、端末に何も置かずに案内の状態を返し、「新しく始める」で start_new を送って ready", async () => {
    const token = tokenOf("jti-new");
    const s = setup({ href: RETURN, token, sessions: [firstSignin, created] });
    const state = as(await boot(s.deps), "first_signin");
    expect(opsOf(s.apiCalls)).toEqual(["sessions.create"]);
    expect(s.apiCalls[0]!.body).toEqual([{ idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/) }]);
    expect(await loginRows()).toBe(0);

    const next = as(await state.start(), "ready");
    expect(opsOf(s.apiCalls)).toEqual(["sessions.create", "sessions.create", "users.get"]);
    expect(s.apiCalls[1]!.body).toEqual([{ idempotency_key: expect.stringMatching(/^[0-9a-f-]{36}$/), start_new: true }]);
    expect(s.apiCalls[1]!.authorization).toBe(`Bearer ${token}`);
    await expect(s.loginStore.readSession()).resolves.toMatchObject({ userId: SAMPLE_SELF_ID });
    expect(next.self).toMatchObject({ kind: "ok", user: { id: SAMPLE_SELF_ID } });
  });

  it("「別の方法でサインインする」は、利用者を作らず token を捨てて、失敗の知らせの無いサインインのページへ戻す", async () => {
    const s = setup({ href: RETURN, sessions: [firstSignin] });
    const state = as(await boot(s.deps), "first_signin");
    const next = as(await state.back(), "signin");
    expect(next.failed).toBeUndefined();
    expect(opsOf(s.apiCalls)).toEqual(["sessions.create"]);
    expect(s.auth.removeUser).toHaveBeenCalledOnce();
    await expect(s.loginStore.get(STORE_KEY)).resolves.toBeNull();
    expect(await loginRows()).toBe(0);
  });

  it("「新しく始める」の sessions.create が失敗すれば、token を捨てて失敗を知らせるサインインのページへ戻す", async () => {
    const s = setup({ href: RETURN, sessions: [firstSignin, failure("unavailable")] });
    const state = as(await boot(s.deps), "first_signin");
    const next = as(await state.start(), "signin");
    expect(next.failed).toBe(true);
    expect(s.auth.removeUser).toHaveBeenCalledOnce();
    expect(await loginRows()).toBe(0);
  });
});

describe("サインインの成功を受け入れる照合（条件 75）", () => {
  it("フラグがあれば sessions.create を送らず、サインイン済みにしない", async () => {
    const s = setup({ href: RETURN });
    s.flag.on = true;
    const state = as(await boot(s.deps), "signin");
    expect(state.failed).toBeUndefined();
    expect(s.apiCalls).toHaveLength(0);
    expect(await loginRows()).toBe(0);
  });

  it("送っている間にフラグが置かれたら、成功を捨ててキャッシュを置かない", async () => {
    const s = setup({ href: RETURN, inFlight: () => void (s.flag.on = true) });
    as(await boot(s.deps), "signin");
    expect(opsOf(s.apiCalls)).toEqual(["sessions.create"]);
    expect(await loginRows()).toBe(0);
    expect(s.auth.removeUser).toHaveBeenCalledOnce();
  });

  it("送っている間にサインアウトが始まって終わったら（戻りの記録を捨てた後）、成功を捨てる", async () => {
    const s = setup({
      href: RETURN,
      // ほかのタブがフラグを置いたことを知らせた後、サインアウトを終えてフラグを消した
      inFlight: () => {
        for (const onFlag of s.flag.watchers) onFlag();
      },
    });
    as(await boot(s.deps), "signin");
    expect(await loginRows()).toBe(0);
    expect(s.flag.watchers.size).toBe(0);
  });

  it("別のセッションのキャッシュがあれば送らず、そのキャッシュのセッションのままにする", async () => {
    await cachedSignin();
    const s = setup({ href: RETURN });
    const state = as(await boot(s.deps), "ready");
    expect(opsOf(s.apiCalls)).toEqual(["users.get"]);
    expect(state.api.opened.fingerprint).toBe(await fingerprintOf("jti-cached"));
    await expect(s.loginStore.compareSession(await fingerprintOf("jti-cached"))).resolves.toBe("same");
  });

  it("送っている間に別のセッションのキャッシュが置かれたら、成功を捨ててそのキャッシュに従う", async () => {
    const s = setup({ href: RETURN, inFlight: () => cachedSignin() });
    const state = as(await boot(s.deps), "ready");
    expect(opsOf(s.apiCalls)).toEqual(["sessions.create", "users.get"]);
    expect(state.api.opened.fingerprint).toBe(await fingerprintOf("jti-cached"));
    await expect(s.loginStore.compareSession(await fingerprintOf("jti-cached"))).resolves.toBe("same");
  });

  it("同じセッションのキャッシュがあれば、同じサインインの送り直しとして受け入れる", async () => {
    await cachedSignin("jti-new");
    const s = setup({ href: RETURN });
    as(await boot(s.deps), "ready");
    expect(opsOf(s.apiCalls)).toEqual(["sessions.create", "users.get"]);
  });
});

describe("前の版のフロントのキャッシュ（条件 44）", () => {
  it("sessionStorage のキャッシュは読まずに消し、IdP を選ぶページを返す", async () => {
    const s = setup();
    s.session.set(OLD_KEY, stored(tokenOf("jti-old")));
    as(await boot(s.deps), "signin");
    expect(s.session.has(OLD_KEY)).toBe(false);
    expect(s.sessionStorage.getItem).not.toHaveBeenCalled();
    expect(s.apiCalls).toHaveLength(0);
  });

  it("形の版が古い IndexedDB のキャッシュは読まずに消し、IdP を選ぶページを返す", async () => {
    await cachedSignin();
    const db = await openDb();
    const row = (await db.get("login", "login"))!;
    await db.put("login", { ...row, form_version: LOGIN_FORM_VERSION - 1 });
    db.close();
    const s = setup();
    as(await boot(s.deps), "signin");
    expect(s.auth.signinSilent).not.toHaveBeenCalled();
    expect(s.apiCalls).toHaveLength(0);
    expect(await loginRows()).toBe(0);
  });
});

describe("キャッシュからの起動", () => {
  beforeEach(() => cachedSignin());

  it("refresh token で token を取り直し、sessions.create を送らずに users.get を読む", async () => {
    const s = setup({ href: "https://app.example.com/me" });
    const state = as(await boot(s.deps), "ready");
    expect(s.auth.signinSilent).toHaveBeenCalledOnce();
    expect(opsOf(s.apiCalls)).toEqual(["users.get"]);
    expect(await state.api.session()).toMatchObject({ userId: SAMPLE_SELF_ID, fingerprint: await fingerprintOf("jti-cached") });
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
  });

  it("Cognito が invalid_grant で拒んだら、キャッシュを消して IdP を選ぶページを返す", async () => {
    const s = setup({ refresh: "invalid_grant" });
    as(await boot(s.deps), "signin");
    expect(await loginRows()).toBe(0);
    expect(s.apiCalls).toHaveLength(0);
  });

  it("取り直しの一時の失敗では、キャッシュを残し、token の無いまま端末の持ち主のセッションで始める", async () => {
    const s = setup({ refresh: "network" });
    const state = as(await boot(s.deps), "ready");
    expect(state.self).toEqual({ kind: "error", reason: SELF_OFFLINE });
    expect(state.api.opened).toEqual({ userId: SAMPLE_SELF_ID, fingerprint: await fingerprintOf("jti-cached") });
    expect(await loginRows()).toBe(1);
    expect(s.apiCalls).toHaveLength(0);
    // つながらない間は送らず、つながったら取り直した token で送る
    await expect(state.api.session()).rejects.toBeInstanceOf(SessionUnavailableError);
    s.refreshWith(undefined);
    expect(await state.api.session()).toMatchObject({ accessToken: tokenOf("jti-cached", 2), ...state.api.opened });
  });

  it("token の期限が切れたら、送る前に 1 回だけ取り直す", async () => {
    const s = setup();
    const { api } = as(await boot(s.deps), "ready");
    s.auth.signinSilent.mockClear();
    s.auth.getUser.mockResolvedValueOnce({ expired: true, access_token: tokenOf("jti-cached") } as unknown as User);
    expect(await api.session()).toMatchObject(api.opened);
    expect(s.auth.signinSilent).toHaveBeenCalledOnce();
  });

  it("開いている間に refresh token が拒まれたら、キャッシュを消して読み直す", async () => {
    const s = setup();
    const { api } = as(await boot(s.deps), "ready");
    s.refreshWith("invalid_grant");
    s.auth.getUser.mockResolvedValueOnce(null);
    expect(await api.session()).toBeNull();
    expect(await loginRows()).toBe(0);
    expect(s.deps.location.reload).toHaveBeenCalledOnce();
  });

  // 現状固定（#3234）: ここから 5 件の期待値の根拠は今の出力である
  it("期限によらない取り直しは、取り直せたかを返し、並んで頼まれたら 1 回にまとめる", async () => {
    const s = setup();
    const { api } = as(await boot(s.deps), "ready");
    s.auth.signinSilent.mockClear();
    expect(await Promise.all([api.refresh(), api.refresh()])).toEqual([true, true]);
    expect(s.auth.signinSilent).toHaveBeenCalledOnce();
    await s.loginStore.deleteLoginRow((await s.loginStore.readFingerprintTag())!);
    expect(await api.refresh()).toBe(false);
    expect(s.auth.signinSilent).toHaveBeenCalledOnce();
  });

  it("送る前の取り直しの失敗の間にフラグが置かれたら、投げずに null を返す", async () => {
    const s = setup();
    const { api } = as(await boot(s.deps), "ready");
    s.auth.getUser.mockResolvedValueOnce(null);
    s.auth.signinSilent.mockImplementationOnce(async () => {
      s.flag.on = true;
      throw new TypeError("offline");
    });
    expect(await api.session()).toBeNull();
    expect(s.deps.location.reload).not.toHaveBeenCalled();
  });

  it("refresh token を読めないキャッシュは、消して IdP を選ぶページを返す", async () => {
    const s = setup();
    s.auth.getUser.mockResolvedValueOnce(null);
    as(await boot(s.deps), "signin");
    expect(await loginRows()).toBe(0);
    expect(s.auth.signinSilent).not.toHaveBeenCalled();
  });

  it("取り直した token を読めなければ、IdP を選ぶページを返す", async () => {
    const s = setup();
    const readUser = s.auth.getUser.getMockImplementation()!;
    s.auth.getUser.mockImplementationOnce(readUser).mockResolvedValueOnce(null);
    as(await boot(s.deps), "signin");
    expect(s.apiCalls).toHaveLength(0);
  });

  it("利用者を読む間にキャッシュが消えたら、どのセッションとも一致しない持ち主で始め、設定の通知の公開鍵を渡す", async () => {
    const s = setup({ config: { ...CONFIG, web_push_public_key: PUSH_KEY } });
    const send = s.deps.fetch;
    s.deps.fetch = async (input, init) => {
      const reply = await send(input, init);
      if (String(input).includes("users")) await s.loginStore.deleteLoginRow((await s.loginStore.readFingerprintTag())!);
      return reply;
    };
    const state = as(await boot(s.deps), "ready");
    expect(state.api.opened).toEqual({ userId: "", fingerprint: "" });
    expect(state.webPushPublicKey).toBe(PUSH_KEY);
  });

  it("取り直しの間にフラグが置かれたら、結果を捨てて IdP を選ぶページを返す", async () => {
    const s = setup();
    s.auth.signinSilent.mockImplementation(async () => {
      await s.loginStore.set(STORE_KEY, stored(tokenOf("jti-cached", 2)));
      s.flag.on = true;
      return null;
    });
    as(await boot(s.deps), "signin");
    expect(s.apiCalls).toHaveLength(0);
  });

  it("users.get が 401 なら、キャッシュを消して IdP を選ぶページを返し、送り直しを繰り返さない", async () => {
    const s = setup({ users: failure("unauthorized") });
    expect(as(await boot(s.deps), "signin").failed).toBe(true);
    expect(await loginRows()).toBe(0);
    expect(s.apiCalls).toHaveLength(1);
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
  });

  it("users.get のほかの失敗は理由のコードを持つ ready で、キャッシュは残す", async () => {
    const s = setup({ users: failure("unavailable") });
    expect(as(await boot(s.deps), "ready").self).toEqual({ kind: "error", reason: "unavailable" });
    expect(await loginRows()).toBe(1);
  });
});

describe("サインインのやり直し（relogin）", () => {
  it("このタブのセッションのキャッシュを消してから、認可の頁へ移る", async () => {
    await cachedSignin();
    const s = setup({ href: "https://app.example.com/me" });
    await as(await boot(s.deps), "ready").relogin();
    expect(await loginRows()).toBe(0);
    expect(s.auth.signinRedirect).toHaveBeenCalledWith({ state: { returnTo: "/me" } });
  });

  it("R1 で IdP を選んだときは、identity_provider を渡す", async () => {
    await cachedSignin();
    const s = setup();
    await as(await boot(s.deps), "ready").relogin("google");
    expect(s.auth.signinRedirect).toHaveBeenCalledWith({ state: { returnTo: "/" }, extraQueryParams: { identity_provider: "Google" } });
  });

  it("別のタブが別のセッションでサインインし直していれば、そのキャッシュに触れず読み直す", async () => {
    await cachedSignin();
    const s = setup();
    const state = as(await boot(s.deps), "ready");
    const db = await openDb();
    await db.delete("login", "login");
    db.close();
    await cachedSignin("jti-other");
    await state.relogin();
    expect(await loginRows()).toBe(1);
    expect(s.deps.location.reload).toHaveBeenCalledOnce();
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
  });

  it("フラグがあれば、キャッシュに触れず、認可の頁へも移らない", async () => {
    await cachedSignin();
    const s = setup();
    const state = as(await boot(s.deps), "ready");
    s.flag.on = true;
    await state.relogin();
    expect(await loginRows()).toBe(1);
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
  });

  it("認可の頁へ移る途中は、セッションを読まれても重ねて求められても読み直さず、移れなければ途中でなくなる", async () => {
    await cachedSignin();
    const s = setup();
    const state = as(await boot(s.deps), "ready");
    let fail = (_error: Error) => {};
    s.auth.signinRedirect.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => void (fail = reject)));
    expect(state.api.leaving?.()).toBe(false);
    const moving = state.relogin("google");
    await vi.waitFor(() => expect(s.auth.signinRedirect).toHaveBeenCalledOnce());
    expect(state.api.leaving?.()).toBe(true);
    expect(await state.api.session()).toBeNull();
    await state.relogin();
    expect(s.auth.signinRedirect).toHaveBeenCalledOnce();
    expect(s.deps.location.reload).not.toHaveBeenCalled();
    fail(new Error("移れない"));
    await expect(moving).rejects.toThrow("移れない");
    expect(state.api.leaving?.()).toBe(false);
  });
});

const authOf = (getUser: () => Promise<unknown>) => ({ getUser }) as unknown as AuthClient;

describe("apiSessionOf", () => {
  afterEach(() => vi.useRealTimers());

  it("期限内の利用者の token と、渡した API の利用者 ID と、sub と origin_jti から作った指紋を返す", async () => {
    const token = jwt({ sub: "sub-1", origin_jti: "jti-1" });
    const session = apiSessionOf(authOf(async () => ({ access_token: token, expired: false })), "usr-example");
    expect(await session()).toEqual({
      accessToken: token,
      userId: "usr-example",
      fingerprint: await sessionFingerprint("sub-1", "jti-1"),
    });
  });

  it("呼ぶたびに getUser を読み直す", async () => {
    const users = [jwt({ sub: "sub-1", origin_jti: "jti-1" }), jwt({ sub: "sub-2", origin_jti: "jti-2" })];
    const session = apiSessionOf(authOf(async () => ({ access_token: users.shift(), expired: false })), "usr-example");
    expect((await session())?.fingerprint).toBe(await sessionFingerprint("sub-1", "jti-1"));
    expect((await session())?.fingerprint).toBe(await sessionFingerprint("sub-2", "jti-2"));
  });

  it("期限ちょうどの token は期限切れとして null を返す", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-01-02T03:04:05.000Z"));
    const user = new User({
      access_token: jwt({ sub: "sub-1", origin_jti: "jti-1" }),
      token_type: "Bearer",
      profile: { sub: "sub-1", iss: "https://acme-test.auth.example.com", aud: "example-app-client", exp: 0, iat: 0 },
      expires_at: Math.floor(Date.now() / 1000),
    });
    expect(await apiSessionOf(authOf(async () => user), "usr-example")()).toBeNull();
  });

  it.each([
    ["利用者が無い", null],
    ["期限切れ", { access_token: jwt({ sub: "sub-1", origin_jti: "jti-1" }), expired: true }],
    ["claim を読めない", { access_token: "not-a-jwt", expired: false }],
    ["origin_jti が無い", { access_token: jwt({ sub: "sub-1" }), expired: false }],
    ["access token の無いキャッシュの値", { refresh_token: "refresh-example" }],
  ])("%s なら null を返す", async (_label, user) => {
    expect(await apiSessionOf(authOf(async () => user), "usr-example")()).toBeNull();
  });
});

// #4 のフロントのサインアウト。途中のフラグは、どの経路で開いても、サインインと利用者のデータを出す前に読む
describe("サインアウトの途中のフラグと専用の戻り先", () => {
  const PORT = { apiUrl: CONFIG.api_url } as unknown as SignoutPort;
  const withPort = (s: ReturnType<typeof setup>) => {
    const signout = vi.fn((_config: unknown) => PORT);
    s.deps.signout = signout;
    return signout;
  };

  it.each(["https://app.example.com/", RETURN, "https://app.example.com/me"])("フラグがあれば %s でも、利用者のデータを読まずに手順へ渡す", async (href) => {
    const s = setup({ href });
    const signout = withPort(s);
    await cachedSignin();
    s.flag.on = true;
    const state = as(await boot(s.deps), "signing_out");
    expect(state.port).toBe(PORT);
    expect(state.idps).toEqual(CONFIG.idps);
    expect(signout).toHaveBeenCalledWith(CONFIG);
    expect(s.apiCalls).toHaveLength(0);
    expect(s.auth.signinSilent).not.toHaveBeenCalled();
    expect(s.auth.signinRedirectCallback).not.toHaveBeenCalled();
    // 手順が終わるまで、サインインの流れは始めない
    await state.signin("google");
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
  });

  it("/signed-out は、フラグが無くても手順へ渡す（完了の照合とサインインのページ）", async () => {
    const s = setup({ href: "https://app.example.com/signed-out?error=login_required&state=b" });
    withPort(s);
    const state = as(await boot(s.deps), "signing_out");
    expect(s.deps.history.replaceState).not.toHaveBeenCalled();
    s.flag.on = false;
    await state.signin("github");
    expect(s.auth.signinRedirect).toHaveBeenCalledWith(expect.objectContaining({ extraQueryParams: { identity_provider: "github" } }));
  });

  // Google は断ったアカウントを覚え、指定が無いと選択のフロントを出さずに同じ断りのフロントへ送る（#1157）
  it("/signed-out から Google を選ぶと、アカウントを選ばせる prompt を付け、ふつうのサインインでは付けない", async () => {
    const returned = setup({ href: "https://app.example.com/signed-out" });
    withPort(returned);
    await as(await boot(returned.deps), "signing_out").signin("google");
    expect(returned.auth.signinRedirect).toHaveBeenCalledWith(
      expect.objectContaining({ prompt: "select_account", extraQueryParams: { identity_provider: "Google" } }),
    );

    const usual = setup();
    withPort(usual);
    await as(await boot(usual.deps), "signin").signin("google");
    expect(usual.auth.signinRedirect).toHaveBeenCalledWith(expect.not.objectContaining({ prompt: expect.anything() }));
  });

  it("サインインの後の ready は、R14 のサインアウトと今のログインの外しに使う部品を持つ", async () => {
    const s = setup({ href: RETURN });
    withPort(s);
    expect(as(await boot(s.deps), "ready").signout).toBe(PORT);
  });
});

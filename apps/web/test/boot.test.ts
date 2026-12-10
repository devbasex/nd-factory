import { User } from "oidc-client-ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiSessionOf, type AuthClient, boot, type BootDeps, REAUTH_KEY } from "../src/app/boot.ts";
import { sessionFingerprint } from "../src/offline/login-store.ts";

const CONFIG = {
  api_url: "https://api.example.com",
  authority: "https://acme-test.auth.example.com",
  client_id: "example-app-client",
  login_ready: true,
  idps: ["google", "github"],
};
const ROW = { id: "sub-1", created_at: "2026-01-02T03:04:05.000Z" };

type ApiReply = { status: number; body?: unknown };

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

function setup(opts: {
  config?: unknown;
  configStatus?: number;
  href?: string;
  user?: { access_token: string; expired?: boolean } | null;
  callback?: "ok" | "fail";
  returnTo?: unknown;
  api?: ApiReply[];
  storage?: ReturnType<typeof memoryStorage>;
}) {
  const apiReplies = [...(opts.api ?? [{ status: 200, body: [{ status: "ok", item: ROW }] }])];
  const apiCalls: string[] = [];
  const fetchFn = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === "/config.json") {
      return new Response(JSON.stringify(opts.config ?? CONFIG), { status: opts.configStatus ?? 200 });
    }
    apiCalls.push(url);
    const r = apiReplies.shift() ?? { status: 500 };
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  });
  const auth = {
    getUser: vi.fn(async () => (opts.user === undefined ? null : opts.user)),
    signinRedirect: vi.fn(async (_args?: unknown) => {}),
    signinRedirectCallback: vi.fn(async () => {
      if (opts.callback === "fail") throw new Error("state mismatch");
      return { access_token: "tok-from-callback", expired: false, state: { returnTo: opts.returnTo } };
    }),
    removeUser: vi.fn(async () => {}),
  };
  const storage = opts.storage ?? memoryStorage();
  const deps: BootDeps = {
    fetch: fetchFn as unknown as typeof fetch,
    location: { href: opts.href ?? "https://app.example.com/", reload: vi.fn() },
    history: { replaceState: vi.fn() },
    sessionStorage: storage,
    createAuth: vi.fn(() => auth as unknown as AuthClient),
  };
  return { deps, auth, apiCalls, storage };
}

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

describe("boot", () => {
  it("token があれば利用者を 1 回読んで ready", async () => {
    const s = setup({ user: { access_token: "tok", expired: false } });
    const state = await boot(s.deps);
    expect(state).toMatchObject({ kind: "ready", self: { kind: "ok", user: ROW } });
    expect(s.apiCalls).toEqual(["https://api.example.com/v1/users"]);
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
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

  it.each([[null], [{ access_token: "old", expired: true }]])("token が無いか期限切れ（%o）なら認可の頁へ送る", async (user) => {
    const s = setup({ user, href: "https://app.example.com/p/prj_1?x=1" });
    expect(await boot(s.deps)).toMatchObject({ kind: "signin" });
    expect(s.auth.signinRedirect).toHaveBeenCalledWith({ state: { returnTo: "/p/prj_1?x=1" } });
    expect(s.apiCalls).toHaveLength(0);
  });

  it("サインインの戻りを処理して、前に開いていた画面の path へ履歴を置き換える", async () => {
    const href = "https://app.example.com/?code=abc&state=xyz";
    const s = setup({ href, returnTo: "/me" });
    expect(await boot(s.deps)).toMatchObject({ kind: "ready" });
    expect(s.auth.signinRedirectCallback).toHaveBeenCalledWith(href);
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/me");
    expect(s.auth.getUser).not.toHaveBeenCalled();
    expect(s.apiCalls).toHaveLength(1);
  });

  // サインインの画面（R1）からサインインし直したときは、サインインの画面へ戻さずオーガナイザー（R2）を開く（screens.md の手数の目標の「サインインから」）
  it.each([[undefined], ["https://evil.example.com/"], ["//evil.example.com"], ["/nowhere"], ["/signin"], ["/signin?x=1"]])(
    "戻す先が画面マップの path でないかサインインの画面なら（%s）/ にする",
    async (returnTo) => {
      const s = setup({ href: "https://app.example.com/?code=abc&state=xyz", returnTo });
      await boot(s.deps);
      expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/");
    },
  );

  it("戻りの失敗は login_failed で、やり直すとログインへ送り直す", async () => {
    const s = setup({ href: "https://app.example.com/?code=abc&state=bad", callback: "fail" });
    const state = await boot(s.deps);
    expect(state).toMatchObject({ kind: "returning", target: "return:signin", error: "login_failed" });
    expect(s.deps.history.replaceState).toHaveBeenCalledWith(null, "", "/");
    expect(s.apiCalls).toHaveLength(0);
    if (state.kind !== "returning") throw new Error("returning でない");
    await state.retry?.();
    expect(s.auth.signinRedirect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["/me/logins/return?code=a&state=b", "return:link"],
    ["/signed-out?code=a&state=b", "return:signout"],
  ])("%s は URL を保ったまま専用の処理へ渡す", async (path, target) => {
    const s = setup({ href: `https://app.example.com${path}` });
    expect(await boot(s.deps)).toEqual({ kind: "returning", target });
    expect(s.auth.signinRedirectCallback).not.toHaveBeenCalled();
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
    expect(s.deps.history.replaceState).not.toHaveBeenCalled();
  });

  it("401 なら token を捨てて 1 回だけログインへ送り直す", async () => {
    const s = setup({ user: { access_token: "tok" }, api: [{ status: 401 }] });
    expect(await boot(s.deps)).toMatchObject({ kind: "signin" });
    expect(s.auth.removeUser).toHaveBeenCalledTimes(1);
    expect(s.auth.signinRedirect).toHaveBeenCalledTimes(1);
    expect(s.storage.getItem(REAUTH_KEY)).not.toBeNull();
  });

  it("送り直した後にまた 401 なら送り直しを繰り返さず、やり直しで送り直せる", async () => {
    const storage = memoryStorage();
    storage.setItem(REAUTH_KEY, "1");
    const s = setup({ user: { access_token: "tok" }, api: [{ status: 401 }], storage });
    const state = await boot(s.deps);
    expect(state).toMatchObject({ kind: "ready", self: { kind: "unauthorized" } });
    expect(s.auth.signinRedirect).not.toHaveBeenCalled();
    if (state.kind !== "ready") throw new Error("ready でない");
    await state.relogin();
    expect(storage.getItem(REAUTH_KEY)).toBeNull();
    expect(s.auth.removeUser).toHaveBeenCalledTimes(1);
    expect(s.auth.signinRedirect).toHaveBeenCalledTimes(1);
  });

  it("読めたら送り直しの印を消す", async () => {
    const storage = memoryStorage();
    storage.setItem(REAUTH_KEY, "1");
    await boot(setup({ user: { access_token: "tok" }, storage }).deps);
    expect(storage.getItem(REAUTH_KEY)).toBeNull();
  });

  it("ほかの失敗は理由のコードを持つ ready で、呼び出しは 1 回だけ", async () => {
    const s = setup({ user: { access_token: "tok" }, api: [{ status: 503, body: { reason: "store_unavailable" } }] });
    expect(await boot(s.deps)).toMatchObject({ kind: "ready", self: { kind: "error", reason: "store_unavailable" } });
    expect(s.apiCalls).toHaveLength(1);
  });
});

// 署名の無い作り物の access token。apiSessionOf は claim を読むだけで署名を検証しない
function jwt(claims: Record<string, unknown>): string {
  const part = (v: unknown) => btoa(JSON.stringify(v)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

const authOf = (getUser: () => Promise<unknown>) => ({ getUser }) as unknown as AuthClient;

describe("apiSessionOf", () => {
  afterEach(() => vi.useRealTimers());

  it("期限内の利用者の token と、sub と origin_jti から作った指紋を返す", async () => {
    const token = jwt({ sub: "sub-1", origin_jti: "jti-1" });
    const session = apiSessionOf(authOf(async () => ({ access_token: token, expired: false })));
    expect(await session()).toEqual({
      accessToken: token,
      userId: "sub-1",
      fingerprint: await sessionFingerprint("sub-1", "jti-1"),
    });
  });

  it("呼ぶたびに getUser を読み直す", async () => {
    const users = [jwt({ sub: "sub-1", origin_jti: "jti-1" }), jwt({ sub: "sub-2", origin_jti: "jti-2" })];
    const session = apiSessionOf(authOf(async () => ({ access_token: users.shift(), expired: false })));
    expect((await session())?.userId).toBe("sub-1");
    expect((await session())?.userId).toBe("sub-2");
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
    expect(await apiSessionOf(authOf(async () => user))()).toBeNull();
  });

  it.each([
    ["利用者が無い", null],
    ["期限切れ", { access_token: jwt({ sub: "sub-1", origin_jti: "jti-1" }), expired: true }],
    ["claim を読めない", { access_token: "not-a-jwt", expired: false }],
    ["origin_jti が無い", { access_token: jwt({ sub: "sub-1" }), expired: false }],
  ])("%s なら null を返す", async (_label, user) => {
    expect(await apiSessionOf(authOf(async () => user))()).toBeNull();
  });
});

describe("ready の API の出所", () => {
  it("設定の api_url と、画面を開いたセッションと、呼ぶたびに読み直すセッションを返す", async () => {
    const token = jwt({ sub: "sub-1", origin_jti: "jti-1" });
    const s = setup({ user: { access_token: token, expired: false } });
    const state = await boot(s.deps);
    if (state.kind !== "ready") throw new Error("ready でない");
    const opened = { userId: "sub-1", fingerprint: await sessionFingerprint("sub-1", "jti-1") };
    expect(state.api.baseUrl).toBe(CONFIG.api_url);
    expect(state.api.opened).toEqual(opened);
    expect(await state.api.session()).toEqual({ accessToken: token, ...opened });

    // 画面を開いた後に別の利用者へ替わっても、画面を開いたセッションは替わらない
    const other = jwt({ sub: "sub-2", origin_jti: "jti-2" });
    s.auth.getUser.mockResolvedValue({ access_token: other, expired: false });
    expect(await state.api.session()).toMatchObject({ accessToken: other, userId: "sub-2" });
    expect(state.api.opened).toEqual(opened);
  });

  it("サインインの戻りでは、戻りで受けた token のセッションを画面を開いたセッションにする", async () => {
    const s = setup({ href: "https://app.example.com/?code=abc&state=xyz", returnTo: "/me" });
    const token = jwt({ sub: "sub-3", origin_jti: "jti-3" });
    s.auth.signinRedirectCallback.mockResolvedValue({ access_token: token, expired: false, state: { returnTo: "/me" } });
    const state = await boot(s.deps);
    if (state.kind !== "ready") throw new Error("ready でない");
    expect(state.api.opened).toEqual({ userId: "sub-3", fingerprint: await sessionFingerprint("sub-3", "jti-3") });
  });

  it("claim を読めない token では、画面を開いたセッションをどのセッションとも一致しない値にする", async () => {
    const state = await boot(setup({ user: { access_token: "tok", expired: false } }).deps);
    if (state.kind !== "ready") throw new Error("ready でない");
    expect(state.api.opened).toEqual({ userId: "", fingerprint: "" });
    expect(await state.api.session()).toBeNull();
  });
});

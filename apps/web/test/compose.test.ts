// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { ErrorResponse, type UserManager, WebStorageStateStore } from "oidc-client-ts";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { composeApp, DEVICE_WAIT_MS, SIGNOUT_CHANNEL, senderFor, senderWithin, signoutPortOf, type SignoutPortDeps, watchSignedOut } from "../src/app/compose.ts";
import { LOCALE_KEY } from "../src/i18n/locales.ts";
import { PANEL_LAYOUT_KEY } from "../src/screens/frame/kept-layout.ts";
import { TERMINAL_RECORD_KEY } from "../src/screens/local/terminal-record.ts";
import { SIGNOUT_FLAG_KEY, UNLINK_FLAG_KEY } from "../src/offline/signout-flag.ts";
import { keepUnopened, takeUnopened } from "../src/sw/notice-presses.ts";
import type { ApiSession } from "../src/offline/api-transport.ts";
import { createConnectivity } from "../src/offline/connectivity.ts";
import { type DeviceDb, openDeviceDb } from "../src/offline/db.ts";
import { createUnconfirmedStore, type DirectRecords } from "../src/screens/shared/write.ts";

afterEach(() => vi.unstubAllEnvs());

// jsdom は Web Locks を持たない。ここでは照合と送信の結果だけを見るので、錠を取らずに中身を呼ぶ。
// 錠の排他は node の環境のテスト（offline/transport.test.ts）が見る
beforeAll(() => {
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, ...rest: unknown[]) => (rest.at(-1) as () => Promise<unknown>)() },
  });
});
afterAll(() => {
  Reflect.deleteProperty(navigator, "locks");
});

describe("createConnectivity", () => {
  it("online と offline のイベントで値と購読者が変わり、解除の後は呼ばれない", () => {
    let online = true;
    const target = new EventTarget();
    const win = Object.assign(target, { navigator: { get onLine() {
      return online;
    } } }) as unknown as Window;
    const connectivity = createConnectivity(win);
    const seen: boolean[] = [];
    const stop = connectivity.subscribe(() => seen.push(connectivity.online()));
    online = false;
    target.dispatchEvent(new Event("offline"));
    online = true;
    target.dispatchEvent(new Event("online"));
    stop();
    target.dispatchEvent(new Event("offline"));
    expect(seen).toEqual([false, true]);
  });
});

describe("composeApp", () => {
  it("端末に残した言語を、ブラウザーの言語より先に起動の言語にし、残す口は同じ場所へ書く（条件 81）", async () => {
    try {
      window.localStorage.setItem(LOCALE_KEY, "en");
      const languages = vi.spyOn(window.navigator, "languages", "get").mockReturnValue(["ja-JP"]);
      const deps = await composeApp({ window });
      expect(deps.i18n.locale).toBe("en");
      deps.saveLocale?.("ja");
      expect(window.localStorage.getItem(LOCALE_KEY)).toBe("ja");
      languages.mockRestore();
    } finally {
      window.localStorage.removeItem(LOCALE_KEY);
    }
  });

  it("本番の mode ではダミーを読まず、端末のデータの持ち主が違えば開かない", async () => {
    const deps = await composeApp({ window });
    const api = { baseUrl: "https://api.example.com", session: async () => null, opened: OPENED, refresh: async () => true };
    // 帯で「サインインし直す」を示せるよう、持ち主が違うという理由を持って開けない
    await expect(deps.offlineData!.open(api)).rejects.toMatchObject({ name: "DeviceUnavailable", problem: "owner" });
    expect(document.documentElement.dataset["nd"]).toBeUndefined();
  });

  it("本番の mode のつなぐ入口は、フロントを開いたセッションの token で login_links.create を送る", async () => {
    const deps = await composeApp({ window });
    const fetch = vi
      .spyOn(window, "fetch")
      .mockResolvedValue(Response.json([{ ok: false, status: 409, reason: "link_invalid" }]));
    const link = deps.linkLoginOf!({ baseUrl: "https://api.example.com", session: async () => OPENED_SESSION, opened: OPENED, refresh: async () => true });
    expect(await link.start("github")).toBe("unavailable");
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.example.com/v1/login_links/create");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-opened");
    fetch.mockRestore();
  });

  it("本番の mode の送信の口は、フロントを開いたセッションの token で大域の fetch へ送る", async () => {
    const deps = await composeApp({ window });
    const fetch = vi.spyOn(window, "fetch").mockResolvedValue(Response.json([{ ok: true, item: { waiting: 1, stopped: 0 } }]));
    const send = deps.sender({ baseUrl: "https://api.example.com", session: async () => OPENED_SESSION, opened: OPENED, refresh: async () => true });
    expect(await send({ name: "waiting_counts.get", items: [{}] })).toMatchObject({ kind: "response", status: 200, owner: OPENED });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.example.com/v1/waiting_counts/get");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-opened");
    fetch.mockRestore();
  });

  it("本番の mode の送信の口は、セッションが無ければ fetch を呼ばずに送らない", async () => {
    const deps = await composeApp({ window });
    const fetch = vi.spyOn(window, "fetch");
    const send = deps.sender({ baseUrl: "https://api.example.com", session: async () => null, opened: OPENED, refresh: async () => true });
    expect(await send({ name: "waiting_counts.get", items: [{}] })).toEqual({ kind: "aborted", reason: "session" });
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });

  // ログインのキャッシュは暗号化した IndexedDB に置き、sessionStorage へ token を置かない（#4 の受け入れ条件 43・44）
  it("本番の mode の認証は、利用者の値を暗号化したログインのキャッシュに置き、確定の前は端末に何も書かない", async () => {
    window.sessionStorage.clear();
    const deps = await composeApp({ window });
    const { settings } = deps.createAuth({
      api_url: "https://api.example.com",
      authority: "https://acme-test.auth.example.com",
      client_id: "example-app-client",
      login_ready: true,
      idps: ["google"],
    }) as unknown as UserManager;
    expect(settings.userStore).toBe(deps.loginStore);
    expect(settings.userStore).not.toBeInstanceOf(WebStorageStateStore);
    // 認可の途中の state は、今のまま sessionStorage に置く
    expect(settings.stateStore).toBeInstanceOf(WebStorageStateStore);

    await settings.userStore.set("user:example", JSON.stringify({ access_token: "token-example", refresh_token: "refresh-example" }));
    expect(window.sessionStorage.length).toBe(0);
    const db = await openDeviceDb({ onClosed: () => {} });
    expect(await db.count("login")).toBe(0);
    db.close();
    await settings.userStore.remove("user:example");
  });
});

const OPENED = { userId: "example-user-sub", fingerprint: "fp-opened" };
const OPENED_SESSION: ApiSession = { accessToken: "token-opened", ...OPENED };
const OTHER_SESSION: ApiSession = { accessToken: "token-other", userId: "example-other-sub", fingerprint: "fp-other" };
const COUNTS = { name: "waiting_counts.get", items: [{}] };

function apiFetch() {
  return vi.fn<typeof fetch>(async () => Response.json([{ ok: true, item: { waiting: 1, stopped: 0 } }]));
}

const authOf = (fetch: ReturnType<typeof apiFetch>, at = 0) => new Headers(fetch.mock.calls[at]?.[1]?.headers).get("authorization");

describe("端末のデータを開いた本番の送信の口", () => {
  it("確定したサインインの持ち主で開き、確認待ちの数を端末の照合を通して送る", async () => {
    const deps = await composeApp({ window });
    const jwt = `e30.${btoa(JSON.stringify({ sub: "sub-1", origin_jti: "jti-1", auth_time: Math.floor(Date.now() / 1000) }))}.sig`;
    const { settings } = deps.createAuth({
      api_url: "https://api.example.com",
      authority: "https://acme-test.auth.example.com",
      client_id: "example-app-client",
      login_ready: true,
      idps: ["google"],
    }) as unknown as UserManager;
    await settings.userStore.set("user:example", JSON.stringify({ access_token: jwt, refresh_token: "refresh-example", profile: { sub: "sub-1" } }));
    await deps.loginStore.confirmSignin(OPENED.userId);
    const { fingerprint } = (await deps.loginStore.readSession())!;
    const opened = { userId: OPENED.userId, fingerprint: fingerprint! };
    const api = { baseUrl: "https://api.example.com", session: async () => ({ accessToken: jwt, ...opened }), opened, refresh: async () => true };
    const fetch = vi.spyOn(window, "fetch").mockResolvedValue(Response.json([{ ok: true, item: { waiting: 1, stopped: 0 } }]));
    const view = await deps.offlineData!.open(api);
    expect(await deps.sender(api)(COUNTS)).toMatchObject({ kind: "response", status: 200, owner: opened });
    // 前に何も送っていなければ、初めての書き込みの前に照合できない間の確認を出さない
    const records = view.screen.records as DirectRecords;
    expect(records).toBeDefined();
    const store = createUnconfirmedStore({ records, blind: window.localStorage, locks: navigator.locks, wallNow: () => Date.now() });
    expect(store.blinded()).toBe(false);
    fetch.mockRestore();
  });
});

// 開いている途中と、ほかのタブがサインインのロックを持つ間は、待つ時間に上限を置き、端末のデータを使わずに送る（#688）
describe("senderWithin", () => {
  afterEach(() => vi.useRealTimers());
  const call = { name: "waiting_counts.get", items: [{}] } as never;
  const reply = (by: string) => ({ kind: "network", owner: { userId: by, fingerprint: by } }) as never;

  it("開き終えなければ上限まで待って端末のデータを使わない口で送り、開き終えた後の送信は開き直さずに端末のデータを使う", async () => {
    vi.useFakeTimers();
    let finish!: (device: { send: () => Promise<never> }) => void;
    // ほかのタブがサインインのロックを持つ間、開く処理は終わらない
    const opening = new Promise<{ send: () => Promise<never> }>((resolve) => (finish = resolve));
    const opened = vi.fn(() => opening);
    const device = vi.fn(async () => reply("device"));
    const fallback = vi.fn(async () => reply("no-device"));
    const send = senderWithin(opened, fallback, globalThis as never);

    const first = send(call);
    await vi.advanceTimersByTimeAsync(DEVICE_WAIT_MS - 1);
    expect(fallback).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await first).toEqual(reply("no-device"));
    expect(fallback).toHaveBeenCalledTimes(1);

    // ロックが空いて開き終えると、次の送信から端末のデータの口で送る
    finish({ send: device });
    expect(await send(call)).toEqual(reply("device"));
    expect(device).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(DEVICE_WAIT_MS).toBeLessThanOrEqual(5_000);
  });
});

describe("senderFor", () => {
  const base = { baseUrl: "https://api.example.invalid", opened: OPENED };

  describe("ログインの切り替えの後で、端末のデータベースを開けないとき", () => {
    function noDevice(over: { flagged?: boolean; memory?: ApiSession | null }) {
      const fetch = apiFetch();
      const memory = over.memory === undefined ? OPENED_SESSION : over.memory;
      const send = senderFor("no-device", { ...base, fetch, session: async () => memory, flagged: () => over.flagged ?? false });
      return { fetch, send };
    }

    it("フラグが無く、メモリのセッションがフロントを開いたセッションと同じなら、その token で送る", async () => {
      const { fetch, send } = noDevice({});
      expect(await send(COUNTS)).toMatchObject({ kind: "response", owner: OPENED });
      expect(authOf(fetch)).toBe("Bearer token-opened");
    });

    it.each([
      ["サインアウトの途中のフラグがある", { flagged: true }],
      ["メモリのセッションの指紋が替わった", { memory: OTHER_SESSION }],
      ["メモリのセッションが無い", { memory: null }],
    ])("%s なら fetch を呼ばない", async (_label, over) => {
      const { fetch, send } = noDevice(over);
      expect(await send(COUNTS)).toEqual({ kind: "aborted", reason: "session" });
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe("ログインの切り替えの後で、端末のデータを使えるとき", () => {
    it("送るセッションがフロントを開いたセッションと違えば、端末のデータを読まずに fetch を呼ばない", async () => {
      const fetch = apiFetch();
      const send = senderFor("device", {
        ...base,
        fetch,
        session: async () => OTHER_SESSION,
        // 読めば落ちる。照合が外れたら端末のデータベースに触れない
        db: {} as DeviceDb,
        flagged: () => false,
        memory: () => OTHER,
        perfNow: () => 0,
        wallNow: () => 0,
      });
      expect(await send(COUNTS)).toEqual({ kind: "aborted", reason: "session" });
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

const OTHER = { userId: OTHER_SESSION.userId, fingerprint: OTHER_SESSION.fingerprint };

// #4 のフロントのサインアウトの部品。Cognito と Web Push は作り物
describe("signoutPortOf", () => {
  const CONFIG = { api_url: "https://api.example.com", authority: "https://acme-test.auth.example.com", client_id: "example-app-client", login_ready: true, idps: ["google" as const] };
  type Auth = SignoutPortDeps["auth"];

  async function portWith(auth: Partial<Record<keyof Auth, unknown>>, o: { db?: boolean; push?: { unsubscribe: () => Promise<boolean> } | null; loginStore?: SignoutPortDeps["loginStore"] } = {}) {
    globalThis.indexedDB = new IDBFactory();
    if (o.db !== false) (await openDeviceDb({ onClosed: () => {} })).close();
    const posted: unknown[] = [];
    const registration = { pushManager: { getSubscription: async () => o.push ?? null } };
    const win = {
      indexedDB: globalThis.indexedDB,
      setTimeout: window.setTimeout.bind(window),
      navigator: { serviceWorker: { getRegistration: async () => registration } },
      location: window.location,
      history: window.history,
      sessionStorage: window.sessionStorage,
      localStorage: window.localStorage,
    } as unknown as SignoutPortDeps["win"];
    const port = signoutPortOf({
      win,
      config: CONFIG,
      auth: { getUser: async () => null, signinSilent: async () => null, revokeTokens: async () => {}, ...auth } as unknown as Auth,
      apiFetch: vi.fn(),
      loginStore: o.loginStore ?? ({} as SignoutPortDeps["loginStore"]),
      connectivity: { online: () => true, subscribe: () => () => {} },
      channel: { postMessage: (message: unknown) => void posted.push(message) },
      log: { info: () => {}, warn: () => {} } as unknown as SignoutPortDeps["log"],
    });
    return { port, posted };
  }
  const cached = { getUser: async () => ({ access_token: "token-memory", refresh_token: "refresh-example" }) };

  it("メモリを捨てるときは、このタブのログインをつなぐ流れのキャッシュも消す", async () => {
    window.sessionStorage.setItem("nd.link", JSON.stringify({ link_id: "link-example", expires_at: 1 }));
    const { port } = await portWith(cached);
    port.forgetMemory();
    expect(window.sessionStorage.getItem("nd.link")).toBeNull();
  });

  it("メモリを捨てるときは、この端末に覚えたパネルの配置も消す", async () => {
    window.localStorage.setItem(PANEL_LAYOUT_KEY, JSON.stringify({ version: 1, desktop: {} }));
    const { port } = await portWith(cached);
    port.forgetMemory();
    expect(window.localStorage.getItem(PANEL_LAYOUT_KEY)).toBeNull();
  });

  it("メモリを捨てるときは、通知を押した後の段階と、開けなかった依頼の場所も消す（#4121）", async () => {
    const { port } = await portWith(cached, { db: false });
    await keepUnopened("https://app.example.invalid/approvals");
    port.forgetMemory();
    expect(await takeUnopened()).toBeUndefined();
  });

  it("このタブでもほかのタブでもサインアウトすると、このタブに残したターミナルの記録も消す", async () => {
    window.sessionStorage.setItem(TERMINAL_RECORD_KEY, "{}");
    (await portWith(cached)).port.forgetMemory();
    expect(window.sessionStorage.getItem(TERMINAL_RECORD_KEY)).toBeNull();
    window.sessionStorage.setItem(TERMINAL_RECORD_KEY, "{}");
    const stop = (await composeApp({ window })).signedOut!.watch(() => {});
    window.dispatchEvent(new StorageEvent("storage", { key: SIGNOUT_FLAG_KEY, newValue: "1" }));
    stop();
    expect(window.sessionStorage.getItem(TERMINAL_RECORD_KEY)).toBeNull();
  });

  it("フロントの設定の値の API と Cognito の宛先を使い、メモリの access token を返す", async () => {
    const { port } = await portWith(cached);
    expect([port.apiUrl, port.authority, port.clientId]).toEqual([CONFIG.api_url, CONFIG.authority, CONFIG.client_id]);
    expect(await port.memoryToken()).toBe("token-memory");
  });

  it("端末のデータベースが無ければ、開かずに token も refresh token も無いとする（空のデータベースを作らない）", async () => {
    const getUser = vi.fn(cached.getUser);
    const { port } = await portWith({ getUser }, { db: false });
    expect(await port.memoryToken()).toBeNull();
    expect(await port.refreshToken()).toEqual({ kind: "gone", invalidGrant: false });
    expect(await port.revokeRefreshToken()).toBe("unavailable");
    expect(await port.discardable()).toEqual([]);
    expect(getUser).not.toHaveBeenCalled();
    expect((await indexedDB.databases()).length).toBe(0);
  });

  it("取り直しは、invalid_grant を恒久の拒否、ほかの Cognito の拒否も恒久、通信の失敗を一時の失敗にする", async () => {
    const silent = (fail: unknown) => portWith({ ...cached, signinSilent: async () => Promise.reject(fail) });
    expect(await (await silent(new ErrorResponse({ error: "invalid_grant" }))).port.refreshToken()).toEqual({ kind: "gone", invalidGrant: true });
    expect(await (await silent(new ErrorResponse({ error: "invalid_client" }))).port.refreshToken()).toEqual({ kind: "gone", invalidGrant: false });
    expect(await (await silent(new TypeError("network"))).port.refreshToken()).toEqual({ kind: "temporary" });
    // 本文に error を持つ 5xx と呼びすぎも ErrorResponse になるが、一時の失敗として試し直す
    expect(await (await silent(new ErrorResponse({ error: "server_error" }))).port.refreshToken()).toEqual({ kind: "temporary" });
    expect(await (await silent(new ErrorResponse({ error: "temporarily_unavailable" }))).port.refreshToken()).toEqual({ kind: "temporary" });
    const { port } = await portWith({ ...cached, signinSilent: async () => ({ access_token: "token-refreshed" }) });
    expect(await port.refreshToken()).toEqual({ kind: "token", token: "token-refreshed" });
  });

  it("取り直した token だけを、解除のフラグを外した後にログインのキャッシュへ確定する", async () => {
    const writeRefreshed = vi.fn(async () => "written" as const);
    const loginStore = { readFingerprintTag: async () => "tag-example", writeRefreshed } as unknown as SignoutPortDeps["loginStore"];
    const unused = await portWith(cached, { loginStore });
    await unused.port.keepRefreshed();
    expect(writeRefreshed).not.toHaveBeenCalled();
    const { port } = await portWith({ ...cached, signinSilent: async () => ({ access_token: "token-refreshed" }) }, { loginStore });
    await port.refreshToken();
    await port.keepRefreshed();
    expect(writeRefreshed).toHaveBeenCalledOnce();
    expect(writeRefreshed).toHaveBeenCalledWith("tag-example");
    await port.keepRefreshed();
    expect(writeRefreshed).toHaveBeenCalledOnce();
  });

  it("refresh token を Cognito で取り消す。失敗は一時の失敗で、refresh token が無ければ使えない", async () => {
    const revokeTokens = vi.fn(async () => {});
    expect(await (await portWith({ ...cached, revokeTokens })).port.revokeRefreshToken()).toBe("revoked");
    expect(revokeTokens).toHaveBeenCalledWith(["refresh_token"]);
    expect(await (await portWith({ ...cached, revokeTokens: async () => Promise.reject(new TypeError("network")) })).port.revokeRefreshToken()).toBe("temporary");
    expect(await (await portWith({ getUser: async () => ({ access_token: "a" }) })).port.revokeRefreshToken()).toBe("unavailable");
  });

  it("この端末の Web Push の購読を外し、ほかのタブへサインアウトを知らせる", async () => {
    const unsubscribe = vi.fn(async () => true);
    const { port, posted } = await portWith(cached, { push: { unsubscribe } });
    await port.removePush(null);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    port.broadcast();
    expect(posted).toEqual(["signout"]);
  });

  it("確認のダイアログに出す捨てる操作は、送る列と保留の件の印", async () => {
    const { port } = await portWith(cached);
    const db = await openDeviceDb({ onClosed: () => {} });
    await db.put("outbox", { answerTag: "tag-outbox", targetTag: "t", projectTag: "p" } as never);
    await db.put("held", { answerTag: "tag-held", projectTag: "p" } as never);
    db.close();
    expect(await port.discardable()).toEqual(["tag-outbox", "tag-held"]);
  });
});

describe("watchSignedOut", () => {
  function env() {
    const target = new EventTarget();
    const doc = new EventTarget();
    const values = new Map<string, string>();
    const win = Object.assign(target, {
      localStorage: { getItem: (k: string) => values.get(k) ?? null },
      document: doc,
    }) as unknown as Parameters<typeof watchSignedOut>[0];
    const channel = new EventTarget() as unknown as Parameters<typeof watchSignedOut>[1] & EventTarget;
    const seen = vi.fn();
    const stop = watchSignedOut(win, channel, seen);
    return { target, doc, values, channel, seen, stop };
  }
  const storage = (key: string, newValue: string | null) => Object.assign(new Event("storage"), { key, newValue });

  it("通知・サインアウトのフラグの storage の事象・表示へ戻ったときのフラグで呼ぶ", () => {
    const e = env();
    e.channel.dispatchEvent(Object.assign(new Event("message"), { data: "signout" }));
    e.target.dispatchEvent(storage(SIGNOUT_FLAG_KEY, "{}"));
    e.doc.dispatchEvent(new Event("visibilitychange"));
    expect(e.seen).toHaveBeenCalledTimes(2);
    e.values.set(SIGNOUT_FLAG_KEY, "{}");
    e.target.dispatchEvent(new Event("pageshow"));
    expect(e.seen).toHaveBeenCalledTimes(3);
    e.stop();
    e.channel.dispatchEvent(Object.assign(new Event("message"), { data: "signout" }));
    expect(e.seen).toHaveBeenCalledTimes(3);
  });

  it("連携の解除のフラグでは呼ばない（ほかのタブはこのフラグで写しを捨てない）", () => {
    const e = env();
    e.target.dispatchEvent(storage(UNLINK_FLAG_KEY, "{}"));
    e.values.set(UNLINK_FLAG_KEY, "{}");
    e.doc.dispatchEvent(new Event("visibilitychange"));
    expect(e.seen).not.toHaveBeenCalled();
  });

  it("通り道は 1 本の名前を使う", () => {
    expect(SIGNOUT_CHANNEL).toBe("nd-signout");
  });
});

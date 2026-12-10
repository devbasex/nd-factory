import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import type { WebConfig } from "@nd-factory/contracts/web-config";
import { ErrorResponse, type UserManager, WebStorageStateStore } from "oidc-client-ts";
import { createAuth } from "../auth.ts";
import { createI18n } from "../i18n/context.ts";
import { type Locale, pickLocale, saveLocale, savedLocale } from "../i18n/locales.ts";
import {
  type ApiSender,
  type ApiSession,
  createApiSender,
  createGuardedSender,
  type GuardedDeps,
  type SenderDeps,
  type SessionOwner,
  sameSession,
} from "../offline/api-transport.ts";
import { type Connectivity, createConnectivity } from "../offline/connectivity.ts";
import { DB_NAME } from "../offline/db.ts";
import type { LoginStore } from "../offline/login-store.ts";
import { flagPresent, SIGNOUT_FLAG_KEY, watchFlag } from "../offline/signout-flag.ts";
import { registerServiceWorker } from "../sw/register.ts";
import { CATALOG } from "../ui/catalog.ts";
import type { AppDeps } from "./App.tsx";
import type { ApiSource, BootDeps } from "./boot.ts";
import { DEVICE_PARTS } from "./device.ts";
import { createLinkLogin, forgetLinkCache } from "./link-flow.ts";
import { routeClientOf } from "./operations.ts";
import type { SignoutPort } from "./signout.ts";

// 本物かダミーを選び、各要素を 1 度だけ組む

export type BrowserEnv = { window: Window & typeof globalThis };

export async function composeApp({ window: win }: BrowserEnv): Promise<AppDeps & BootDeps> {
  const i18n = createI18n(
    pickLocale(savedLocale(win.localStorage), win.navigator.languages),
    new Intl.DateTimeFormat().resolvedOptions().timeZone,
    // 戻った時刻を丸めないよう、読むたびに新しい時計を作る
    () => createClock().epochMs(),
  );
  const base = {
    i18n,
    components: CATALOG,
    device: DEVICE_PARTS,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
    reload: () => win.location.reload(),
    saveLocale: (locale: Locale) => saveLocale(win.localStorage, locale),
  };

  // 本番のビルドでは分岐が偽と決まり、ダミーのモジュールは成果物に入らない
  if (import.meta.env.MODE === "dummy") {
    const { createDummyApp } = await import("../dummy/dummy-client.ts");
    const dummy = createDummyApp(new URL(win.location.href), win);
    return {
      ...base,
      fetch: dummy.fetch,
      createAuth: dummy.createAuth,
      loginStore: dummy.loginStore,
      signoutFlag: dummy.signoutFlag,
      connectivity: dummy.connectivity,
      // 生成したサンプルを返すダミーの fetch ができるまで、ダミーの送信の口は API の出所を読まない
      sender: () => dummy.frameSend,
      offlineData: dummy.offlineData,
      clock: dummy.clock,
      screenAuth: dummy.screenAuth,
      selfFrom: "read",
      linkLogin: dummy.linkLogin,
      unlinkCurrent: dummy.unlinkCurrent,
    };
  }

  return { ...base, ...realDeps(win) };
}

type RealDeps = Pick<
  AppDeps & BootDeps,
  "serviceWorker" | "fetch" | "createAuth" | "loginStore" | "signoutFlag" | "connectivity" | "sender" | "linkLoginOf" | "signout" | "signedOut"
>;

/** 送信の口の場面。ログインの切り替え（設計文書の「用語」の表）の前と、切り替えの後で端末のデータを使えるか @internal */
export type SenderScene = "before-switch" | "device" | "no-device";

type SceneBase = {
  baseUrl: string;
  fetch: typeof fetch;
  ops?: GuardedDeps["ops"];
  // 画面を開いたセッション。送るセッションがこれと違えば送らない
  opened: SessionOwner;
  // 送るセッション。切り替えの前は認証のクライアント、端末のデータベースを開けないときは起動のメモリのセッション
  session: () => Promise<ApiSession | null>;
};

/** 場面ごとに送信の口が要るもの @internal */
export type SenderSceneDeps = {
  "before-switch": SceneBase;
  device: SceneBase & Pick<SenderDeps, "db" | "flagged" | "memory" | "perfNow" | "wallNow">;
  "no-device": SceneBase & { flagged: () => boolean };
};

// 錠の中でセッションを読み直し、送るセッションと画面を開いたセッションの両方と同じときだけ送る
function sessionCheck(d: SceneBase, flagged: () => boolean): GuardedDeps["check"] {
  return async (_call, owner) => {
    if (flagged() || !sameSession(owner, d.opened)) return "session";
    const now = await d.session();
    return now !== null && sameSession(owner, now) ? null : "session";
  };
}

/** 場面に合う照合の関数で送信の口を作る。画面とルートごとのクライアントは、どの場面の口かを読まない @internal */
export function senderFor<S extends SenderScene>(scene: S, d: SenderSceneDeps[S]): ApiSender {
  const base = { baseUrl: d.baseUrl, fetch: d.fetch, ops: d.ops, session: d.session };
  switch (scene) {
    case "before-switch":
      return createGuardedSender({ ...base, check: sessionCheck(d, () => false) });
    case "no-device": {
      const deps = d as SenderSceneDeps["no-device"];
      return createGuardedSender({ ...base, check: sessionCheck(deps, deps.flagged) });
    }
    case "device": {
      const deps = d as SenderSceneDeps["device"];
      // 端末の照合は createApiSender が持つ。画面を開いたセッションと違うセッションは、端末のデータを読む前に外す
      return createApiSender({
        ...deps,
        session: async () => {
          const session = await deps.session();
          return session !== null && sameSession(session, deps.opened) ? session : null;
        },
      });
    }
  }
  throw new TypeError(`送信の口の場面ではない: ${String(scene)}`);
}

/** サインアウトを始めたことを、同じ端末のほかのタブへ知らせる通り道の名前 @internal */
export const SIGNOUT_CHANNEL = "nd-signout";
const SIGNOUT_MESSAGE = "signout";

// token の端点の恒久の拒否（RFC 6749 の 5.2）。ほかの符号は一時の失敗として試し直す
const PERMANENT_TOKEN_ERRORS = new Set(["invalid_request", "invalid_client", "invalid_grant", "unauthorized_client", "unsupported_grant_type", "invalid_scope"]);

/** サインアウトの手順が使う、認証のクライアントとブラウザーの部品 @internal */
export type SignoutPortDeps = {
  win: Pick<Window, "indexedDB" | "setTimeout" | "navigator" | "location" | "history" | "sessionStorage">;
  config: WebConfig;
  auth: Pick<UserManager, "getUser" | "signinSilent" | "revokeTokens">;
  apiFetch: typeof fetch;
  loginStore: LoginStore;
  connectivity: Connectivity;
  channel: Pick<BroadcastChannel, "postMessage"> | null;
  log: ReturnType<typeof createLogger>;
};

/** サインアウトと連携の解除の手順へ渡す、画面の外の部品を組む @internal */
export function signoutPortOf(d: SignoutPortDeps): SignoutPort {
  const { win, auth } = d;
  const openDb = () => DEVICE_PARTS.openDeviceDb({ onClosed: DEVICE_PARTS.forgetDeviceMemory });
  // 開くと空のデータベースができるので、読むだけの所では先に有無を確かめる
  const dbExists = async () => (await win.indexedDB.databases()).some((db) => db.name === DB_NAME);
  // ログインのキャッシュの refresh token。access token はメモリにだけある
  const cachedUser = async () => ((await dbExists()) ? auth.getUser() : null);
  // このタブで token を取り直し、まだ確定していない結果があるか
  let refreshed = false;
  return {
    apiUrl: d.config.api_url,
    authority: d.config.authority,
    clientId: d.config.client_id,
    fetchFn: d.apiFetch,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
    openDb,
    loginStore: d.loginStore,
    memoryToken: async () => (await cachedUser())?.access_token || null,
    async refreshToken() {
      if (!(await cachedUser())?.refresh_token) return { kind: "gone", invalidGrant: false };
      try {
        const user = await auth.signinSilent();
        if (!user?.access_token) return { kind: "temporary" };
        // 取り直しの結果は、ログインのキャッシュの set でメモリの pending に留まる。存続を確かめたら keepRefreshed で確定する
        refreshed = true;
        return { kind: "token", token: user.access_token };
      } catch (error) {
        // oidc-client-ts は HTTP の状態によらず、本文に error があれば ErrorResponse を投げる。
        // 恒久の拒否は、token の端点が 400 で返す要求の誤りの符号だけ。5xx（server_error など）・呼びすぎ・通信の失敗は一時の失敗
        if (error instanceof ErrorResponse && PERMANENT_TOKEN_ERRORS.has(error.error ?? "")) {
          return { kind: "gone", invalidGrant: error.error === "invalid_grant" };
        }
        return { kind: "temporary" };
      }
    },
    // 解除のフラグを外した後に呼ぶ。同じセッションの取り直しの結果だけを、ログインのキャッシュと通常の送信の token にする
    async keepRefreshed() {
      if (!refreshed) return;
      refreshed = false;
      if (!(await dbExists())) return;
      const tag = await d.loginStore.readFingerprintTag();
      if (tag === null || (await d.loginStore.writeRefreshed(tag)) !== "written") d.log.warn("取り直した token を引き継げない");
    },
    async revokeRefreshToken() {
      if (!(await cachedUser())?.refresh_token) return "unavailable";
      try {
        await auth.revokeTokens(["refresh_token"]);
        return "revoked";
      } catch {
        return "temporary";
      }
    },
    // この端末の購読を外す。画面はまだ通知先を登録しないので、サーバーの通知先は、次に送ろうとして購読の失効を受けたときに外れる
    async removePush() {
      const registration = await win.navigator.serviceWorker?.getRegistration();
      const subscription = await registration?.pushManager?.getSubscription();
      await subscription?.unsubscribe();
    },
    broadcast: () => d.channel?.postMessage(SIGNOUT_MESSAGE),
    // このタブのログインをつなぐ流れのキャッシュも消す
    forgetMemory() {
      DEVICE_PARTS.forgetDeviceMemory();
      forgetLinkCache(win.sessionStorage);
    },
    connectivity: d.connectivity,
    wait: (ms) => new Promise((resolve) => win.setTimeout(resolve, ms)),
    now: () => createClock().epochMs(),
    log: d.log,
    async discardable() {
      if (!(await dbExists())) return [];
      const db = await openDb();
      try {
        return [...(await db.getAllKeys("outbox")), ...(await db.getAllKeys("held"))].map(String);
      } finally {
        db.close();
      }
    },
  };
}

/**
 * ほかのタブがサインアウトを始めたら、メモリの認証と写しを捨てて呼ぶ。通知と storage の事象のほか、
 * 止められていたタブが表示へ戻ったときにもフラグを読む。解除のフラグでは呼ばない @internal
 */
export function watchSignedOut(
  win: Pick<Window, "addEventListener" | "removeEventListener" | "localStorage" | "document">,
  channel: Pick<BroadcastChannel, "addEventListener" | "removeEventListener"> | null,
  onSignedOut: () => void,
): () => void {
  const fire = () => {
    DEVICE_PARTS.forgetDeviceMemory();
    onSignedOut();
  };
  const onMessage = (event: Event) => {
    if ((event as MessageEvent).data === SIGNOUT_MESSAGE) fire();
  };
  const onStorage = (event: Event) => {
    const { key, newValue } = event as StorageEvent;
    if (key === SIGNOUT_FLAG_KEY && newValue !== null) fire();
  };
  const onShow = () => {
    if (win.localStorage.getItem(SIGNOUT_FLAG_KEY) !== null) fire();
  };
  channel?.addEventListener("message", onMessage);
  win.addEventListener("storage", onStorage);
  win.addEventListener("pageshow", onShow);
  win.document.addEventListener("visibilitychange", onShow);
  return () => {
    channel?.removeEventListener("message", onMessage);
    win.removeEventListener("storage", onStorage);
    win.removeEventListener("pageshow", onShow);
    win.document.removeEventListener("visibilitychange", onShow);
  };
}

// ダミーでないときの、本物のブラウザーにつなぐ依存
function realDeps(win: BrowserEnv["window"]): RealDeps {
  const log = createLogger({ request_id: "-", fn: "web", endpoint: "web" });
  const apiFetch: typeof fetch = (input, init) => win.fetch(input, init);
  // token は暗号化した IndexedDB のログインのキャッシュにだけ置く。sessions.create の成功の前は、メモリに留める
  const loginStore = DEVICE_PARTS.createLoginStore({
    openDb: () => DEVICE_PARTS.openDeviceDb({ onClosed: DEVICE_PARTS.forgetDeviceMemory }),
    flagged: flagPresent,
    log,
  });
  const connectivity = createConnectivity(win);
  // 送るのも受けるのも同じ 1 本。自分の送った知らせは自分では受けない
  const channel = typeof win.BroadcastChannel === "function" ? new win.BroadcastChannel(SIGNOUT_CHANNEL) : null;
  // 起動とサインアウトが同じ認証のクライアントを使う
  let manager: UserManager | null = null;
  const authOf = (config: WebConfig) =>
    (manager ??= createAuth(config, { userStore: loginStore, stateStore: new WebStorageStateStore({ store: win.sessionStorage }) }));
  // 端末のデータを画面で使う切り替え（#196）までは、タブごとの認証のクライアントのセッションで照合する
  const sender = (api: ApiSource) =>
    senderFor("before-switch", { baseUrl: api.baseUrl, fetch: apiFetch, session: api.session, opened: api.opened });
  return {
    // 開発のサーバーには sw.js が無い
    serviceWorker: import.meta.env.PROD
      ? {
          register: registerServiceWorker,
          failed: (error: unknown) =>
            log.warn("Service Worker を登録できない", { error: error instanceof Error ? error.name : "unknown" }),
        }
      : undefined,
    // 大域の fetch を呼ぶのは起動の組み立ての 1 か所だけ
    fetch: apiFetch,
    // 認可の途中の state は、頁の移動をまたいで要るのでタブの sessionStorage に置く
    createAuth: authOf,
    loginStore,
    signoutFlag: { present: flagPresent, watch: (onFlag) => watchFlag(onFlag, win) },
    connectivity,
    signout: (config) => signoutPortOf({ win, config, auth: authOf(config), apiFetch, loginStore, connectivity, channel, log }),
    signedOut: { watch: (onSignedOut) => watchSignedOut(win, channel, onSignedOut) },
    sender,
    // ログインをつなぐ流れは、R14 のルートのクライアントで送り、キャッシュをこのタブの sessionStorage に置く
    linkLoginOf(api, returned) {
      const client = routeClientOf("R14", sender(api));
      return createLinkLogin(
        {
          call: (name, items, options) => client.call(name, items, options),
          session: api.session,
          flagged: flagPresent,
          storage: win.sessionStorage,
          assign: (url) => win.location.assign(url),
          online: () => connectivity.online(),
          clock: createClock(),
          wait: (ms) => new Promise((resolve) => win.setTimeout(resolve, ms)),
        },
        returned,
      );
    },
  };
}

import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import type { WebConfig } from "@nd-factory/contracts/web-config";
import { ErrorResponse, type UserManager, WebStorageStateStore } from "oidc-client-ts";
import { createAuth } from "../auth.ts";
import { createI18n } from "../i18n/context.ts";
import { type Locale, pickLocale, saveLocale, savedLocale } from "../i18n/locales.ts";
import {
  type ApiReply,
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
import { DB_NAME, type DeviceDb, withDeviceDb } from "../offline/db.ts";
import { forgetFrontFailures } from "../offline/front-failures.ts";
import { forgetPresses } from "../sw/notice-presses.ts";
import type { LoginStore } from "../offline/login-store.ts";
import { flagPresent, SIGNOUT_FLAG_KEY, watchFlag } from "../offline/signout-flag.ts";
import { registerServiceWorker } from "../sw/register.ts";
import { createAppUpdate } from "../sw/update.ts";
import { CATALOG } from "../ui/catalog.ts";
import { holdingSwitch } from "../ui/draft.ts";
import type { AppDeps } from "./App.tsx";
import type { ApiSource, BootDeps } from "./boot.ts";
import { DEVICE_PARTS, deviceBrowser } from "./device.ts";
import { type DeviceProblem, DeviceUnavailable } from "./device-problem.tsx";
import { forgetKeptDrafts } from "../screens/local/kept-draft.ts";
import { forgetLayout } from "../screens/frame/kept-layout.ts";
import { forgetToldSession } from "../screens/report/told-session.ts";
import { forgetSessionFiles } from "../screens/local/editor-connection.ts";
import { forgetTerminals } from "../screens/local/terminal-panels.ts";
import { forgetConnectorFlow } from "./connector-flow.ts";
import { forgetGithubFlow } from "./github-flow.ts";
import { createLinkLogin, forgetLinkCache } from "./link-flow.ts";
import { routeClientOf } from "./operations.ts";
import type { SignoutPort } from "./signout.ts";

// 本物かダミーを選び、各要素を 1 度だけ組む

/** 応答がこの版の形に合わないか。一時の失敗（5xx と 429）は、中継の返した本文のことがあるので数えない @internal */
export const outdatedReply = (reply: ApiReply): boolean =>
  reply.kind === "response" && !reply.result.ok && reply.result.reason === "response_invalid" && reply.status < 500 && reply.status !== 429;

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
    opened: { opener: win.opener as Window | null, close: () => win.close() },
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
  "serviceWorker" | "appUpdate" | "fetch" | "postForm" | "download" | "createAuth" | "loginStore" | "signoutFlag" | "connectivity" | "sender" | "offlineData" | "linkLoginOf" | "signout" | "signedOut"
>;

/** 送信の口の場面。端末のデータを使えるか @internal */
export type SenderScene = "device" | "no-device";

type SceneBase = {
  baseUrl: string;
  fetch: typeof fetch;
  ops?: GuardedDeps["ops"];
  // フロントを開いたセッション。送るセッションがこれと違えば送らない
  opened: SessionOwner;
  // 送るセッション。期限切れの取り直しもここで済ませる
  session: () => Promise<ApiSession | null>;
};

/** 場面ごとに送信の口が要るもの @internal */
export type SenderSceneDeps = {
  device: SceneBase & Pick<SenderDeps, "db" | "flagged" | "memory" | "perfNow" | "wallNow">;
  "no-device": SceneBase & { flagged: () => boolean };
};

// 錠の中でセッションを読み直し、送るセッションとフロントを開いたセッションの両方と同じときだけ送る
function sessionCheck(d: SceneBase, flagged: () => boolean): GuardedDeps["check"] {
  return async (_call, owner) => {
    if (flagged() || !sameSession(owner, d.opened)) return "session";
    const now = await d.session();
    return now !== null && sameSession(owner, now) ? null : "session";
  };
}

/** 場面に合う照合の関数で送信の口を作る。フロントとルートごとのクライアントは、どの場面の口かを読まない @internal */
export function senderFor<S extends SenderScene>(scene: S, d: SenderSceneDeps[S]): ApiSender {
  const base = { baseUrl: d.baseUrl, fetch: d.fetch, ops: d.ops, session: d.session };
  switch (scene) {
    case "no-device": {
      const deps = d as SenderSceneDeps["no-device"];
      return createGuardedSender({ ...base, check: sessionCheck(deps, deps.flagged) });
    }
    case "device": {
      const deps = d as SenderSceneDeps["device"];
      // 端末の照合は createApiSender が持つ。フロントを開いたセッションと違うセッションは、端末のデータを読む前に外す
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
  win: Pick<Window, "indexedDB" | "setTimeout" | "navigator" | "location" | "history" | "sessionStorage" | "localStorage">;
  config: WebConfig;
  auth: Pick<UserManager, "getUser" | "signinSilent" | "revokeTokens">;
  apiFetch: typeof fetch;
  loginStore: LoginStore;
  connectivity: Connectivity;
  channel: Pick<BroadcastChannel, "postMessage"> | null;
  log: ReturnType<typeof createLogger>;
};

/** サインアウトと連携の解除の手順へ渡す、フロントの外の部品を組む @internal */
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
    // この端末の購読を外す。サーバーの通知先の行は残り、次に送ろうとして購読の失効を受けたときに止まる
    async removePush() {
      const registration = await win.navigator.serviceWorker?.getRegistration();
      const subscription = await registration?.pushManager?.getSubscription();
      await subscription?.unsubscribe();
    },
    broadcast: () => d.channel?.postMessage(SIGNOUT_MESSAGE),
    // このタブのログインをつなぐ流れと GitHub App を結ぶ流れとコネクタをつなぐ流れのキャッシュと、書きかけの文と、開いているファイルとターミナルと、覚えた失敗と、通知を押した後の記録と、問題を前に伝えた先も消す
    forgetMemory() {
      DEVICE_PARTS.forgetDeviceMemory();
      forgetLinkCache(win.sessionStorage);
      forgetGithubFlow(win.sessionStorage);
      forgetConnectorFlow(win.sessionStorage);
      forgetKeptDrafts(win.sessionStorage);
      // 次の人へ前の人のパネルの配置を残さない。サイドバーの開閉と幅は残す（panel-layout.md の「配置を覚える所」）
      forgetLayout(win.localStorage);
      forgetToldSession(win.localStorage);
      forgetSessionFiles();
      forgetTerminals();
      forgetFrontFailures();
      forgetPresses(win.indexedDB);
    },
    connectivity: d.connectivity,
    wait: (ms) => new Promise((resolve) => win.setTimeout(resolve, ms)),
    now: () => createClock().epochMs(),
    log: d.log,
    async discardable() {
      if (!(await dbExists())) return [];
      return await withDeviceDb(openDb, async (db) => [...(await db.getAllKeys("outbox")), ...(await db.getAllKeys("held"))].map(String));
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
    forgetFrontFailures();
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

// 起動の照合からやり直す。サインアウトか連携の解除の途中は、手順を進めているタブの表示を止めない。
// サインインし直す途中は、自分で消したログインの行を持ち主の替わりと見ても、認可の頁への移動を打ち消さない
function restart(win: BrowserEnv["window"], api: ApiSource): void {
  if (!flagPresent() && api.leaving?.() !== true) win.location.reload();
}

// problem は開けなかった理由。開けたら null
type OpenedDevice = { db: DeviceDb | null; send: ApiSender; problem: DeviceProblem | null };

// 端末のデータの持ち主かログインの行が、フロントを開いたセッションと合わない
class OwnerMismatch extends Error {
  override readonly name = "OwnerMismatch";
}

/** 送る前に、端末のデータを開き終えるのを待つ上限。ほかのタブがサインインのロックを持つ間も、ここで待つのをやめる @internal */
export const DEVICE_WAIT_MS = 3_000;

/**
 * 端末のデータを開き終えるのを DEVICE_WAIT_MS まで待ち、開けたらその送信の口で、開き終えなければ端末のデータを使わない
 * 送信の口で送る。開くのは裏で続け、開き終えた後の送信は端末のデータを使う（ページを開き直さない） @internal
 */
export function senderWithin(opened: () => Promise<{ send: ApiSender }>, fallback: ApiSender, timers: Pick<Window, "setTimeout" | "clearTimeout">): ApiSender {
  return async (call) => {
    let timer: ReturnType<Window["setTimeout"]> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = timers.setTimeout(() => resolve(null), DEVICE_WAIT_MS);
    });
    const device = await Promise.race([opened(), late]);
    timers.clearTimeout(timer);
    return (device?.send ?? fallback)(call);
  };
}

type DeviceOpener = {
  // 開いた結果。まだ開いていなければ開き始める
  get(api: ApiSource): Promise<OpenedDevice>;
  // 前に開けなかったら開き直す。開いている途中と、開けた後は同じ結果を返す
  reopen(api: ApiSource): Promise<OpenedDevice>;
};

/**
 * フロントを開いたセッションの端末のデータベースを開き、中断した移行と隔離を片付けて、送信の口を作る。
 * 開けないか、持ち主とログインの行が今のセッションと合わなければ、端末のデータを使わない送信の口にし、reopen で開き直す
 */
function openDevices(win: BrowserEnv["window"], apiFetch: typeof fetch, log: ReturnType<typeof createLogger>): DeviceOpener {
  async function openFor(api: ApiSource): Promise<OpenedDevice> {
    const base = { baseUrl: api.baseUrl, fetch: apiFetch, session: api.session, opened: api.opened };
    let db: DeviceDb | null = null;
    try {
      db = await DEVICE_PARTS.openDeviceDb({
        onClosed() {
          DEVICE_PARTS.forgetDeviceMemory();
          restart(win, api);
        },
      });
      const opened = db;
      // ほかのタブの利用者の切り替え（隔離と作り直し）の途中に割り込まない
      await DEVICE_PARTS.withSigninLock(async () => {
        await DEVICE_PARTS.runMigrations(opened, {});
        await DEVICE_PARTS.rollbackQuarantine(opened);
      });
      const wallNow = () => createClock().epochMs();
      await DEVICE_PARTS.createCacheStore({ db, wallNow, log, notify: () => {} }).purgeExpired();
      if (!(await DEVICE_PARTS.sessionMatches(db, { ...api.opened, flagged: flagPresent }))) throw new OwnerMismatch("端末のデータの持ち主が違う");
      let memory: SessionOwner | null = api.opened;
      DEVICE_PARTS.onForgetDeviceMemory(() => {
        memory = null;
      });
      const send = senderFor("device", { ...base, db, flagged: flagPresent, memory: () => memory, perfNow: () => performance.now(), wallNow });
      return { db, send, problem: null };
    } catch (error) {
      const problem: DeviceProblem = error instanceof OwnerMismatch ? "owner" : "other";
      log.warn("端末のデータを使えない", { error: error instanceof Error ? error.name : "unknown", problem });
      db?.close();
      return { db: null, send: senderFor("no-device", { ...base, flagged: flagPresent }), problem };
    }
  }
  const opened = new WeakMap<ApiSource, { result: Promise<OpenedDevice>; failed: boolean }>();
  const start = (api: ApiSource) => {
    const entry = { result: openFor(api), failed: false };
    void entry.result.then((device) => {
      entry.failed = device.db === null;
    });
    opened.set(api, entry);
    return entry.result;
  };
  return {
    get: (api) => opened.get(api)?.result ?? start(api),
    reopen(api) {
      const entry = opened.get(api);
      return entry === undefined || entry.failed ? start(api) : entry.result;
    },
  };
}

/** ファイルを送り終えるのを待つ上限。送り先の期限と同じ 5 分 */
const POST_FORM_MS = 300_000;
/** 配布物を取り終えるのを待つ上限 */
const DOWNLOAD_MS = 60_000;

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
  const devices = openDevices(win, apiFetch, log);
  const appUpdate = import.meta.env.PROD ? createAppUpdate(win) : undefined;
  // 送る前に端末のデータを開き終えるのを上限まで待ち、使えるかで照合を選ぶ
  const sender = (api: ApiSource): ApiSender => {
    const send = senderWithin(
      () => devices.get(api),
      senderFor("no-device", { baseUrl: api.baseUrl, fetch: apiFetch, session: api.session, opened: api.opened, flagged: flagPresent }),
      win,
    );
    return async (call) => {
      const reply = await send(call);
      if (outdatedReply(reply)) appUpdate?.apiUnreadable();
      return reply;
    };
  };
  return {
    // 開発のサーバーには sw.js が無い
    serviceWorker: import.meta.env.PROD
      ? {
          register: registerServiceWorker,
          failed: (error: unknown) =>
            log.warn("Service Worker を登録できない", { error: error instanceof Error ? error.name : "unknown" }),
        }
      : undefined,
    appUpdate,
    // 大域の fetch を呼ぶのは起動の組み立ての 1 か所だけ
    fetch: apiFetch,
    postForm: async (url, form) => (await apiFetch(url, { method: "POST", body: form, signal: AbortSignal.timeout(POST_FORM_MS) })).ok,
    download: async (path) => {
      const response = await apiFetch(path, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
      if (!response.ok) throw new Error(`配布物を取得できない（${response.status}）`);
      return new Uint8Array(await response.arrayBuffer());
    },
    // 認可の途中の state は、頁の移動をまたいで要るのでタブの sessionStorage に置く
    createAuth: authOf,
    loginStore,
    signoutFlag: { present: flagPresent, watch: (onFlag) => watchFlag(onFlag, win) },
    connectivity,
    signout: (config) => signoutPortOf({ win, config, auth: authOf(config), apiFetch, loginStore, connectivity, channel, log }),
    signedOut: {
      watch: (onSignedOut) =>
        watchSignedOut(win, channel, () => {
          forgetSessionFiles();
          forgetTerminals();
          onSignedOut();
        }),
    },
    sender,
    offlineData: {
      async open(api) {
        const { db, send, problem } = await devices.reopen(api);
        if (db === null) throw new DeviceUnavailable(problem ?? "other");
        return DEVICE_PARTS.createDeviceView({
          db,
          clock: createClock(),
          ...deviceBrowser(),
          owner: { ...api.opened, flagged: flagPresent },
          send,
          readers: DEVICE_PARTS.createReaders(send),
          connectivity,
          // 次の回までに取り直す。取り直せないときは、フロントの読み書きが受けた 401 がサインインへ戻す
          onAuth: () => void api.refresh().catch(() => false),
          onStale: () => restart(win, api),
        });
      },
    },
    // ログインをつなぐ流れは、R14 のルートのクライアントで送り、キャッシュをこのタブの sessionStorage に置く
    linkLoginOf(api, returned) {
      const client = routeClientOf("R14", sender(api));
      return createLinkLogin(
        {
          call: (name, items, options) => holdingSwitch(() => client.call(name, items, options)),
          session: () => api.session().catch(() => null),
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

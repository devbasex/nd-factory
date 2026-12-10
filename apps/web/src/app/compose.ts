import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import { WebStorageStateStore } from "oidc-client-ts";
import { createAuth } from "../auth.ts";
import { createI18n } from "../i18n/context.ts";
import { pickLocale } from "../i18n/locales.ts";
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
import { createConnectivity } from "../offline/connectivity.ts";
import { flagPresent, watchFlag } from "../offline/signout-flag.ts";
import { registerServiceWorker } from "../sw/register.ts";
import { CATALOG } from "../ui/catalog.ts";
import type { AppDeps } from "./App.tsx";
import type { ApiSource, BootDeps } from "./boot.ts";
import { DEVICE_PARTS } from "./device.ts";

// 本物かダミーを選び、各要素を 1 度だけ組む

export type BrowserEnv = { window: Window & typeof globalThis };

export async function composeApp({ window: win }: BrowserEnv): Promise<AppDeps & BootDeps> {
  const i18n = createI18n(
    pickLocale(null, win.navigator.languages),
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
  "serviceWorker" | "fetch" | "createAuth" | "loginStore" | "signoutFlag" | "connectivity" | "sender"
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
    createAuth: (config) => createAuth(config, { userStore: loginStore, stateStore: new WebStorageStateStore({ store: win.sessionStorage }) }),
    loginStore,
    signoutFlag: { present: flagPresent, watch: (onFlag) => watchFlag(onFlag, win) },
    connectivity: createConnectivity(win),
    // 端末のデータを画面で使う切り替え（#196）までは、タブごとの認証のクライアントのセッションで照合する
    sender: (api: ApiSource) =>
      senderFor("before-switch", { baseUrl: api.baseUrl, fetch: apiFetch, session: api.session, opened: api.opened }),
  };
}

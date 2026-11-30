import type { WebConfig } from "@nd-factory/contracts/web-config";
import type { UserManager } from "oidc-client-ts";
import type { ApiSession, SessionOwner } from "../offline/api-transport.ts";
import { sessionFingerprint } from "../offline/login-store.ts";
import { isMapPath, matchReturn, type ReturnKind, routePath } from "../routes/route-table.ts";
import { loadRuntimeConfig } from "../runtime-config.ts";
import { fetchSelf, type SelfResult } from "../users-client.ts";

// 起動の順序を 1 周回して、最初の画面の状態を返す。ブラウザーの部品は deps から受ける

export type AuthClient = Pick<UserManager, "getUser" | "signinRedirect" | "signinRedirectCallback" | "removeUser">;

export type BootDeps = {
  fetch: typeof fetch;
  location: Pick<Location, "href" | "reload">;
  history: Pick<History, "replaceState">;
  sessionStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  createAuth: (config: WebConfig) => AuthClient;
  // 本番の配信でだけ渡す。登録の失敗は起動を止めない
  serviceWorker?: { register: (config: WebConfig) => Promise<void>; failed: (error: unknown) => void };
};

export type BootState =
  | { kind: "config_unavailable" }
  | { kind: "login_waiting" }
  | { kind: "signin"; signin: () => Promise<void> }
  // 戻り先の処理。return:link と return:signout の処理は #4 が持つため、URL を保ったまま渡す
  | { kind: "returning"; target: ReturnKind; error?: string; retry?: () => Promise<void> }
  | { kind: "ready"; self: SelfResult; relogin: () => Promise<void>; api: ApiSource };

/** API の出所。画面の送信の口はここから API の URL と、送るセッションと、画面を開いたセッションを受ける */
export type ApiSource = {
  baseUrl: string;
  // 呼ぶたびに認証のクライアントを読み直す。無いか期限切れなら null
  session: () => Promise<ApiSession | null>;
  // ready を返したときのセッション。token の claim を読めなければ、どのセッションとも一致しない空の値
  opened: SessionOwner;
};

/** 401 でログインへ送り直したことの印。送り直しは頁の移動をまたぐので、タブの保管に置いて繰り返しを止める @internal */
export const REAUTH_KEY = "nd.reauth";

const BASE = "https://base.invalid";

// サインインの後に戻す先は、同じ配信元の画面マップの path だけにする。サインインの画面（R1）へは戻さず、
// オーガナイザー（R2）を開く（screens.md の手数の目標の「サインインから」）
function returnPath(state: unknown): string {
  const to = typeof state === "object" && state !== null && "returnTo" in state ? state.returnTo : undefined;
  if (typeof to !== "string" || !to.startsWith("/") || to.includes("\\")) return "/";
  const url = new URL(to, BASE);
  const back = url.origin === BASE && isMapPath(url.pathname) && url.pathname !== routePath("R1");
  return back ? `${url.pathname}${url.search}` : "/";
}

// どのセッションとも一致しない値。sub も指紋（SHA-256 の 16 進）も空にはならない
const NO_SESSION: SessionOwner = { userId: "", fingerprint: "" };

// 署名は API が検証する。ここでは指紋の元の項目を読むだけ。読めなければ null
async function sessionOfToken(accessToken: string): Promise<ApiSession | null> {
  try {
    const base64 = (accessToken.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
    const claims = JSON.parse(atob(base64)) as Record<string, unknown>;
    const { sub, origin_jti } = claims;
    if (typeof sub !== "string" || typeof origin_jti !== "string" || sub === "") return null;
    return { accessToken, userId: sub, fingerprint: await sessionFingerprint(sub, origin_jti) };
  } catch {
    return null;
  }
}

/** 呼ぶたびに getUser を読み、期限の切れていない利用者の token とセッションの指紋を返す。起動の中で使い、テストが確かめるために書き出す @internal */
export function apiSessionOf(auth: Pick<AuthClient, "getUser">): () => Promise<ApiSession | null> {
  return async () => {
    const user = await auth.getUser();
    if (!user || user.expired) return null;
    return sessionOfToken(user.access_token);
  };
}

export async function boot(deps: BootDeps): Promise<BootState> {
  let config: WebConfig;
  try {
    config = await loadRuntimeConfig(deps.fetch);
  } catch {
    return { kind: "config_unavailable" };
  }
  const worker = deps.serviceWorker;
  // 保存の完了を待つと最初の画面が遅れるので、待たない
  if (worker !== undefined) void worker.register(config).catch(worker.failed);
  if (!config.login_ready) return { kind: "login_waiting" };

  const url = new URL(deps.location.href);
  const target = matchReturn(url);
  if (target !== null && target !== "return:signin") return { kind: "returning", target };

  const auth = deps.createAuth(config);
  let here = returnPath({ returnTo: `${url.pathname}${url.search}` });
  const signin = () => auth.signinRedirect({ state: { returnTo: here } });
  const toLogin = async (): Promise<BootState> => {
    await signin();
    return { kind: "signin", signin };
  };

  let token: string | undefined;
  if (target === "return:signin") {
    here = "/";
    try {
      const user = await auth.signinRedirectCallback(url.href);
      token = user.access_token;
      here = returnPath(user.state);
    } catch {
      return { kind: "returning", target, error: "login_failed", retry: signin };
    } finally {
      // 認可コードを履歴と再読み込みに残さない
      deps.history.replaceState(null, "", here);
    }
  } else {
    const user = await auth.getUser();
    if (user && !user.expired) token = user.access_token;
  }
  if (!token) return toLogin();

  const relogin = async () => {
    deps.sessionStorage.removeItem(REAUTH_KEY);
    await auth.removeUser();
    await signin();
  };
  const self = await fetchSelf(config.api_url, token, deps.fetch);
  if (self.kind === "ok") deps.sessionStorage.removeItem(REAUTH_KEY);
  if (self.kind === "unauthorized" && deps.sessionStorage.getItem(REAUTH_KEY) === null) {
    deps.sessionStorage.setItem(REAUTH_KEY, "1");
    await auth.removeUser();
    return toLogin();
  }
  const opened = await sessionOfToken(token);
  const api: ApiSource = {
    baseUrl: config.api_url,
    session: apiSessionOf(auth),
    opened: opened === null ? NO_SESSION : { userId: opened.userId, fingerprint: opened.fingerprint },
  };
  return { kind: "ready", self, relogin, api };
}

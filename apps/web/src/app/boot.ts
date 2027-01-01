import { IDP_PROVIDER_NAMES, ORIGIN_MOVED_QUERY, type WebConfig } from "@nd-factory/contracts/web-config";
import { createClock } from "@nd-factory/core/clock";
import { newIdempotencyKey } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { ErrorResponse, type UserManager } from "oidc-client-ts";
import { legacyUserKey } from "../auth.ts";
import { type ApiSession, type SessionOwner, SessionUnavailableError } from "../offline/api-transport.ts";
import { type LoginStore, sessionFingerprint } from "../offline/login-store.ts";
import { withSigninLock } from "../offline/quarantine.ts";
import { connectGooglePath, isMapPath, matchReturn, pluginsPath, type ReturnKind, routePath } from "../routes/route-table.ts";
import { loadRuntimeConfig } from "../runtime-config.ts";
import { keepConnectorReturn } from "./connector-flow.ts";
import { handGithubReturn, keepGithubReturn } from "./github-flow.ts";
import { keepLinkReturn } from "./link-flow.ts";
import { rememberServiceVersion } from "./service-version.ts";
import { acceptSignin, createSession, readSelf, type SelfResult } from "./session-client.ts";
import { cognitoLogoutUrl, type SignoutPort } from "./signout.ts";

// 起動の順序を 1 周回して、最初のページの状態を返す。ブラウザーの部品は deps から受ける。
// サインインの戻りの token はメモリにだけ置き、sessions.create が成功した後にログインのキャッシュを置く。
// 再読み込みの後は、キャッシュの refresh token で token を取り直す

type Idp = WebConfig["idps"][number];

/** IdP か Cognito がサインインを断って error 付きで戻した理由（#1157）。denied は利用者か IdP が拒んだ（組織の外のアカウントなど） */
export type IdpError = "denied" | "other";
const idpErrorOf = (error: string): IdpError => (error === "access_denied" ? "denied" : "other");

export type AuthClient = Pick<UserManager, "getUser" | "signinRedirect" | "signinRedirectCallback" | "signinSilent" | "removeUser">;

export type BootDeps = {
  fetch: typeof fetch;
  // assign は、サインインを最初からやり直すときに Cognito の /logout へ移る
  location: Pick<Location, "href" | "reload" | "assign">;
  history: Pick<History, "replaceState">;
  // 前の版のフロントが置いた token を消すのと、ログインをつなぐ戻りの認可コードをつなぐ流れのキャッシュへ保存するのに触る
  sessionStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  // 別のウィンドウで開いた GitHub からの戻りを渡す、開いた元のタブと、渡した後に自分を閉じる操作。ダミーでも渡す
  opened?: { readonly opener: Parameters<typeof handGithubReturn>[0]; close(): void };
  createAuth: (config: WebConfig) => AuthClient;
  // 認証のクライアントの userStore と同じ、暗号化したログインのキャッシュ
  loginStore: Pick<
    LoginStore,
    "confirmSignin" | "compareSession" | "readSession" | "readFingerprintTag" | "writeRefreshed" | "deleteLoginRow" | "purgeExpiredLogin"
  >;
  // サインアウトか連携の解除の途中のフラグ。watch は、ほかのタブがフラグを置いたら呼ぶ
  signoutFlag: { present: () => boolean; watch: (onFlag: () => void) => () => void };
  // 本番の配信でだけ渡す。登録の失敗は起動を止めない
  serviceWorker?: { register: (config: WebConfig) => Promise<void>; failed: (error: unknown) => void };
  // サインアウトと連携の解除の手順の部品。無ければ（ダミー）途中のフラグと /signed-out を扱わない
  signout?: (config: WebConfig) => SignoutPort;
};

export type BootState =
  | { kind: "config_unavailable" }
  | { kind: "login_waiting" }
  // IdP を選ぶサインインのページ。failed は、直前のサインインを終えられなかった。idpError は、IdP か Cognito が断って戻した理由。
  // restart は、Cognito の /logout を通して IdP の選択の記憶を消し、最初のサインインのページへ戻す（#1157。ダミーでは無い）
  // moved は、フロントを独自のドメインへ移した設置（フロントの設定の値の origin_moved）で、古い URL から移ってきた（印のクエリがある）ときだけ真。
  // サインインのページが知らせを出す（#718）
  | {
      kind: "signin";
      idps: readonly Idp[];
      signin: (idp: Idp) => Promise<void>;
      restart?: () => Promise<void>;
      failed?: boolean;
      idpError?: IdpError;
      moved?: true;
    }
  // サインアウトか連携の解除の途中のフラグがある、または /signed-out を開いた。利用者のデータを読まずに手順を続ける
  | { kind: "signing_out"; port: SignoutPort; idps: readonly Idp[]; signin: (idp: Idp) => Promise<void> }
  // 初めて見るログインでサインインした（#720）。利用者はまだ無く、token はメモリにだけある。
  // start は「新しく始める」で、利用者を作って次の状態を返す。back は token を捨ててサインインのページへ戻す
  | { kind: "first_signin"; start: () => Promise<BootState>; back: () => Promise<BootState> }
  // 戻り先の処理
  | { kind: "returning"; target: ReturnKind; error?: string; retry?: () => Promise<void> }
  // ログインのキャッシュはあるが、token を取り直せず、端末のキャッシュでも始められない。読み直してやり直す
  | { kind: "restore_unavailable" }
  // relogin は、このタブのキャッシュを消してサインインし直す。linkReturn はログインをつなぐ戻りの検索の値で、R14 が受ける
  | {
      kind: "ready";
      self: SelfResult;
      idps: readonly Idp[];
      // この端末を通知先に足すときに使う公開鍵（フロントの設定の値の web_push_public_key）
      webPushPublicKey?: string;
      relogin: (idp?: Idp) => Promise<void>;
      api: ApiSource;
      signout?: SignoutPort;
      linkReturn?: string;
    };

/** API の出所。フロントの送信の口はここから API の URL と、送るセッションと、フロントを開いたセッションを受ける */
export type ApiSource = {
  baseUrl: string;
  // 呼ぶたびに認証のクライアントを読み直し、期限切れなら取り直す。ログインのキャッシュが無いか、サインアウトの途中なら null。
  // 一時の失敗で取り直せなければ SessionUnavailableError を投げる
  session: () => Promise<ApiSession | null>;
  // 期限によらず token を取り直す（401 を受けた後）。取り直せたら真
  refresh: () => Promise<boolean>;
  // ready を返したときのセッション。利用者の ID は API が決めた値（端末のデータの持ち主と同じ）。
  // token の claim を読めなければ、どのセッションとも一致しない空の値
  opened: SessionOwner;
  // サインインし直すために、キャッシュを消して認可の頁へ移っている途中か。途中で読み直すと、その移動を打ち消す
  leaving?: () => boolean;
};

const BASE = "https://base.invalid";

// サインインの後に戻す先は、同じ配信元のルートマップの path だけにする。サインインのページ（R1）へは戻さず、
// オーガナイザー（R2）を開く（web-routes.md の「手数の目標」の「サインインから」）
function returnPath(state: unknown): string {
  const to = typeof state === "object" && state !== null && "returnTo" in state ? state.returnTo : undefined;
  if (typeof to !== "string" || !to.startsWith("/") || to.includes("\\")) return "/";
  const url = new URL(to, BASE);
  const back = url.origin === BASE && isMapPath(url.pathname) && url.pathname !== routePath("R1");
  return back ? `${url.pathname}${url.search}` : "/";
}

// 利用者の値を読まずに始めたときの、自分の利用者の結果の理由（つながらないまま、端末のキャッシュで始めた）
export const SELF_OFFLINE = "network_error";

// どのセッションとも一致しない値。利用者の ID も指紋（SHA-256 の 16 進）も空にはならない
const NO_SESSION: SessionOwner = { userId: "", fingerprint: "" };

// 署名は API が検証する。ここでは指紋の元の項目を読むだけ。読めなければ null
async function fingerprintOfToken(accessToken: string): Promise<string | null> {
  try {
    const base64 = (accessToken.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
    const claims = JSON.parse(atob(base64)) as Record<string, unknown>;
    const { sub, origin_jti } = claims;
    if (typeof sub !== "string" || typeof origin_jti !== "string" || sub === "") return null;
    return await sessionFingerprint(sub, origin_jti);
  } catch {
    return null;
  }
}

/** 呼ぶたびに getUser を読み、期限の切れていない利用者の token とセッションの指紋を返す。起動の中で使い、テストが確かめるために書き出す @internal */
export function apiSessionOf(auth: Pick<AuthClient, "getUser">, userId: string): () => Promise<ApiSession | null> {
  return async () => {
    const user = await auth.getUser();
    if (!user || user.expired) return null;
    const fingerprint = await fingerprintOfToken(user.access_token);
    return fingerprint === null ? null : { accessToken: user.access_token, userId, fingerprint };
  };
}

const log = createLogger({ request_id: "-", fn: "web", endpoint: "web" });
const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");

// サインインの戻りの token で sessions.create を送り、受け入れた成功だけをログインのキャッシュへ確定する。
// dropped は照合が外れた（送らないか、成功を捨てた）。端末のフラグとキャッシュは書き換えない。
// first_signin は初めて見るログインで、利用者を作らなかった。startNew で送ると利用者を作る
type Confirmed = "accepted" | "dropped" | "failed" | "first_signin";
async function confirmSession(deps: BootDeps, apiUrl: string, token: string, startNew = false): Promise<Confirmed> {
  const sent = await fingerprintOfToken(token);
  if (sent === null) return "failed";
  // サインインの戻りの記録。このタブのメモリにだけ持ち、サインアウトが始まったら捨てて戻さない
  let returnRecord: string | null = sent;
  const stop = deps.signoutFlag.watch(() => {
    returnRecord = null;
  });
  const accepts = async () => {
    const relation = await deps.loginStore.compareSession(sent);
    const cache = relation === "none" ? null : relation === "same" ? sent : "other";
    return acceptSignin({ flagged: deps.signoutFlag.present(), returnRecord, sent, cache }).accept;
  };
  try {
    // 照合と送信の開始は錠の中で行い、応答は錠を放してから待つ
    const sending = await withSigninLock(async () =>
      (await accepts()) ? { reply: createSession(apiUrl, token, newIdempotencyKey(createClock()), deps.fetch, startNew) } : null,
    );
    if (sending === null) return "dropped";
    const reply = await sending.reply;
    if (reply.kind === "first_signin") return "first_signin";
    if (reply.kind !== "ok") return "failed";
    return await withSigninLock(async () => {
      if (!(await accepts())) return "dropped";
      await deps.loginStore.confirmSignin(reply.userId);
      return "accepted";
    });
  } catch (error) {
    log.warn("サインインを確定できない", { error: errorName(error) });
    return "failed";
  } finally {
    stop();
  }
}

// 起動の 1 周の間、どの段でも使う部品と値
type Flow = {
  readonly deps: BootDeps;
  readonly config: WebConfig;
  readonly auth: AuthClient;
  readonly port: SignoutPort | undefined;
  readonly url: URL;
  readonly arrivedMoved: boolean;
  readonly refreshToken: () => Promise<Refreshed>;
  // サインインの後に開く先。戻り先の処理が決め直す
  here: string;
};

// 古い URL から移ってきた印（#718）。知らせは移ってきた 1 度だけ出すので、読んだら URL から消す
function takeMovedMark(url: URL, history: BootDeps["history"]): boolean {
  if (!url.searchParams.has(ORIGIN_MOVED_QUERY)) return false;
  url.searchParams.delete(ORIGIN_MOVED_QUERY);
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  return true;
}

const redirect = (flow: Flow, idp?: Idp, chooseAccount = false) =>
  flow.auth.signinRedirect({
    state: { returnTo: flow.here },
    ...(chooseAccount ? { prompt: "select_account" } : {}),
    ...(idp === undefined ? {} : { extraQueryParams: { identity_provider: IDP_PROVIDER_NAMES[idp] } }),
  });

// サインインの流れは、錠を取ってフラグが無いことを確かめてから始める
const unlessSigningOut = ({ deps }: Flow) => withSigninLock(async () => !deps.signoutFlag.present());

async function startSignin(flow: Flow, idp: Idp, chooseAccount = false): Promise<void> {
  if (await unlessSigningOut(flow)) await redirect(flow, idp, chooseAccount);
}

// サインインの途中で IdP の側に止められた後に、最初からやり直す。Cognito の /logout が IdP の選択の記憶を消し、
// 専用の戻り先（/signed-out）がサインインのページを出す。サインアウトの途中のフラグがあれば、そちらの手順に任せる
async function restartSignin(flow: Flow): Promise<void> {
  const { deps, config } = flow;
  if (await unlessSigningOut(flow)) deps.location.assign(cognitoLogoutUrl(config.authority, config.client_id, deps.location.href));
}

function toSignin(flow: Flow, notice: { failed?: true; idpError?: IdpError } = {}): BootState {
  const { config, port, arrivedMoved } = flow;
  return {
    kind: "signin",
    idps: config.idps,
    signin: (idp) => startSignin(flow, idp),
    ...(port === undefined ? {} : { restart: () => restartSignin(flow) }),
    ...notice,
    ...(config.origin_moved === true && arrivedMoved ? { moved: true as const } : {}),
  };
}

// refresh token での取り直し。gone はキャッシュが無いか使えず消した、changed は取り直しの間にフラグかキャッシュが替わった。
// 並んで頼まれた取り直しは 1 回にまとめる
type Refreshed = "ok" | "gone" | "changed" | "temporary";
function tokenRefresher(deps: BootDeps, auth: AuthClient): () => Promise<Refreshed> {
  let refreshing: Promise<Refreshed> | null = null;

  async function refreshOnce(): Promise<Refreshed> {
    const tag = await deps.loginStore.readFingerprintTag();
    if (tag === null) return "gone";
    // この設定で読めないキャッシュは、取り直しに使えない
    if (!(await auth.getUser())?.refresh_token) {
      await deps.loginStore.deleteLoginRow(tag);
      return "gone";
    }
    try {
      await auth.signinSilent();
    } catch (error) {
      if (error instanceof ErrorResponse && error.error === "invalid_grant") {
        await deps.loginStore.deleteLoginRow(tag);
        return "gone";
      }
      log.warn("token を取り直せない", { error: errorName(error) });
      return "temporary";
    }
    return (await deps.loginStore.writeRefreshed(tag)) === "written" ? "ok" : "changed";
  }

  return () =>
    (refreshing ??= refreshOnce().finally(() => {
      refreshing = null;
    }));
}

// このセッションのログインのキャッシュだけを消す。別のセッションのキャッシュは残す
async function dropCache({ deps }: Flow, fingerprint: string): Promise<"none" | "same" | "other"> {
  const relation = await deps.loginStore.compareSession(fingerprint);
  if (relation === "same") {
    const tag = await deps.loginStore.readFingerprintTag();
    if (tag !== null) await deps.loginStore.deleteLoginRow(tag);
  }
  return relation;
}

async function ready(flow: Flow, token: string): Promise<BootState> {
  const { deps, config, auth } = flow;
  const self = await readSelf(config.api_url, token, deps.fetch);
  const fingerprint = await fingerprintOfToken(token);
  const cached = await deps.loginStore.readSession();
  const opened: SessionOwner = fingerprint === null || cached === null ? NO_SESSION : { userId: cached.userId, fingerprint };
  if (self.kind === "unauthorized") {
    // このセッションでは API を使えない。キャッシュを残すと次の起動も同じになるので消す
    await withSigninLock(() => dropCache(flow, opened.fingerprint));
    await auth.removeUser();
    return toSignin(flow, { failed: true });
  }
  return readyWith(flow, self, opened);
}

function readyWith(flow: Flow, self: SelfResult, opened: SessionOwner): Extract<BootState, { kind: "ready" }> {
  const { deps, config, auth, port } = flow;
  let leaving = false;
  const relogin = async (idp?: Idp) => {
    // フロントの読み書きが重ねて求めたときは、先に始めた移動に任せる
    if (leaving && idp === undefined) return;
    leaving = true;
    try {
      const next = await withSigninLock(async () => {
        if (deps.signoutFlag.present()) return "stay";
        return (await dropCache(flow, opened.fingerprint)) === "other" ? "reload" : "redirect";
      });
      // 別のタブがサインインし直した後は、そのキャッシュに触れず、読み直して従う
      if (next === "reload") deps.location.reload();
      if (next !== "redirect") return;
      await auth.removeUser();
      await redirect(flow, idp);
    } finally {
      // 移れなかったか、認可の頁から戻った
      leaving = false;
    }
  };
  const api: ApiSource = {
    baseUrl: config.api_url,
    session: sessionSource(flow, opened, () => leaving),
    refresh: async () => (await flow.refreshToken()) === "ok",
    opened,
    leaving: () => leaving,
  };
  return { kind: "ready", self, idps: config.idps, ...(config.web_push_public_key === undefined ? {} : { webPushPublicKey: config.web_push_public_key }), relogin, api, ...(port === undefined ? {} : { signout: port }) };
}

// フロントが送るたびに呼ぶセッションの出所。access token の期限が切れていれば取り直してから返す
function sessionSource(flow: Flow, opened: SessionOwner, leaving: () => boolean): ApiSource["session"] {
  const { deps, auth } = flow;
  const read = apiSessionOf(auth, opened.userId);
  return async () => {
    const now = await read();
    if (now !== null || deps.signoutFlag.present() || leaving()) return now;
    const result = await flow.refreshToken();
    if (result === "ok") return read();
    if (deps.signoutFlag.present() || leaving()) return null;
    // 取り直しでは続けられない。読み直すと、キャッシュの無い起動としてサインインのページを出す。貯めた操作は残る
    if (result === "gone") {
      deps.location.reload();
      return null;
    }
    throw new SessionUnavailableError(opened);
  };
}

// 端末のログインのキャッシュから、refresh token で token を取り直して始める。つながらずに取り直せなければ、
// 端末の写しを読めるように token の無いまま始める。needToken のときは始めず、読み直しを待つ
async function fromCache(flow: Flow, needToken = false): Promise<BootState> {
  const { deps, auth } = flow;
  if (deps.signoutFlag.present()) return toSignin(flow);
  await deps.loginStore.purgeExpiredLogin(createClock().epochMs());
  const cached = await deps.loginStore.readSession();
  if (cached === null) return toSignin(flow);
  const result = await flow.refreshToken();
  if (result === "gone" || deps.signoutFlag.present()) return toSignin(flow);
  if (result === "temporary" && !needToken && cached.fingerprint !== undefined) {
    return readyWith(flow, { kind: "error", reason: SELF_OFFLINE }, { userId: cached.userId, fingerprint: cached.fingerprint });
  }
  if (result !== "ok") return { kind: "restore_unavailable" };
  const user = await auth.getUser();
  return user ? ready(flow, user.access_token) : toSignin(flow);
}

async function settle(flow: Flow, token: string, confirmed: Confirmed): Promise<BootState> {
  const { deps, config, auth } = flow;
  if (confirmed === "accepted") return ready(flow, token);
  // 初めて見るログイン。利用者を作らずに案内し、「新しく始める」を選んだときだけ作る（#720）
  if (confirmed === "first_signin") {
    return {
      kind: "first_signin",
      start: async () => settle(flow, token, await confirmSession(deps, config.api_url, token, true)),
      back: async () => {
        await auth.removeUser();
        return toSignin(flow);
      },
    };
  }
  // 確定しなかった token はメモリから捨てる
  await auth.removeUser();
  if (confirmed === "failed") return toSignin(flow, { failed: true });
  // 照合が外れたときは、端末の今の状態（フラグ・キャッシュ）に従う
  return fromCache(flow);
}

// ログインをつなぐ戻り。通常のサインインの戻りより先に見て、認可コードと state は signinRedirectCallback へ渡さない
// （連携の state はサーバーが作り、通常のサインインの状態のキャッシュに無い）
async function returnFromLink(flow: Flow): Promise<BootState> {
  const { deps, url } = flow;
  // 認可コードを先にキャッシュへ保存し、URL を置き換えた後や読み込みの途中の再読み込みでも交換を送れるようにする
  // （保存→履歴の置き換え→交換の順）
  keepLinkReturn(deps.sessionStorage, url.search);
  const state = await fromCache(flow, true);
  // token を取り直せない間は、読み直して続けられるように URL を保つ
  if (state.kind === "restore_unavailable") return state;
  // 認可コードを履歴と再読み込みに残さない。確認のダイアログはサインイン方法の項目の中に出るので、その項目を開いた R14 へ置き換える
  // （閉じた項目の中で開くと、見えないダイアログがフロントを操作できなくする）
  deps.history.replaceState(null, "", `${routePath("R14")}?item=logins`);
  return state.kind === "ready" ? { ...state, linkReturn: url.search } : state;
}

// GitHub App を結ぶ戻り。つなぐ戻りと同じく、保存 → 履歴の置き換えの順にし、code と state を signinRedirectCallback へ渡さない。
// 始めたチームの R9 の GitHub との接続の項目が、保存した値を受け取って続ける
async function returnFromGithub(flow: Flow): Promise<BootState> {
  const { deps, url } = flow;
  flow.here = keepGithubReturn(deps.sessionStorage, url.search);
  // 別のウィンドウで開いた GitHub からの戻りは、開いた元のタブが続ける
  if (flow.here === "/" && deps.opened !== undefined && handGithubReturn(deps.opened.opener, url.search)) deps.opened.close();
  return resumeHere(flow);
}

// コネクタの相手の許可のページからの戻り。同じく保存 → 履歴の置き換えの順にし、始めたページ（「プラグイン」か、Google につなぐページ）が受け取って続ける
async function returnFromConnector(flow: Flow): Promise<BootState> {
  const team = keepConnectorReturn(flow.deps.sessionStorage, flow.url.search);
  flow.here = team === null ? pluginsPath : connectGooglePath(team);
  return resumeHere(flow);
}

// 戻りの値を保存した後に、続けるページへ履歴を置き換える。token を取り直せない間は、読み直して続けられるように URL を保つ
async function resumeHere(flow: Flow): Promise<BootState> {
  const state = await fromCache(flow, true);
  if (state.kind === "restore_unavailable") return state;
  flow.deps.history.replaceState(null, "", flow.here);
  return state;
}

async function returnFromSignin(flow: Flow): Promise<BootState> {
  const { deps, config, auth, url } = flow;
  flow.here = "/";
  let token: string;
  try {
    const user = await auth.signinRedirectCallback(url.href);
    token = user.access_token;
    flow.here = returnPath(user.state);
  } catch {
    // IdP か Cognito が断った戻り。理由と、別のアカウントか別の IdP で入り直す道を、サインインのページに出す
    const refused = url.searchParams.get("error");
    if (refused !== null) {
      const idpError = idpErrorOf(refused);
      log.info("IdP がサインインを断った", { reason: idpError });
      return toSignin(flow, { idpError });
    }
    return { kind: "returning", target: "return:signin", error: "login_failed", retry: async () => deps.location.reload() };
  } finally {
    // 認可コードを履歴と再読み込みに残さない
    deps.history.replaceState(null, "", flow.here);
  }
  return settle(flow, token, await confirmSession(deps, config.api_url, token));
}

export async function boot(deps: BootDeps): Promise<BootState> {
  let config: WebConfig;
  try {
    config = await loadRuntimeConfig(deps.fetch);
  } catch {
    return { kind: "config_unavailable" };
  }
  rememberServiceVersion(config.service_version);
  const worker = deps.serviceWorker;
  // 保存の完了を待つと最初のページが遅れるので、待たない
  if (worker !== undefined) void worker.register(config).catch(worker.failed);
  // 前の版のフロントのキャッシュは、読まずに消す
  deps.sessionStorage.removeItem(legacyUserKey(config));
  if (!config.login_ready) return { kind: "login_waiting" };

  const url = new URL(deps.location.href);
  const arrivedMoved = takeMovedMark(url, deps.history);
  const target = matchReturn(url);
  const port = deps.signout?.(config);
  if (target === "return:signout" && port === undefined) return { kind: "returning", target };

  const auth = deps.createAuth(config);
  const flow: Flow = { deps, config, auth, port, url, arrivedMoved, refreshToken: tokenRefresher(deps, auth), here: returnPath({ returnTo: `${url.pathname}${url.search}` }) };
  // 途中のフラグは、どの経路で開いても、サインインと利用者のデータを出す前に読む（signin.md の「サインアウト」）
  if (port !== undefined && (target === "return:signout" || deps.signoutFlag.present())) {
    // 専用の戻り先（/signed-out）からのサインイン。Google は前に選んだアカウントを覚え、断ったアカウントでも選択の画面を出さずに
    // 使い続けるので、アカウントを選ばせる（#1157）
    return { kind: "signing_out", port, idps: config.idps, signin: (idp) => startSignin(flow, idp, idp === "google") };
  }
  if (target === "return:link") return returnFromLink(flow);
  if (target === "return:github") return returnFromGithub(flow);
  if (target === "return:connector") return returnFromConnector(flow);
  if (target === "return:signin") return returnFromSignin(flow);
  return fromCache(flow);
}

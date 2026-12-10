import { createOperationClient, httpTransport, type Transport } from "@nd-factory/contracts/client";
import { newCodeVerifier } from "@nd-factory/core/ids";
import type { Logger } from "@nd-factory/core/log";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import type { Connectivity } from "../offline/connectivity.ts";
import { tagOf } from "../offline/crypto.ts";
import { DB_NAME, type DeviceDb, readOwner } from "../offline/db.ts";
import { deleteDeviceData, recordDiscardConfirmation, settleForSignout } from "../offline/erase.ts";
import { type LoginStore, sessionFingerprint } from "../offline/login-store.ts";
import { createPendingStore } from "../offline/pending-store.ts";
import { withSigninLock } from "../offline/quarantine.ts";
import { flagPresent, readFlag, SIGNOUT_FLAG_KEY, type SignoutFlag, UNLINK_FLAG_KEY, updateFlag } from "../offline/signout-flag.ts";
import { resumeActionOf, unlinkOutcomeOf } from "../offline/unlink-outcome.ts";

// サインアウトと、今のログインの連携の解除の手順（画面の文書の「サインアウトで消す」）。
// どちらもサインインの錠を持って進め、段を localStorage のフラグに残す。タブを閉じても、フラグの段から続ける。
// 解除とサインアウトのリクエストは、画面の送信の口（401 の共通の扱い）を通さず、ここで応答を分ける。
// ブラウザーと Cognito の部品は deps から受ける

/** 今のログインの logins.delete のアイテム。result_only は送り直すときに足す */
export type UnlinkItem = { idp: "google" | "github"; subject: string; bound_auth_time: string; idempotency_key: string };

export type UnlinkResult =
  // サインインのまま。画面は一覧を読み直して messages を出す
  | { kind: "kept"; messages: readonly MessageKey[] }
  // サインアウトの手順へ移った
  | { kind: "signed_out" }
  // ほかのタブが先に進めたので、何もせずに止めた
  | { kind: "stopped" }
  // 送る前に止まった（保存できない・token が無い）か、途中で続けられなくなった
  | { kind: "unavailable" };

/** 完了の後のサインインの画面に出す告知。reason は文の {{reason}} へ差し込む文のキー @internal */
export type SignoutNotice = { key: MessageKey; reason?: MessageKey };

export type SignoutDeps = {
  apiUrl: string;
  // Cognito のドメインと、アプリのクライアントの ID
  authority: string;
  clientId: string;
  // 起動の組み立てが渡す送信の関数。大域の fetch はここでは読まない
  fetchFn: typeof fetch;
  location: { href: string; assign: (url: string) => void };
  history: Pick<History, "replaceState">;
  sessionStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">;
  openDb: () => Promise<DeviceDb>;
  loginStore: Pick<LoginStore, "compareSession">;
  // このタブのメモリの access token。期限を過ぎていても返す
  memoryToken: () => Promise<string | null>;
  // ログインのキャッシュの refresh token で取り直す。gone は恒久に得られない
  refreshToken: () => Promise<{ kind: "token"; token: string } | { kind: "temporary" } | { kind: "gone"; invalidGrant: boolean }>;
  // 解除のフラグを外した後、サインインを続けるときに呼ぶ。フラグの間に取り直した同じセッションの token を、通常の送信に引き継ぐ
  keepRefreshed: () => Promise<void>;
  // ログインのキャッシュの refresh token を Cognito で取り消す。unavailable はキャッシュが無いか読めない
  revokeRefreshToken: () => Promise<"revoked" | "temporary" | "unavailable">;
  // この端末の Web Push の購読を外す。token があれば、サーバーの通知先からも外す
  removePush: (token: string | null) => Promise<void>;
  // 確認のダイアログで、利用者が捨てると確認した操作
  confirmedDiscards: string[];
  // ほかのタブへ「サインアウトを始めた」を知らせる
  broadcast: () => void;
  // このタブの access token・復号した写し・鍵の参照・ログインをつなぐ流れのキャッシュを捨てる
  forgetMemory: () => void;
  connectivity: Connectivity;
  wait: (ms: number) => Promise<void>;
  now: () => number;
  // 進み具合の文を出す
  show: (message: MessageKey) => void;
  // /logout を 3 回続けても終わらない。retry は利用者が「もう一度試す」を押したときだけ呼ぶ
  stuck: (retry: () => Promise<void>) => void;
  // 完了。サインインの画面へ移り、告知を出す
  completed: (notices: readonly SignoutNotice[]) => void;
  // ほかのタブが先に進めた。端末の今の状態（フラグ・キャッシュ）に従う
  superseded: () => void;
  log: Pick<Logger, "info" | "warn">;
};

/** 画面が受け持つ、進みと完了の出し方 */
export type SignoutUi = Pick<SignoutDeps, "show" | "stuck" | "completed" | "superseded">;

/** 起動の組み立てが作る、画面の外の部品。discardable は確認のダイアログに出す、捨てる操作の印の一覧を読む */
export type SignoutPort = Omit<SignoutDeps, keyof SignoutUi | "confirmedDiscards"> & { discardable: () => Promise<string[]> };

type Signout = Extract<SignoutFlag, { kind: "signout" }>;
type Unlink = Extract<SignoutFlag, { kind: "unlink" }>;

const SIGNED_OUT_PATH = "/signed-out";
// このタブが 6. と 7. の遷移に使った使い捨ての値
const NONCE_KEY = "nd.signout.nonce";
const MAX_LOGOUT_ATTEMPTS = 3;
const REVOKE_RETRIES = 3;
const BLOCKED_NOTICE_MS = 3_000;
const MAX_WAIT_MS = 30_000;

// ほかのタブが先に進めた
class Superseded extends Error {
  override name = "Superseded";
}

const errorName = (error: unknown) => (error instanceof Error ? error.name : "unknown");

// 署名は API が検証する。ここでは指紋と期限の元の項目を読むだけ。読めなければ null
function claimsOf(token: string): { sub: string; origin_jti: string; exp?: unknown } | null {
  try {
    const base64 = (token.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
    const claims = JSON.parse(atob(base64)) as Record<string, unknown>;
    const { sub, origin_jti, exp } = claims;
    return typeof sub === "string" && typeof origin_jti === "string" ? { sub, origin_jti, exp } : null;
  } catch {
    return null;
  }
}

async function fingerprintOf(token: string): Promise<string | null> {
  const claims = claimsOf(token);
  return claims === null ? null : sessionFingerprint(claims.sub, claims.origin_jti);
}

// 開くと空のデータベースができるので、読むだけの所では先に有無を確かめる
const deviceDbExists = async () => (await indexedDB.databases()).some((db) => db.name === DB_NAME);

async function withDb<T>(deps: SignoutDeps, fn: (db: DeviceDb) => Promise<T>): Promise<T> {
  const db = await deps.openDb();
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

// 解除のキャッシュとサインアウトの証。無い・読めない・別のセッションのものは null
async function readPending(deps: SignoutDeps, id: "signout-proof" | "unlink-item", fingerprint: string): Promise<unknown> {
  if (!(await deviceDbExists())) return null;
  try {
    return await withDb(deps, async (db) => {
      const found = await createPendingStore({ db }).read(id);
      const keys = await readOwner(db);
      if (found === null || found === "unreadable" || keys === null) return null;
      return found.fingerprintTag === (await tagOf(keys.tagKey, fingerprint)) ? found.value : null;
    });
  } catch (error) {
    deps.log.warn("端末の保存した値を読めない", { id, error: errorName(error) });
    return null;
  }
}

// 書いた後に読み直して確かめる
async function writePending(deps: SignoutDeps, id: "signout-proof" | "unlink-item", value: unknown, fingerprint: string): Promise<boolean> {
  try {
    await withDb(deps, (db) => createPendingStore({ db }).put(id, value, fingerprint));
  } catch (error) {
    deps.log.warn("端末に保存できない", { id, error: errorName(error) });
    return false;
  }
  return JSON.stringify(await readPending(deps, id, fingerprint)) === JSON.stringify(value);
}

async function online(deps: SignoutDeps): Promise<void> {
  if (deps.connectivity.online()) return;
  deps.show("signout.offline");
  await new Promise<void>((resolve) => {
    const stop = deps.connectivity.subscribe(() => {
      if (!deps.connectivity.online()) return;
      stop();
      resolve();
    });
  });
}

const pause = (deps: SignoutDeps, tried: number, retryAfterMs: number | null = null) =>
  deps.wait(retryAfterMs ?? Math.min(1000 * 2 ** tried, MAX_WAIT_MS));

type Reply = { ok: true; item: unknown } | { ok: false; status: number; reason: string; retryAfterMs: number | null };

// 渡した token でそのまま 1 回だけ送る。token・冪等キーはログに出さない
async function call(deps: SignoutDeps, name: "sessions.delete" | "logins.delete" | "users.get", item: object, token: string): Promise<Reply> {
  let status = 0;
  let retryAfterMs: number | null = null;
  const fetchFn: typeof fetch = async (input, init) => {
    const response = await deps.fetchFn(input, init);
    const seconds = Number(response.headers.get("retry-after") ?? Number.NaN);
    if (Number.isFinite(seconds)) retryAfterMs = seconds * 1000;
    return response;
  };
  const http = httpTransport({ baseUrl: deps.apiUrl.replace(/\/+$/, ""), fetch: fetchFn, token: async () => token });
  const transport: Transport = async (op, items) => {
    const response = await http(op, items);
    status = response.status;
    return response;
  };
  const failed = (code: number, reason: string): Reply => {
    deps.log.warn("サインアウトの呼び出しが失敗した", { operation: name, status: code, reason });
    return { ok: false, status: code, reason, retryAfterMs };
  };
  try {
    const result = await createOperationClient(transport).call(name, [item as never]);
    // 401 は、本文の形を読めなくても認証の失敗として扱う
    if (!result.ok) return failed(status === 200 ? 0 : status, result.reason);
    const first = result.results[0] as { ok: true; item: unknown } | { ok: false; status: number; reason: string };
    return first.ok ? { ok: true, item: first.item } : failed(first.status, first.reason);
  } catch {
    return failed(0, "network_error");
  }
}

type Attempt<T> = { kind: "done"; value: T } | { kind: "next" } | { kind: "retry"; retryAfterMs: number | null };

// 画面の文書の「サインアウトの証」の順（メモリ・証・取り直し）で、フラグと同じセッションの token を試す。
// next は次の候補へ進み、retry は同じ候補で間を空けて試し直す
async function tryTokens<T>(
  deps: SignoutDeps,
  o: {
    fingerprint: string;
    // 期限を過ぎた証を使ってよいのは sessions.delete だけ
    allowExpired: boolean;
    // 最初に試す token
    first?: string;
    check: () => Promise<void>;
    attempt: (token: string) => Promise<Attempt<T>>;
  },
): Promise<{ kind: "done"; value: T } | { kind: "exhausted"; invalidGrant: boolean }> {
  type Got = Awaited<ReturnType<SignoutDeps["refreshToken"]>>;
  const found = (token: string | null): Got => (token === null ? { kind: "gone", invalidGrant: false } : { kind: "token", token });
  const sources: (() => Promise<Got>)[] = [
    ...(o.first === undefined ? [] : [async () => found(o.first!)]),
    async () => found(await deps.memoryToken()),
    async () => {
      const proof = await readPending(deps, "signout-proof", o.fingerprint);
      if (typeof proof !== "string") return found(null);
      const exp = claimsOf(proof)?.exp;
      return found(!o.allowExpired && typeof exp === "number" && exp * 1000 <= deps.now() ? null : proof);
    },
    () => deps.refreshToken(),
  ];
  let invalidGrant = false;
  for (const source of sources) {
    for (let tried = 0; ; tried += 1) {
      await online(deps);
      await o.check();
      const got = await source();
      if (got.kind === "temporary") {
        await pause(deps, tried);
        continue;
      }
      if (got.kind === "gone") {
        invalidGrant ||= got.invalidGrant;
        break;
      }
      if ((await fingerprintOf(got.token)) !== o.fingerprint) break;
      await o.check();
      const result = await o.attempt(got.token);
      if (result.kind === "done") return result;
      if (result.kind === "next") break;
      await pause(deps, tried, result.retryAfterMs);
    }
  }
  return { kind: "exhausted", invalidGrant };
}

// 段を打つ前と進める前の照合。フラグがあり、ID が同じで、ログインのキャッシュがあれば同じセッションのもの
async function checkFlag<K extends SignoutFlag["kind"]>(deps: SignoutDeps, kind: K, id: string): Promise<Extract<SignoutFlag, { kind: K }>> {
  const flag = await readFlag();
  if (flag === null || flag.kind !== kind || flag.id !== id) throw new Superseded();
  if ((await deviceDbExists()) && (await deps.loginStore.compareSession(flag.fingerprint)) === "other") throw new Superseded();
  return flag as Extract<SignoutFlag, { kind: K }>;
}

async function record(deps: SignoutDeps, id: string, change: Partial<Signout>): Promise<Signout> {
  await checkFlag(deps, "signout", id);
  return (await updateFlag((flag) => ({ ...(flag as Signout), ...change }))) as Signout;
}

const newSignoutFlag = (fingerprint: string, now: number, over: Partial<Signout> = {}): Signout => ({
  kind: "signout",
  id: newCodeVerifier(),
  fingerprint,
  step: "proof",
  started_at: new Date(now).toISOString(),
  nonce: null,
  logout_attempts: 0,
  api_revoke: null,
  cognito_revoke: null,
  unlink_result: null,
  unlink_reason: null,
  ...over,
});

async function prepareProof(deps: SignoutDeps, flag: Signout): Promise<void> {
  const { id, fingerprint } = flag;
  if (flag.api_revoke === "confirmed" || typeof (await readPending(deps, "signout-proof", fingerprint)) === "string") {
    await record(deps, id, { step: 1 });
    return;
  }
  const memory = await deps.memoryToken();
  let token = memory !== null && (await fingerprintOf(memory)) === fingerprint ? memory : null;
  let invalidGrant = false;
  for (let tried = 0; token === null; tried += 1) {
    await online(deps);
    await checkFlag(deps, "signout", id);
    const got = await deps.refreshToken();
    if (got.kind === "temporary") {
      await pause(deps, tried);
      continue;
    }
    if (got.kind === "gone") invalidGrant = got.invalidGrant;
    else if ((await fingerprintOf(got.token)) === fingerprint) token = got.token;
    break;
  }
  if (token === null) {
    await record(deps, id, { step: 1, api_revoke: "unconfirmed", ...(invalidGrant ? { cognito_revoke: "already_ended" } : {}) });
    return;
  }
  // 書けなくても進む。再開のたびにこの段で止まらないようにする
  await writePending(deps, "signout-proof", token, fingerprint);
  await record(deps, id, { step: 1 });
}

async function removePush(deps: SignoutDeps, flag: Signout): Promise<void> {
  const proof = async () => (await deps.memoryToken()) ?? ((await readPending(deps, "signout-proof", flag.fingerprint)) as string | null);
  const token = flag.api_revoke === "confirmed" ? null : await proof();
  try {
    await deps.removePush(token !== null && (await fingerprintOf(token)) === flag.fingerprint ? token : null);
  } catch (error) {
    // サーバーは、次に送ろうとして購読の失効を受けたときに外す
    deps.log.warn("通知先を外せない", { error: errorName(error) });
  }
  await record(deps, flag.id, { step: 2 });
}

async function deleteSession(deps: SignoutDeps, flag: Signout): Promise<void> {
  if (flag.api_revoke !== null) {
    await record(deps, flag.id, { step: 4 });
    return;
  }
  const result = await tryTokens<null>(deps, {
    fingerprint: flag.fingerprint,
    allowExpired: true,
    check: async () => void (await checkFlag(deps, "signout", flag.id)),
    attempt: async (token) => {
      const reply = await call(deps, "sessions.delete", {}, token);
      if (reply.ok || (reply.status === 401 && reply.reason === "session_ended")) return { kind: "done", value: null };
      return reply.status === 401 ? { kind: "next" } : { kind: "retry", retryAfterMs: reply.retryAfterMs };
    },
  });
  if (result.kind === "done") {
    await record(deps, flag.id, { step: 4, api_revoke: "confirmed" });
    return;
  }
  await record(deps, flag.id, { step: 4, api_revoke: "unconfirmed", ...(result.invalidGrant ? { cognito_revoke: "already_ended" } : {}) });
}

async function revokeRefresh(deps: SignoutDeps, flag: Signout): Promise<void> {
  let result: "revoked" | "temporary" | "unavailable" = "temporary";
  for (let tried = 0; result === "temporary" && tried <= REVOKE_RETRIES; tried += 1) {
    if (tried > 0) await pause(deps, tried - 1);
    await online(deps);
    await checkFlag(deps, "signout", flag.id);
    result = await deps.revokeRefreshToken();
  }
  await record(deps, flag.id, { step: 5, cognito_revoke: result === "revoked" ? "revoked" : (flag.cognito_revoke ?? "unconfirmed") });
}

async function eraseDevice(deps: SignoutDeps, flag: Signout): Promise<void> {
  deps.forgetMemory();
  for (let tried = 0; await deviceDbExists(); tried += 1) {
    await checkFlag(deps, "signout", flag.id);
    const db = await deps.openDb();
    let deleting = true;
    try {
      await settleForSignout(db, flag.id);
      const result = await deleteDeviceData(db, flag.id, {
        // ほかのタブの接続が残っている間は、済みとせずに待つ
        onBlocked: () => void deps.wait(BLOCKED_NOTICE_MS).then(() => (deleting ? deps.show("signout.blocked") : undefined)),
      });
      if (result === "deleted") break;
    } finally {
      deleting = false;
      db.close();
    }
    await pause(deps, tried);
  }
  await record(deps, flag.id, { step: 6, nonce: null });
}

// 6. と 7. の遷移の前に、使い捨ての値をフラグとこのタブの両方に置く
async function leaveWith(deps: SignoutDeps, id: string, change: Partial<Signout>): Promise<string> {
  const nonce = newCodeVerifier();
  await record(deps, id, { ...change, nonce });
  deps.sessionStorage.setItem(NONCE_KEY, nonce);
  if ((await checkFlag(deps, "signout", id)).nonce !== nonce) throw new Error("遷移の使い捨ての値を書けない");
  return nonce;
}

const cognitoUrl = (deps: SignoutDeps, path: string, params: Record<string, string>) =>
  `${deps.authority.replace(/\/+$/, "")}${path}?${new URLSearchParams(params).toString()}`;
const signedOutUri = (deps: SignoutDeps) => `${new URL(deps.location.href).origin}${SIGNED_OUT_PATH}`;

async function goToLogout(deps: SignoutDeps, id: string): Promise<void> {
  await online(deps);
  const flag = await checkFlag(deps, "signout", id);
  if (flag.logout_attempts >= MAX_LOGOUT_ATTEMPTS) {
    deps.show("signout.stuck");
    deps.stuck(async () => {
      await guarded(deps, () =>
        withSigninLock(async () => {
          await record(deps, id, { logout_attempts: 0 });
          await goToLogout(deps, id);
        }),
      );
    });
    return;
  }
  await leaveWith(deps, id, { step: 6, logout_attempts: flag.logout_attempts + 1 });
  deps.location.assign(cognitoUrl(deps, "/logout", { client_id: deps.clientId, logout_uri: signedOutUri(deps) }));
}

// 7. Cognito のブラウザーセッションが消えたことを、黙ったサインイン（prompt=none）の答えで確かめる
async function goToConfirm(deps: SignoutDeps, id: string): Promise<void> {
  await online(deps);
  const state = await leaveWith(deps, id, { step: 7 });
  // 認可コードは交換しないので、code_verifier は保存しない
  const verifier = new TextEncoder().encode(newCodeVerifier());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", verifier));
  const challenge = btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  deps.location.assign(
    cognitoUrl(deps, "/oauth2/authorize", {
      response_type: "code",
      client_id: deps.clientId,
      redirect_uri: signedOutUri(deps),
      scope: "openid",
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      prompt: "none",
    }),
  );
}

// 完了の後のサインインの画面に出す告知。確認していない取り消しを、確認したとは告げない
function signoutNoticesOf(flag: Signout): SignoutNotice[] {
  const notices: SignoutNotice[] = [];
  if (flag.api_revoke !== "confirmed") {
    const revoked = flag.cognito_revoke === "revoked" || flag.cognito_revoke === "already_ended";
    notices.push({ key: revoked ? "signout.notice.apiUnconfirmed" : "signout.notice.unconfirmed" });
  }
  if (flag.unlink_result === "unknown") notices.push({ key: "signout.notice.unlinkUnknown" });
  if (flag.unlink_result === "not_unlinked") {
    const reason = flag.unlink_reason === null ? null : reasonKey(flag.unlink_reason);
    notices.push(
      reason === null || reason === "errors.reason.unknown"
        ? { key: "signout.notice.notUnlinkedNoReason" }
        : { key: "signout.notice.notUnlinked", reason },
    );
  }
  return notices;
}

// 6. か 7. を始めたフラグ。完了に進めるのは、専用の戻り先で Cognito がブラウザーセッションの無いことを答えたときだけ
async function finish(deps: SignoutDeps, flag: Signout): Promise<void> {
  const url = new URL(deps.location.href);
  const returned = url.pathname === SIGNED_OUT_PATH;
  // 認可コードを履歴と再読み込みに残さない
  if (returned) deps.history.replaceState(null, "", SIGNED_OUT_PATH);
  // 端末の認証の状態が残っていれば、5. からやり直す
  if (await deviceDbExists()) {
    await eraseDevice(deps, flag);
    await goToLogout(deps, flag.id);
    return;
  }
  if (returned && url.search === "" && flag.step === 6 && flag.nonce !== null) {
    await goToConfirm(deps, flag.id);
    return;
  }
  const state = url.searchParams.get("state");
  const answered =
    returned &&
    url.searchParams.get("error") === "login_required" &&
    flag.step === 7 &&
    state !== null &&
    state === flag.nonce &&
    state === deps.sessionStorage.getItem(NONCE_KEY);
  if (!answered) {
    await goToLogout(deps, flag.id);
    return;
  }
  const notices = signoutNoticesOf(await checkFlag(deps, "signout", flag.id));
  localStorage.removeItem(SIGNOUT_FLAG_KEY);
  deps.sessionStorage.removeItem(NONCE_KEY);
  deps.completed(notices);
}

// サインインの錠を持って呼ぶ。フラグの段から、遷移するまで順に打つ
async function drive(deps: SignoutDeps, id: string): Promise<void> {
  deps.show("signout.running");
  for (;;) {
    const flag = await checkFlag(deps, "signout", id);
    switch (flag.step) {
      case "proof":
        await prepareProof(deps, flag);
        break;
      case 1:
        await removePush(deps, flag);
        break;
      case 2:
        if (await deviceDbExists()) await withDb(deps, (db) => settleForSignout(db, id));
        await record(deps, id, { step: 3 });
        break;
      case 3:
        await deleteSession(deps, flag);
        break;
      case 4:
        await revokeRefresh(deps, flag);
        break;
      case 5:
        await eraseDevice(deps, flag);
        await goToLogout(deps, id);
        return;
      default:
        await finish(deps, flag);
        return;
    }
  }
}

// ほかのタブが先に進めたら自分の認証を捨てて従い、ほかの失敗は段を進めずに知らせる
async function guarded<T>(deps: SignoutDeps, run: () => Promise<T>): Promise<T | "stopped" | "unavailable"> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Superseded) {
      deps.forgetMemory();
      deps.superseded();
      return "stopped";
    }
    deps.log.warn("サインアウトを続けられない", { error: errorName(error) });
    deps.show("signout.failed");
    return "unavailable";
  }
}

// 新しいサインアウトを始める。確認のダイアログを受けた後に呼ぶ
async function start(deps: SignoutDeps): Promise<string> {
  const token = await deps.memoryToken();
  const fingerprint = token === null ? null : await fingerprintOf(token);
  if (fingerprint === null) throw new Superseded();
  if ((await deviceDbExists()) && (await deps.loginStore.compareSession(fingerprint)) === "other") throw new Superseded();
  const flag = newSignoutFlag(fingerprint, deps.now());
  if (deps.confirmedDiscards.length > 0) await withDb(deps, (db) => recordDiscardConfirmation(db, flag.id, deps.confirmedDiscards));
  localStorage.setItem(SIGNOUT_FLAG_KEY, JSON.stringify(flag));
  deps.broadcast();
  return flag.id;
}

/**
 * サインアウトを始めるか、途中のフラグから続ける。専用の戻り先（/signed-out）でも呼ぶ。
 * 解除の途中のフラグがあれば、解除の続きを行い、その結果を返す（ほかは null）
 */
export async function runSignout(deps: SignoutDeps): Promise<UnlinkResult | null> {
  // 錠を待つ間にほかのタブが済ませたら、新しく始めない
  const before = await readFlag();
  if (before?.kind === "unlink") return runUnlinkCurrent(deps, null);
  await guarded(deps, () =>
    withSigninLock(async () => {
      const flag = await readFlag();
      if (before !== null) {
        if (flag?.id !== before.id) throw new Superseded();
        await drive(deps, before.id);
        return;
      }
      if (flag !== null) throw new Superseded();
      if (new URL(deps.location.href).pathname === SIGNED_OUT_PATH) {
        deps.history.replaceState(null, "", SIGNED_OUT_PATH);
        deps.completed([]);
        return;
      }
      await drive(deps, await start(deps));
    }),
  );
  return null;
}

// 解除を送る前に、アイテム・証・フラグを置く。どれも読み直して確かめられたときだけ送る
async function prepareUnlink(deps: SignoutDeps, item: UnlinkItem): Promise<string | null> {
  if (flagPresent() || !deps.connectivity.online()) return null;
  const token = await deps.memoryToken();
  const fingerprint = token === null ? null : await fingerprintOf(token);
  if (fingerprint === null || (await deps.loginStore.compareSession(fingerprint)) === "other") return null;
  if (!(await writePending(deps, "unlink-item", item, fingerprint))) return null;
  if (!(await writePending(deps, "signout-proof", token, fingerprint))) return null;
  const flag: Unlink = { kind: "unlink", id: newCodeVerifier(), fingerprint, stage: "sent", unlink_reason: null };
  localStorage.setItem(UNLINK_FLAG_KEY, JSON.stringify(flag));
  return (await readFlag())?.id === flag.id ? flag.id : null;
}

// 解除のフラグをサインアウトのフラグへ置き換えて、サインアウトの手順へ移る
async function toSignout(
  deps: SignoutDeps,
  id: string,
  over: Pick<Signout, "unlink_result" | "unlink_reason" | "api_revoke">,
): Promise<UnlinkResult> {
  const { fingerprint } = await checkFlag(deps, "unlink", id);
  const next = newSignoutFlag(fingerprint, deps.now(), over);
  await updateFlag(() => next);
  deps.broadcast();
  await drive(deps, next.id);
  return { kind: "signed_out" };
}

type Sent = { kind: "unlinked" | "ended" } | { kind: "rejected"; token: string; status: number; reason: string };

// 段が「解除を送った」の間。成功かアイテムの結果が出れば、段を進めるかサインアウトへ移る。
// first が真なのは、利用者が解除を押したときの送信だけ。届いた可能性のある応答の後と再開の送信は、すべて結果の照会（result_only）にする
async function sendUnlink(deps: SignoutDeps, flag: Unlink, first: boolean): Promise<UnlinkResult> {
  const unknown = { unlink_result: "unknown", unlink_reason: null, api_revoke: null } as const;
  const item = (await readPending(deps, "unlink-item", flag.fingerprint)) as UnlinkItem | null;
  if (item === null) return toSignout(deps, flag.id, unknown);
  let resultOnly = !first;
  const sent = await tryTokens<Sent>(deps, {
    fingerprint: flag.fingerprint,
    allowExpired: false,
    check: async () => void (await checkFlag(deps, "unlink", flag.id)),
    attempt: async (token) => {
      const body = resultOnly ? { ...item, result_only: true } : item;
      const reply = await call(deps, "logins.delete", body, token);
      // 認証で拒まれた送信は解除に届いていない。次の token でも、まだ届いていなければ解除そのものを送る
      if (!reply.ok && reply.status === 401 && reply.reason !== "session_ended") return { kind: "next" };
      // 届いた可能性のある応答（通信の失敗・5xx・429 など）の後の送り直しは、すべて結果の照会にする
      resultOnly = true;
      if (reply.ok) return { kind: "done", value: { kind: "unlinked" } };
      if (reply.status === 401) return { kind: "done", value: { kind: "ended" } };
      if (unlinkOutcomeOf(reply).stage === "sent") return { kind: "retry", retryAfterMs: reply.retryAfterMs };
      return { kind: "done", value: { kind: "rejected", token, status: reply.status, reason: reply.reason } };
    },
  });
  if (sent.kind === "exhausted") return toSignout(deps, flag.id, unknown);
  const { value } = sent;
  if (value.kind !== "rejected") {
    // session_ended は、この解除が確定したかを分けられない
    const result = value.kind === "unlinked" ? "unlinked" : "unknown";
    return toSignout(deps, flag.id, { unlink_result: result, unlink_reason: null, api_revoke: "confirmed" });
  }
  // 422 は、保存したアイテムと送ったアイテムが違えば、結果を確かめられないものとしてサインアウトする
  if (value.status === 422 && JSON.stringify(await readPending(deps, "unlink-item", flag.fingerprint)) !== JSON.stringify(item)) {
    return toSignout(deps, flag.id, unknown);
  }
  const outcome = unlinkOutcomeOf(value);
  deps.log.info("連携の解除の結果を受けた", { stage: outcome.stage, reason: outcome.reason });
  await checkFlag(deps, "unlink", flag.id);
  // 段と理由は 1 回で書く。閉じて再開しても、logins.delete を送り直さずに理由を引き継ぐ
  const next = (await updateFlag((f) => ({ ...(f as Unlink), stage: outcome.stage, unlink_reason: outcome.reason }))) as Unlink;
  return checkSession(deps, next, value.token);
}

// 段が「存続の確認」の間。logins.delete は送らず、users.get でセッションが続いているかを確かめる
async function checkSession(deps: SignoutDeps, flag: Unlink, first?: string): Promise<UnlinkResult> {
  type Self = { logins: { idp: string; subject: string; delete_pending: boolean }[] };
  const reason = flag.unlink_reason;
  const stopped = { unlink_result: reason === null ? "unknown" : "not_unlinked", unlink_reason: reason } as const;
  const checked = await tryTokens<Self | null>(deps, {
    fingerprint: flag.fingerprint,
    allowExpired: false,
    first,
    check: async () => void (await checkFlag(deps, "unlink", flag.id)),
    attempt: async (token) => {
      const reply = await call(deps, "users.get", {}, token);
      if (reply.ok) return { kind: "done", value: reply.item as Self };
      if (reply.status !== 401) return { kind: "retry", retryAfterMs: reply.retryAfterMs };
      return reply.reason === "session_ended" ? { kind: "done", value: null } : { kind: "next" };
    },
  });
  if (checked.kind === "exhausted") return toSignout(deps, flag.id, { ...stopped, api_revoke: null });
  if (checked.value === null) return toSignout(deps, flag.id, { ...stopped, api_revoke: "confirmed" });

  const item = (await readPending(deps, "unlink-item", flag.fingerprint)) as UnlinkItem | null;
  const pending = checked.value.logins.some((l) => l.idp === item?.idp && l.subject === item.subject && l.delete_pending);
  const messages: MessageKey[] =
    reason === null ? ["signout.unlink.unconfirmed", ...(pending ? (["signout.unlink.deletePending"] as const) : [])] : [reasonKey(reason)];
  await checkFlag(deps, "unlink", flag.id);
  await withDb(deps, async (db) => {
    const store = createPendingStore({ db });
    await store.remove("unlink-item");
    await store.remove("signout-proof");
  });
  localStorage.removeItem(UNLINK_FLAG_KEY);
  await deps.keepRefreshed();
  return { kind: "kept", messages };
}

/** 今のログインの連携を解除する。item が null なら、解除の途中のフラグから再開する */
export async function runUnlinkCurrent(deps: SignoutDeps, item: UnlinkItem | null): Promise<UnlinkResult> {
  const before = await readFlag();
  const result = await guarded(deps, () =>
    withSigninLock(async (): Promise<UnlinkResult> => {
      if (item !== null) {
        const id = await prepareUnlink(deps, item);
        return id === null ? { kind: "unavailable" } : sendUnlink(deps, await checkFlag(deps, "unlink", id), true);
      }
      if (before?.kind !== "unlink") throw new Superseded();
      const flag = await checkFlag(deps, "unlink", before.id);
      deps.show("signout.unlinking");
      return resumeActionOf(flag) === "check_session" ? checkSession(deps, flag) : sendUnlink(deps, flag, false);
    }),
  );
  return typeof result === "string" ? { kind: result } : result;
}

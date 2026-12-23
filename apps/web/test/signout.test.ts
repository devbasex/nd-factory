// @vitest-environment node
import "fake-indexeddb/auto";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { itemFailureOf, requestProblem } from "@nd-factory/contracts/reasons";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runSignout, runUnlinkCurrent, type SignoutDeps, type SignoutNotice } from "../src/app/signout.ts";
import { createTranslator, type MessageKey } from "../src/i18n/translate.ts";
import { DB_NAME, openDeviceDb } from "../src/offline/db.ts";
import { createLoginStore, sessionFingerprint } from "../src/offline/login-store.ts";
import { createPendingStore } from "../src/offline/pending-store.ts";
import { readFlag, SIGNOUT_FLAG_KEY, UNLINK_FLAG_KEY } from "../src/offline/signout-flag.ts";
import { freshIndexedDb, USER } from "./offline/support.ts";

// サインアウトと、今のログインの連携の解除の手順。API・Cognito・ページの遷移は作り物で、端末の保存先は本物の部品を使う

const NOW = Date.parse("2026-01-02T03:04:05.000Z");
const ORIGIN = "https://app.example.com";
const ITEM = { idp: "google", subject: "acme-google", bound_auth_time: "2026-01-02T03:04:05.000Z", idempotency_key: "01935b4e-7c2a-7d10-8f3e-00000000f0c1" } as const;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const tokenOf = (name: string) => `${b64({})}.${b64({ sub: "sub-example", origin_jti: "jti-example", auth_time: NOW / 1000, exp: NOW / 1000 + 900, name })}.sig`;
const MEMORY = tokenOf("memory");
const REFRESHED = tokenOf("refreshed");

type Reply = { status: number; body: unknown } | "network" | "close";
const ok = (item: unknown): Reply => ({ status: 200, body: [{ ok: true, item }] });
const itemError = (status: number, reason: string): Reply => ({ status: 200, body: [{ ok: false, status, reason }] });
const notFound = (): Reply => ({ status: 200, body: [itemFailureOf("not_found")] });
const requestError = (reason: "unauthorized" | "session_ended" | "unavailable" | "too_many_requests"): Reply => requestProblem(reason);
const UNLINKED = ok({ idp: ITEM.idp, subject: ITEM.subject });
const REVOKED = ok({ revoked_at: "2026-01-02T03:04:05.000Z" });
const selfWith = (deletePending: boolean) =>
  ok({
    user_id: "usr_01935b4e-7c2a-7d10-8f3e-00000000a001",
    display_name: "acme",
    locale: "ja",
    conversation_language: "ja",
    time_zone: "Asia/Tokyo",
    color_theme: "standard",
    created_at: "2026-01-02T03:04:05.000Z",
    logins: [{ idp: ITEM.idp, subject: ITEM.subject, account_label: "ops@example.com", is_current: true, bound_auth_time: ITEM.bound_auth_time, delete_pending: deletePending }],
    version: 1,
  });

type Call = { name: string; item: Record<string, unknown>; token: string };

const storageOf = (values: Map<string, string>) => ({
  getItem: (k: string) => values.get(k) ?? null,
  setItem: (k: string, v: string) => void values.set(k, v),
  removeItem: (k: string) => void values.delete(k),
});

const local = new Map<string, string>();
const session = new Map<string, string>();
let fingerprint = "";

beforeEach(async () => {
  freshIndexedDb();
  local.clear();
  session.clear();
  vi.stubGlobal("localStorage", storageOf(local));
  fingerprint = await sessionFingerprint("sub-example", "jti-example");
});
afterEach(() => vi.unstubAllGlobals());

const openDb = () => openDeviceDb({ onClosed: () => {} });
const dbExists = async () => (await indexedDB.databases()).some((d) => d.name === DB_NAME);

// サインインした端末。ログインのキャッシュを本物の部品で置く
async function signIn() {
  const loginStore = createLoginStore({ openDb, flagged: () => false, log: { info: () => {}, warn: () => {} } });
  await loginStore.set("key", JSON.stringify({ access_token: MEMORY, refresh_token: "refresh-example", scope: "openid", token_type: "Bearer", profile: { sub: "sub-example" } }));
  await loginStore.confirmSignin(USER);
  return loginStore;
}

type Options = {
  // 操作ごとの応答の列。尽きたら例外にして、想定の外の送信を落とす
  replies?: Record<string, Reply[]>;
  memory?: string | null;
  href?: string;
  over?: Partial<SignoutDeps>;
};

async function setup(o: Options = {}) {
  const loginStore = await signIn();
  const replies = o.replies ?? {};
  const calls: Call[] = [];
  const seen = { messages: [] as MessageKey[], completed: null as readonly SignoutNotice[] | null, navigated: [] as string[], superseded: 0, stuck: null as (() => Promise<void>) | null };
  let memory: string | null = o.memory === undefined ? MEMORY : o.memory;
  const fetchFn: typeof fetch = async (input, init) => {
    const route = new URL(String(input)).pathname;
    const name = OPERATIONS.find((op) => op.route === route)!.name;
    const item = (JSON.parse(String(init?.body)) as Record<string, unknown>[])[0]!;
    calls.push({ name, item, token: String(new Headers(init?.headers).get("authorization")).replace("Bearer ", "") });
    const reply = replies[name]?.shift();
    if (reply === undefined) throw new Error(`想定の外の送信: ${name}`);
    // タブを閉じた場面。応答を返さず、手順をそこで止める
    if (reply === "close") {
      closed();
      return new Promise<Response>(() => {});
    }
    if (reply === "network") throw new TypeError("network");
    return Response.json(reply.body, { status: reply.status });
  };
  let closed = () => {};
  const tabClosed = new Promise<void>((resolve) => (closed = resolve));
  const location = {
    href: o.href ?? `${ORIGIN}/settings`,
    assign: (url: string) => void seen.navigated.push(url),
  };
  const deps: SignoutDeps = {
    apiUrl: "https://api.example.com",
    authority: "https://acme-test.auth.example.com",
    clientId: "example-app-client",
    fetchFn,
    location,
    history: { replaceState: () => {} },
    sessionStorage: storageOf(session),
    openDb,
    loginStore,
    memoryToken: async () => memory,
    refreshToken: async () => ({ kind: "token", token: REFRESHED }),
    revokeRefreshToken: async () => "revoked",
    keepRefreshed: async () => {},
    removePush: async () => {},
    confirmedDiscards: [],
    broadcast: () => {},
    forgetMemory: () => {
      memory = null;
    },
    connectivity: { online: () => true, subscribe: () => () => {} },
    wait: async () => {},
    now: () => NOW,
    show: (message) => void seen.messages.push(message),
    stuck: (retry) => {
      seen.stuck = retry;
    },
    completed: (notices) => {
      seen.completed = notices;
    },
    superseded: () => {
      seen.superseded += 1;
    },
    log: { info: () => {}, warn: () => {} },
    ...o.over,
  };
  const sent = (name: string) => calls.filter((c) => c.name === name);
  return { deps, calls, sent, seen, location, replies, tabClosed };
}

type Env = Awaited<ReturnType<typeof setup>>;
const flag = () => readFlag();
const unlinkFlag = () => JSON.parse(local.get(UNLINK_FLAG_KEY)!) as Record<string, unknown>;

// Cognito の戻り先まで進める。/logout へ移った後と、/oauth2/authorize へ移った後の戻りを順に再現する
async function finishSignout(env: Env): Promise<void> {
  env.location.href = `${ORIGIN}/signed-out`;
  await runSignout(env.deps);
  const state = new URL(env.seen.navigated.at(-1)!).searchParams.get("state")!;
  env.location.href = `${ORIGIN}/signed-out?error=login_required&state=${state}`;
  await runSignout(env.deps);
}

const text = (locale: "ja" | "en", notices: readonly SignoutNotice[]) => {
  const t = createTranslator(locale);
  return notices.map((n) => t(n.key, n.reason === undefined ? {} : { reason: t(n.reason) }));
};

// タブを閉じた場面を作る。手順は戻らないので、錠は別の名前空間に置き換えて放す
function freshLocks() {
  const held: { name: string }[] = [];
  vi.stubGlobal("navigator", {
    locks: {
      request: async (name: string, fn: () => Promise<unknown>) => {
        held.push({ name });
        try {
          return await fn();
        } finally {
          held.pop();
        }
      },
      query: async () => ({ held: [...held] }),
    },
  });
}

describe("runSignout", () => {
  it("sessions.delete で断ち、refresh token を取り消し、端末を消してから /logout へ移る", async () => {
    const order: string[] = [];
    const env = await setup({
      replies: { "sessions.delete": [REVOKED] },
      over: {
        removePush: async (token) => void order.push(`push:${token === MEMORY}`),
        revokeRefreshToken: async () => {
          order.push("revoke");
          return "revoked";
        },
      },
    });

    await runSignout(env.deps);

    expect(order).toEqual(["push:true", "revoke"]);
    expect(env.sent("sessions.delete").map((c) => c.token)).toEqual([MEMORY]);
    await expect(dbExists()).resolves.toBe(false);
    await expect(flag()).resolves.toMatchObject({ kind: "signout", step: 6, api_revoke: "confirmed", cognito_revoke: "revoked", logout_attempts: 1 });
    const logout = new URL(env.seen.navigated.at(-1)!);
    expect(logout.pathname).toBe("/logout");
    expect(logout.searchParams.get("logout_uri")).toBe(`${ORIGIN}/signed-out`);
  });

  it("専用の戻り先で、Cognito がブラウザーセッションの無いことを答えたときだけ完了する", async () => {
    const env = await setup({ replies: { "sessions.delete": [REVOKED] } });
    await runSignout(env.deps);

    env.location.href = `${ORIGIN}/signed-out`;
    await runSignout(env.deps);
    const authorize = new URL(env.seen.navigated.at(-1)!);
    expect(authorize.pathname).toBe("/oauth2/authorize");
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({ prompt: "none", code_challenge_method: "S256", redirect_uri: `${ORIGIN}/signed-out` });
    expect(env.seen.completed).toBeNull();

    env.location.href = `${ORIGIN}/signed-out?error=login_required&state=${authorize.searchParams.get("state")}`;
    await runSignout(env.deps);
    expect(env.seen.completed).toEqual([]);
    await expect(flag()).resolves.toBeNull();
  });

  it.each(["code=abc", "error=login_required&state=other"])("戻りが %s なら完了せず、/logout からやり直し、3 回で止める", async (search) => {
    const env = await setup({ replies: { "sessions.delete": [REVOKED] } });
    await runSignout(env.deps);
    env.location.href = `${ORIGIN}/signed-out?${search}`;
    await runSignout(env.deps);
    await runSignout(env.deps);
    await runSignout(env.deps);

    expect(env.seen.completed).toBeNull();
    expect(env.seen.navigated.filter((u) => new URL(u).pathname === "/logout")).toHaveLength(3);
    expect(env.seen.stuck).not.toBeNull();
    await env.seen.stuck!();
    await expect(flag()).resolves.toMatchObject({ logout_attempts: 1 });
  });

  it("401 unauthorized は次の候補の token で送り直し、使い切ったら確定できずと告げる", async () => {
    const env = await setup({ replies: { "sessions.delete": [requestError("unauthorized"), requestError("unauthorized"), requestError("unauthorized")] } });
    await runSignout(env.deps);
    expect(env.sent("sessions.delete").map((c) => c.token)).toEqual([MEMORY, MEMORY, REFRESHED]);
    await finishSignout(env);
    expect(env.seen.completed).toEqual([{ key: "signout.notice.apiUnconfirmed" }]);
  });

  it("一時の失敗は同じ token で試し直し、401 session_ended は取り消しの確定と同じに扱う", async () => {
    const env = await setup({ replies: { "sessions.delete": ["network", requestError("unavailable"), requestError("session_ended")] } });
    await runSignout(env.deps);
    expect(env.sent("sessions.delete").map((c) => c.token)).toEqual([MEMORY, MEMORY, MEMORY]);
    await expect(flag()).resolves.toMatchObject({ api_revoke: "confirmed" });
  });

  it("refresh token の取り消しは 3 回まで試し直し、成功しなくても進む", async () => {
    const revoke = vi.fn(async () => "temporary" as const);
    const env = await setup({ replies: { "sessions.delete": [REVOKED] }, over: { revokeRefreshToken: revoke } });
    await runSignout(env.deps);
    expect(revoke).toHaveBeenCalledTimes(4);
    await expect(flag()).resolves.toMatchObject({ step: 6, cognito_revoke: "unconfirmed" });
  });

  it("途中でタブを閉じても、フラグの段から続ける", async () => {
    freshLocks();
    const env = await setup({ replies: { "sessions.delete": ["close"] } });
    void runSignout(env.deps);
    await env.tabClosed;
    await expect(flag()).resolves.toMatchObject({ step: 3 });

    freshLocks();
    env.replies["sessions.delete"] = [REVOKED];
    env.deps.memoryToken = async () => null;
    await runSignout(env.deps);
    // 再読み込みの後はメモリに token が無いので、証の token で送る
    expect(env.sent("sessions.delete").at(-1)!.token).toBe(MEMORY);
    await expect(flag()).resolves.toMatchObject({ step: 6 });
  });

  it("端末のキャッシュが別のセッションのものなら、段を打たずに止める", async () => {
    const env = await setup();
    local.set(SIGNOUT_FLAG_KEY, JSON.stringify({ kind: "signout", id: "x", fingerprint: "other", step: 3, started_at: "", nonce: null, logout_attempts: 0, api_revoke: null, cognito_revoke: null, unlink_result: null, unlink_reason: null }));
    await runSignout(env.deps);
    expect(env.calls).toEqual([]);
    expect(env.seen.superseded).toBe(1);
    await expect(dbExists()).resolves.toBe(true);
  });
});

describe("runUnlinkCurrent", () => {
  it("成功すると sessions.delete を送らずにサインアウトし、告知を足さない", async () => {
    const env = await setup({ replies: { "logins.delete": [UNLINKED] } });
    await expect(runUnlinkCurrent(env.deps, ITEM)).resolves.toEqual({ kind: "signed_out" });
    expect(env.sent("logins.delete")[0]!.item).toEqual(ITEM);
    expect(env.sent("sessions.delete")).toEqual([]);
    expect(local.has(UNLINK_FLAG_KEY)).toBe(false);
    await expect(flag()).resolves.toMatchObject({ step: 6, api_revoke: "confirmed", unlink_result: "unlinked", unlink_reason: null });
    await finishSignout(env);
    expect(env.seen.completed).toEqual([]);
  });

  it("送り直しは、すべて同じ冪等キーに result_only: true を付ける", async () => {
    const env = await setup({
      replies: {
        "logins.delete": [itemError(409, "in_progress"), requestError("too_many_requests"), requestError("unavailable"), "network", requestError("unauthorized"), UNLINKED],
      },
    });
    await runUnlinkCurrent(env.deps, ITEM);
    const [first, ...rest] = env.sent("logins.delete").map((c) => c.item);
    expect(first).toEqual(ITEM);
    expect(rest).toEqual(Array.from({ length: 5 }, () => ({ ...ITEM, result_only: true })));
  });

  it("最初の送信が 401 unauthorized で拒まれても、次の token の送り直しは result_only: true を付ける", async () => {
    const env = await setup({ replies: { "logins.delete": [requestError("unauthorized"), requestError("unavailable"), UNLINKED] } });
    await runUnlinkCurrent(env.deps, ITEM);
    expect(env.sent("logins.delete").map((c) => c.item)).toEqual([ITEM, { ...ITEM, result_only: true }, { ...ITEM, result_only: true }]);
  });

  it("サインインを続けるときは、解除のフラグを外した後に取り直した token を引き継ぐ", async () => {
    const keepRefreshed = vi.fn(async () => {
      expect(local.has(UNLINK_FLAG_KEY)).toBe(false);
    });
    const env = await setup({ replies: { "logins.delete": [itemError(409, "result_unknown")], "users.get": [selfWith(false)] }, over: { keepRefreshed } });
    await expect(runUnlinkCurrent(env.deps, ITEM)).resolves.toMatchObject({ kind: "kept" });
    expect(keepRefreshed).toHaveBeenCalledOnce();
  });

  // 理由を持つ（持たない）ことを、最初の送信で受けた場合と照合で受けた場合の両方で確かめる
  const REJECTIONS: [string, () => Reply, string | null][] = [
    ["409 state_mismatch", () => itemError(409, "state_mismatch"), "state_mismatch"],
    ["409 version_mismatch", () => itemError(409, "version_mismatch"), "version_mismatch"],
    ["409 login_delete_in_progress", () => itemError(409, "login_delete_in_progress"), "login_delete_in_progress"],
    ["409 last_login", () => itemError(409, "last_login"), "last_login"],
    ["404", notFound, "not_found"],
    ["409 result_unknown", () => itemError(409, "result_unknown"), null],
    ["422 idempotency_key_reused", () => itemError(422, "idempotency_key_reused"), null],
  ];

  describe.each([
    ["最初の送信", [] as Reply[]],
    ["照合", ["network"] as Reply[]],
  ])("%s で受けた応答", (_label, before) => {
    it.each(REJECTIONS)("%s は、段と理由をフラグへ書いてから users.get で確かめる", async (_name, reply, reason) => {
      freshLocks();
      const env = await setup({ replies: { "logins.delete": [...before, reply()], "users.get": ["close"] } });
      void runUnlinkCurrent(env.deps, ITEM);
      await env.tabClosed;
      expect(unlinkFlag()).toMatchObject({ stage: "check_session", unlink_reason: reason });
    });

    it.each(["成功", "401 session_ended"])("%s は、理由を持たない", async (name) => {
      const reply = name === "成功" ? UNLINKED : requestError("session_ended");
      const env = await setup({ replies: { "logins.delete": [...before, reply] } });
      await runUnlinkCurrent(env.deps, ITEM);
      await expect(flag()).resolves.toMatchObject({ unlink_reason: null, unlink_result: name === "成功" ? "unlinked" : "unknown" });
    });
  });

  // 存続の確認の途中でタブを閉じて、再開する
  async function closeWhileChecking(reply: Reply) {
    freshLocks();
    const env = await setup({ replies: { "logins.delete": [reply], "users.get": ["close"] } });
    void runUnlinkCurrent(env.deps, ITEM);
    await env.tabClosed;
    freshLocks();
    env.deps.memoryToken = async () => null;
    return env;
  }

  it("理由を書いた後に閉じて再開すると logins.delete を送らず、session_ended でも解除できなかった理由が告知に出る", async () => {
    const env = await closeWhileChecking(itemError(409, "last_login"));
    env.replies["users.get"] = [requestError("session_ended")];

    await expect(runUnlinkCurrent(env.deps, null)).resolves.toEqual({ kind: "signed_out" });

    expect(env.sent("logins.delete")).toHaveLength(1);
    await expect(flag()).resolves.toMatchObject({ unlink_result: "not_unlinked", unlink_reason: "last_login", api_revoke: "confirmed" });
    await finishSignout(env);
    const reason = createTranslator("ja")("errors.reason.last_login");
    expect(text("ja", env.seen.completed!)).toEqual([`サインイン方法の連携は解除されていません（${reason}）。サインインし直して、設定の「アカウント」で確認してください`]);
    expect(text("en", env.seen.completed!)[0]).toContain(createTranslator("en")("errors.reason.last_login"));
  });

  it.each(REJECTIONS.filter(([, , reason]) => reason !== null))("%s の理由の文が、サインアウトの告知に入る", async (_name, reply, reason) => {
    const env = await setup({ replies: { "logins.delete": [reply()], "users.get": [requestError("session_ended")] } });
    await runUnlinkCurrent(env.deps, ITEM);
    await finishSignout(env);
    expect(env.seen.completed).toEqual([{ key: "signout.notice.notUnlinked", reason: `errors.reason.${reason}` }]);
  });

  it("result_unknown の後に閉じて再開すると logins.delete を送らず、確認できずで理由を持たない", async () => {
    const env = await closeWhileChecking(itemError(409, "result_unknown"));
    env.replies["users.get"] = [requestError("session_ended")];

    await runUnlinkCurrent(env.deps, null);

    expect(env.sent("logins.delete")).toHaveLength(1);
    await expect(flag()).resolves.toMatchObject({ unlink_result: "unknown", unlink_reason: null });
    await finishSignout(env);
    expect(env.seen.completed).toEqual([{ key: "signout.notice.unlinkUnknown" }]);
  });

  it("起動の再開は runSignout からも、解除のフラグの段で続ける", async () => {
    const env = await closeWhileChecking(itemError(409, "state_mismatch"));
    env.replies["users.get"] = [requestError("session_ended")];
    await runSignout(env.deps);
    expect(env.sent("logins.delete")).toHaveLength(1);
    await expect(flag()).resolves.toMatchObject({ kind: "signout", unlink_reason: "state_mismatch" });
  });

  it("照合の途中で閉じて再開すると、同じアイテムに result_only を付けて送る", async () => {
    freshLocks();
    const env = await setup({ replies: { "logins.delete": ["close"] } });
    void runUnlinkCurrent(env.deps, ITEM);
    await env.tabClosed;
    freshLocks();
    env.deps.memoryToken = async () => null;
    // 始めてから何日たっていても、時刻で送るかを判定しない
    env.deps.now = () => NOW + 60_000;
    env.replies["logins.delete"] = [UNLINKED];
    await runUnlinkCurrent(env.deps, null);
    expect(env.sent("logins.delete").at(-1)!.item).toEqual({ ...ITEM, result_only: true });
  });

  it.each([
    [false, ["signout.unlink.unconfirmed"]],
    [true, ["signout.unlink.unconfirmed", "signout.unlink.deletePending"]],
  ])("result_unknown でセッションが続いていれば、サインインのまま案内を返す（delete_pending %s）", async (pending, messages) => {
    const env = await setup({ replies: { "logins.delete": [itemError(409, "result_unknown")], "users.get": [selfWith(pending)] } });
    await expect(runUnlinkCurrent(env.deps, ITEM)).resolves.toEqual({ kind: "kept", messages });
    expect(local.has(UNLINK_FLAG_KEY)).toBe(false);
    const db = await openDb();
    await expect(createPendingStore({ db }).read("unlink-item")).resolves.toBeNull();
    await expect(createPendingStore({ db }).read("signout-proof")).resolves.toBeNull();
    db.close();
  });

  it("案内の文は、翻訳のファイルの日本語の文になる", () => {
    const t = createTranslator("ja");
    expect(t("signout.unlink.unconfirmed")).toBe("サインイン方法の連携を解除できたか確認できませんでした。一覧で今のサインイン方法を確認してください");
    expect(t("signout.unlink.deletePending")).toBe("連携の解除が途中で止まっています。もう一度解除すると、続きから再開します");
  });

  it("拒まれてセッションが続いていれば、理由の文を返す", async () => {
    const env = await setup({ replies: { "logins.delete": [itemError(409, "login_delete_in_progress")], "users.get": [selfWith(true)] } });
    await expect(runUnlinkCurrent(env.deps, ITEM)).resolves.toEqual({ kind: "kept", messages: ["errors.reason.login_delete_in_progress"] });
  });

  it("token の候補を使い切ったら、結果が分からないまま通常のサインアウトをする", async () => {
    const unauthorized = () => requestError("unauthorized");
    const env = await setup({ replies: { "logins.delete": [unauthorized(), unauthorized(), unauthorized()], "sessions.delete": [REVOKED] } });
    await runUnlinkCurrent(env.deps, ITEM);
    expect(env.sent("sessions.delete")).toHaveLength(1);
    await expect(flag()).resolves.toMatchObject({ unlink_result: "unknown", unlink_reason: null });
  });

  it("解除のキャッシュが読めなければ、送らずにサインアウトする", async () => {
    const env = await setup({ replies: { "sessions.delete": [REVOKED] } });
    local.set(UNLINK_FLAG_KEY, JSON.stringify({ kind: "unlink", id: "u", fingerprint, stage: "sent", unlink_reason: null }));
    await expect(runUnlinkCurrent(env.deps, null)).resolves.toEqual({ kind: "signed_out" });
    expect(env.sent("logins.delete")).toEqual([]);
    await expect(flag()).resolves.toMatchObject({ unlink_result: "unknown" });
  });

  it("保存できなければ送らない", async () => {
    const env = await setup({ memory: null });
    await expect(runUnlinkCurrent(env.deps, ITEM)).resolves.toEqual({ kind: "unavailable" });
    expect(env.calls).toEqual([]);
    expect(local.size).toBe(0);
  });
});

// 解除とサインアウトの送信の口（signout.ts の call）。状態コードと retry-after を控え、ログと間の空け方へ渡す振る舞いを固定する
describe("サインアウトの送信の口", () => {
  type Raw = { status: number; body?: unknown; headers?: Record<string, string> } | "network";

  // 応答を順に返す fetch。送った宛先と Authorization を控える
  function scripted(replies: Raw[]) {
    const sent: { url: string; method: string | undefined; authorization: string | null; body: unknown }[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      sent.push({ url: String(input), method: init?.method, authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      const reply = replies.shift();
      if (reply === undefined) throw new Error("想定の外の送信");
      if (reply === "network") throw new TypeError("network");
      return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status, headers: reply.headers });
    });
    return { fetchFn, sent };
  }

  async function signoutWith(replies: Raw[], apiUrl = "https://api.example.com") {
    const { fetchFn, sent } = scripted(replies);
    const wait = vi.fn(async (_ms: number) => {});
    const warn = vi.fn();
    const env = await setup({ over: { apiUrl, fetchFn, wait, log: { info: () => {}, warn } } });
    await runSignout(env.deps);
    return { sent, wait, warn };
  }

  const revoked = { status: 200, body: [{ ok: true, item: { revoked_at: "2026-01-02T03:04:05.000Z" } }] };
  const unavailable = (headers?: Record<string, string>): Raw => ({ ...requestProblem("unavailable"), headers });

  it("末尾の / を落とした宛先へ、渡した token の Bearer で 1 回 POST する", async () => {
    const { sent } = await signoutWith([revoked], "https://api.example.com//");
    expect(sent).toHaveLength(1);
    expect(new URL(sent[0]!.url).href).toBe("https://api.example.com/v1/sessions/delete");
    expect(sent[0]!.method).toBe("POST");
    expect(sent[0]!.authorization).toBe(`Bearer ${MEMORY}`);
    expect(sent[0]!.body).toEqual([{}]);
  });

  it("retry-after の秒をミリ秒にして、試し直しの前の間に使う", async () => {
    const { wait, sent } = await signoutWith([unavailable({ "retry-after": "7" }), revoked]);
    expect(sent).toHaveLength(2);
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([7000]);
    await expect(flag()).resolves.toMatchObject({ api_revoke: "confirmed" });
  });

  it("retry-after: 0 は 0 ミリ秒の間として使う", async () => {
    const { wait } = await signoutWith([unavailable({ "retry-after": "0" }), revoked]);
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([0]);
  });

  it("retry-after が無いか数でなければ、試した回数の指数の間（1 秒から）に戻る", async () => {
    const { wait } = await signoutWith([unavailable(), unavailable({ "retry-after": "Wed, 21 Oct 2026 07:28:00 GMT" }), unavailable(), revoked]);
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 4000]);
  });

  it("retry-after は送信ごとに読み、前の応答の値を持ち越さない", async () => {
    const { wait } = await signoutWith([unavailable({ "retry-after": "5" }), unavailable(), revoked]);
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([5000, 2000]);
  });

  it("アイテムの失敗の応答の retry-after も控える", async () => {
    const { wait, warn } = await signoutWith([{ status: 200, body: [itemFailureOf("not_found")], headers: { "retry-after": "3" } }, revoked]);
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([3000]);
    expect(warn).toHaveBeenCalledWith("サインアウトの呼び出しが失敗した", { operation: "sessions.delete", status: 404, reason: "not_found" });
  });

  it("要求全体の失敗は、受けた状態コードと理由をログに出す", async () => {
    const { warn } = await signoutWith([unavailable({ "retry-after": "1" }), revoked]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("サインアウトの呼び出しが失敗した", { operation: "sessions.delete", status: 503, reason: "unavailable" });
  });

  it("本文の無い 401 は状態 401 の response_invalid として次の候補の token へ進む", async () => {
    const { warn, sent, wait } = await signoutWith([{ status: 401 }, revoked]);
    expect(warn).toHaveBeenCalledWith("サインアウトの呼び出しが失敗した", { operation: "sessions.delete", status: 401, reason: "response_invalid" });
    // 401 は同じ token で試し直さず、間も空けない
    expect(wait).not.toHaveBeenCalled();
    expect(sent).toHaveLength(2);
  });

  it("中継の 502（problem でない本文）は状態 502 の response_invalid", async () => {
    const { warn } = await signoutWith([{ status: 502, body: "bad gateway" }, revoked]);
    expect(warn).toHaveBeenCalledWith("サインアウトの呼び出しが失敗した", { operation: "sessions.delete", status: 502, reason: "response_invalid" });
  });

  it("200 で形の違う本文は、状態を 0 として response_invalid をログに出す", async () => {
    const { warn, wait } = await signoutWith([{ status: 200, body: { unexpected: true } }, revoked]);
    expect(warn).toHaveBeenCalledWith("サインアウトの呼び出しが失敗した", { operation: "sessions.delete", status: 0, reason: "response_invalid" });
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1000]);
  });

  it("通信の失敗は状態 0 の network_error で、retry-after は無い", async () => {
    const { warn, wait } = await signoutWith(["network", revoked]);
    expect(warn).toHaveBeenCalledWith("サインアウトの呼び出しが失敗した", { operation: "sessions.delete", status: 0, reason: "network_error" });
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([1000]);
  });

  it("ログに token を出さない", async () => {
    const { warn } = await signoutWith([unavailable({ "retry-after": "1" }), revoked]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(MEMORY);
  });
});

import { OPERATIONS } from "@nd-factory/contracts/operations";
import { requestProblem } from "@nd-factory/contracts/reasons";
import type { SignoutPort } from "../../src/app/signout.ts";
import { openDeviceDb } from "../../src/offline/db.ts";
import { createLoginStore, sessionFingerprint } from "../../src/offline/login-store.ts";
import { createPendingStore } from "../../src/offline/pending-store.ts";
import { UNLINK_FLAG_KEY } from "../../src/offline/signout-flag.ts";
import { freshIndexedDb, USER } from "../offline/support.ts";

// フロントのテストが、サインアウトと連携の解除の本物の手順を通すための準備。
// API・Cognito・ページの遷移は作り物で、端末の保存先（fake-indexeddb）とフラグ（localStorage）は本物の部品を使う

const SIGNOUT_NOW = Date.parse("2026-01-02T03:04:05.000Z");
export const ORIGIN = "https://app.example.com";
const CURRENT = { idp: "google", subject: "acme-google", bound_auth_time: "2026-01-02T03:04:05.000Z" } as const;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const tokenOf = (name: string) =>
  `${b64({})}.${b64({ sub: "sub-example", origin_jti: "jti-example", auth_time: SIGNOUT_NOW / 1000, exp: SIGNOUT_NOW / 1000 + 900, name })}.sig`;
const MEMORY = tokenOf("memory");

export type Reply = { status: number; body: unknown };
export const ok = (item: unknown): Reply => ({ status: 200, body: [{ ok: true, item }] });
export const itemError = (status: number, reason: string): Reply => ({ status: 200, body: [{ ok: false, status, reason }] });
export const sessionEnded = (): Reply => requestProblem("session_ended");
type Call = { name: string; item: Record<string, unknown> };

/** Web Locks の作り物。updateFlag が錠を持つかを query で確かめる。待たずに取る頼み（ifAvailable）だけは、空いていなければ null を渡す */
export function installLocks(target: Navigator | Record<string, unknown> = navigator): void {
  const held: { name: string }[] = [];
  const locks = {
    request: async (name: string, ...rest: unknown[]) => {
      const fn = rest.at(-1) as (lock: { name: string } | null) => Promise<unknown>;
      const { ifAvailable = false } = (rest.length > 1 ? rest[0] : {}) as LockOptions;
      if (ifAvailable && held.some((one) => one.name === name)) return await fn(null);
      const mine = { name };
      held.push(mine);
      try {
        return await fn(mine);
      } finally {
        // 放す順は取った順と限らない（開いているダイアログの共有のロックなど）
        held.splice(held.indexOf(mine), 1);
      }
    },
    query: async () => ({ held: [...held] }),
  };
  Object.defineProperty(target, "locks", { value: locks, configurable: true });
}

const openDb = () => openDeviceDb({ onClosed: () => {} });

/** サインインした端末と、その端末の手順の部品。replies は操作ごとの応答の列で、尽きたら想定の外の送信として落とす */
export async function signedInPort(replies: Record<string, Reply[]>, href = `${ORIGIN}/me`) {
  freshIndexedDb();
  localStorage.clear();
  sessionStorage.clear();
  const loginStore = createLoginStore({ openDb, flagged: () => false, log: { info: () => {}, warn: () => {} } });
  await loginStore.set(
    "key",
    JSON.stringify({ access_token: MEMORY, refresh_token: "refresh-example", scope: "openid", token_type: "Bearer", profile: { sub: "sub-example" } }),
  );
  await loginStore.confirmSignin(USER);
  const calls: Call[] = [];
  const navigated: string[] = [];
  let memory: string | null = MEMORY;
  const fetchFn: typeof fetch = async (input, init) => {
    const name = OPERATIONS.find((op) => op.route === new URL(String(input)).pathname)!.name;
    calls.push({ name, item: (JSON.parse(String(init?.body)) as Record<string, unknown>[])[0]! });
    const reply = replies[name]?.shift();
    if (reply === undefined) throw new Error(`想定の外の送信: ${name}`);
    return Response.json(reply.body, { status: reply.status });
  };
  const location = { href, assign: (url: string) => void navigated.push(url) };
  const port: SignoutPort = {
    apiUrl: "https://api.example.com",
    authority: "https://acme-test.auth.example.com",
    clientId: "example-app-client",
    fetchFn,
    location,
    history: { replaceState: () => {} },
    sessionStorage,
    openDb,
    loginStore,
    memoryToken: async () => memory,
    refreshToken: async () => ({ kind: "gone", invalidGrant: false }),
    revokeRefreshToken: async () => "revoked",
    keepRefreshed: async () => {},
    removePush: async () => {},
    broadcast: () => {},
    forgetMemory: () => {
      memory = null;
    },
    connectivity: { online: () => true, subscribe: () => () => {} },
    wait: async () => {},
    now: () => SIGNOUT_NOW,
    log: { info: () => {}, warn: () => {} },
    discardable: async () => [],
  };
  return { port, calls, navigated, location, loginStore };
}

/**
 * 条件 20 の場面を作る。理由のコードを解除のフラグへ書いた後、users.get による存続の確認が終わる前にタブを閉じた端末。
 * 解除のキャッシュとサインアウトの証は、手順が置くのと同じ形で置く
 */
export async function closedWhileChecking(env: Awaited<ReturnType<typeof signedInPort>>, reason: string | null): Promise<void> {
  const fingerprint = await sessionFingerprint("sub-example", "jti-example");
  const db = await openDb();
  try {
    const store = createPendingStore({ db });
    await store.put("unlink-item", { ...CURRENT, idempotency_key: "01935b4e-7c2a-7d10-8f3e-00000000f0c1" }, fingerprint);
    await store.put("signout-proof", MEMORY, fingerprint);
  } finally {
    db.close();
  }
  localStorage.setItem(UNLINK_FLAG_KEY, JSON.stringify({ kind: "unlink", id: "unlink-example", fingerprint, stage: "check_session", unlink_reason: reason }));
  // 再読み込みの後は、このタブのメモリに token が無い
  env.port.forgetMemory();
}

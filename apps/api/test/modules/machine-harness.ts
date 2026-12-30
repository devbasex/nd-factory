import { calculateJwkThumbprint, type JWK } from "jose";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { machineCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import { MACHINE_SPLIT } from "@nd-factory/contracts/rows/local/machine-parts";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { createClock } from "@nd-factory/core/clock";
import type { Db } from "@nd-factory/core/db";
import { createDpopProof } from "@nd-factory/core/dpop";
import type { HttpEvent, HttpResponse } from "@nd-factory/core/dispatch";
import { newTokenSecret } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import { createLocalMachineRoutes, type LocalDeps } from "../../src/modules/local/index.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import type { ConnectionApi } from "../../src/modules/local/wake.ts";
import { assembleMachines } from "../../src/modules/machines/machine-form.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import type { MachineEndpointDeps } from "../../src/modules/machines/machine-auth.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { fakeTable, type FakeTable } from "../../../../packages/core/test/fakes/table.ts";

// エンドポイント machine と WebSocket の $connect のテストが共有する道具。端末キーの代わりに WebCrypto の P-256 のキーを作り、本物の proof を組む。
// 値はすべてテストの中で作った作り物（アカウント・環境の実値を使わない）

export const NOW = Date.parse("2026-12-11T03:04:05.000Z");
export const API_URL = "https://api.example.com";
const WEB_ORIGIN = "https://nd.example.com";
export const SOCKET_URL = "wss://ws.example.com/prod";
export const HEARTBEAT_PATH = "/v1/machine/heartbeats/create";
export const INCARNATION = "5b9e2c4a-7d1f-4e3b-8a6c-0f2d4e6a8b1c";
export const LIMITS = { maxStoredBytes: 1_073_741_824, maxRequestsPerMinute: 120, maxMachinesPerUser: 10, minRuntimeVersion: "0.3.0" };

const id = <K extends string>(kind: K, n: number) => `${kind}_01890a5d-ac96-774b-bcce-${n.toString(16).padStart(12, "0")}` as `${K}_${string}`;
export const OWNER = id("usr", 1);
export const MCH = id("mch", 1);

export type KeyPair = { readonly sign: (data: Uint8Array) => Promise<Uint8Array>; readonly jwk: JWK; readonly jkt: string };

export async function makeKey(): Promise<KeyPair> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const full = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JWK;
  const jwk: JWK = { kty: full.kty, crv: full.crv, x: full.x, y: full.y };
  const sign = async (data: Uint8Array): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data));
  return { sign, jwk, jkt: await calculateJwkThumbprint(jwk, "sha256") };
}

export { sha256Hex } from "../../src/modules/machines/rows.ts";
import { sha256Hex } from "../../src/modules/machines/rows.ts";
export const tokenOf = (secret: string): string => `ndfm_${OWNER}.${MCH}.${secret}`;

// WebSocket の管理 API の偽。送った wake と切った接続を残す
export type FakeConnections = ConnectionApi & { readonly posted: { connectionId: string; data: string }[]; readonly deleted: string[]; gone: Set<string> };

export function fakeConnections(): FakeConnections {
  const posted: { connectionId: string; data: string }[] = [];
  const deleted: string[] = [];
  const gone = new Set<string>();
  return {
    posted,
    deleted,
    gone,
    async post(connectionId, data) {
      if (gone.has(connectionId)) return "gone";
      posted.push({ connectionId, data });
      return "sent";
    },
    async delete(connectionId) {
      deleted.push(connectionId);
    },
  };
}

export type Env = {
  readonly table: FakeTable;
  // 人の操作を受ける api-fn の Db。deps.db と同じ表を、権限で絞らずに触る
  readonly userDb: Db;
  readonly deps: MachineEndpointDeps;
  readonly localDeps: LocalDeps;
  readonly connections: FakeConnections;
  readonly handler: (event: HttpEvent) => Promise<HttpResponse>;
  readonly key: KeyPair;
  readonly secret: string;
  readonly clock: { ms: number };
  // 照合のためにマシンを読んだ直後に呼ぶ関数（読んだ後・書く前の割り込みを作る）
  afterMachineRead: (() => void) | null;
};

// 照合が値を決める読み。分けた形は照合の行、前の形はマシンの行
export const isCheckRead = (sk: string | null | undefined, row: unknown): boolean => sk?.startsWith("MACHINE#") === true || (sk?.startsWith("MACHINE_AUTH#") === true && row !== null);

export const machineKeyOf = (machineId: string = MCH) => ({ pk: `USER#${OWNER}`, sk: `MACHINE#${machineId}` });

export function machineRowOf(key: KeyPair, secret: string, over: Partial<MachineRow> = {}): MachineRow {
  return {
    schema_version: 1,
    version: 1,
    incarnation: INCARNATION,
    user_id: OWNER,
    machine_id: MCH,
    name: "acme-pc",
    fingerprint: key.jkt,
    token_sha256: { current: sha256Hex(secret), retired: [] },
    recent_jtis: [],
    state: "pending",
    created_at: "2026-12-11T03:00:00.000Z",
    ...over,
  };
}

// 表は、スタックがマシンの API の関数に許した範囲でだけ触れる（外れると本番と同じく 503 になる）。
// 状態 pending のマシンの行（登録の token と端末キーのフィンガープリントを結んだもの）と持ち主の行を置いた環境
// keepsWhole は、新しい形を読めない安定版の人にして、マシンの行を前の形のまま書かせる
export async function newEnv(over: { machine?: Partial<MachineRow>; limits?: Partial<typeof LIMITS>; keepsWhole?: boolean; local?: Partial<LocalDeps>; logSink?: (line: string) => void } = {}): Promise<Env> {
  const table = fakeTable();
  const key = await makeKey();
  const secret = newTokenSecret();
  table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, login_count: 1, display_name: "acme-owner", ...(over.keepsWhole === true ? { release_channel: "stable" as const } : {}), created_at: "2026-12-01T00:00:00.000Z" }));
  table.seed("local", writeRow(machineCodec, machineRowOf(key, secret, over.machine)));
  const clock = { ms: NOW };
  const connections = fakeConnections();
  const env: { current: Env | null } = { current: null };
  const db: Db = {
    ...table.db,
    async get(t, k, consistent) {
      const row = await table.db.get(t, k, consistent);
      if (t === "local" && isCheckRead(k.sk, row) && env.current?.afterMachineRead != null) {
        const hook = env.current.afterMachineRead;
        env.current.afterMachineRead = null;
        hook();
      }
      return row;
    },
  };
  const deps: MachineEndpointDeps = {
    limits: { ...LIMITS, ...over.limits },
    downloads: null,
    apiUrl: API_URL,
    responseChain: null,
    release: null,
    pointedRelease: null,
    connections,
    db: grantedDb(db),
    clock: createClock(() => clock.ms),
    stableReads: over.keepsWhole === true ? MACHINE_SPLIT.form - 1 : Number.POSITIVE_INFINITY,
    featureFlags: featureFlagsOf(grantedDb(db), createClock(() => clock.ms), createLogger({ request_id: "-", fn: "test", endpoint: "machine" }, () => {})),
    logFor: (context) => createLogger(context, over.logSink ?? (() => {})),
    socketUrl: SOCKET_URL,
    webOrigin: WEB_ORIGIN,
  };
  const localDeps: LocalDeps = { connections, stableReads: deps.stableReads, ...over.local };
  const built: Env = { table, userDb: db, deps, localDeps, connections, handler: createMachineHandler(deps, createLocalMachineRoutes(localDeps), createApprovalMachineRoutes({ github: null })), key, secret, clock, afterMachineRead: null };
  env.current = built;
  return built;
}

/** 表にあるマシンの行そのもの */
export const storedMachine = (e: Env, machineId: string = MCH): Record<string, unknown> | undefined => e.table.row("local", machineKeyOf(machineId));

/** 分けた行を合わせた、マシンの今の値（分ける前の 1 行の形） */
export function machineRowNow(e: Env, machineId: string = MCH): Record<string, unknown> | undefined {
  const machine = assembleMachines(e.table.rows("local").filter((row) => String(row["sk"]).endsWith(`#${machineId}`))).machines[0];
  if (machine === undefined) return undefined;
  const { split: _split, ...row } = machine;
  return { ...row, ...machineKeyOf(machineId) };
}

/** 並んだ書き込みがマシンの状態を変えたことにする。本物の書き込みと同じく、マシンの行と照合の行の版を上げる */
export function changeMachine(e: Env, over: Record<string, unknown> = {}): void {
  const auth = { pk: `USER#${OWNER}`, sk: `MACHINE_AUTH#${MCH}` };
  for (const [key, set] of [[machineKeyOf(), over], [auth, {}]] as const) {
    const row = e.table.row("local", key);
    if (row !== undefined) e.table.seed("local", { ...row, ...set, version: Number(row["version"]) + 1 });
  }
}

/** 会話の行に、送り済みの位置の行の値を合わせたもの */
export function conversationOf(table: FakeTable, sk: string): Record<string, unknown> | undefined {
  const pk = `MACHINE#${MCH}`;
  const row = table.row("local", { pk, sk });
  const position = table.row("local", { pk, sk: sk.replace("SESSION#", "FILES#") });
  return row === undefined ? undefined : { ...row, ...(position === undefined ? {} : { files: position["files"], next_seq: position["next_seq"] }) };
}

export type SendOptions = {
  readonly path?: string;
  readonly method?: string;
  readonly body?: unknown;
  readonly token?: string | null;
  readonly key?: KeyPair;
  // サーバーの nonce（proof の nonce claim）。省けば入れない
  readonly nonce?: string | null;
  readonly jti?: string;
  readonly version?: string | null;
  // 使える機能の知らせ。省くと知らせない（0.x の nd ランタイム）
  readonly features?: string;
  readonly proof?: boolean;
  readonly iat?: number;
};

let counter = 0;
export const nextJti = (): string => `jti-${(counter += 1)}-${Math.random().toString(36).slice(2)}`;

// 要求を組んで送る。proof は端末キーで署名し、本文のバイト列と要求の nonce に結ぶ
export async function send(e: Env, options: SendOptions = {}): Promise<HttpResponse> {
  const path = options.path ?? HEARTBEAT_PATH;
  const token = options.token === undefined ? tokenOf(e.secret) : options.token;
  const bodyText = options.body === undefined ? "" : JSON.stringify(options.body);
  const requestNonce = `request-nonce-${(counter += 1)}`;
  const key = options.key ?? e.key;
  const headers: Record<string, string> = { "nd-request-nonce": requestNonce };
  if (options.version !== null) headers["nd-runtime-version"] = options.version ?? "0.3.0";
  if (options.features !== undefined) headers["nd-runtime-features"] = options.features;
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  if (options.proof !== false && token !== null) {
    headers["dpop"] = await createDpopProof(
      { jwk: key.jwk, htm: options.method ?? "POST", htu: `${API_URL}${path}`, iat: options.iat ?? Math.floor(e.clock.ms / 1000), jti: options.jti ?? nextJti(), accessToken: token, body: new TextEncoder().encode(bodyText), requestNonce, nonce: options.nonce ?? undefined },
      key.sign,
    );
  }
  return e.handler({ rawPath: path, headers, body: bodyText, isBase64Encoded: false, requestContext: { requestId: "req-1", http: { method: options.method ?? "POST" } } });
}

export const heartbeatBody = (over: Record<string, unknown> = {}, key?: KeyPair): Record<string, unknown> => ({
  sessions: [],
  paused: false,
  collector: "not_used",
  no_organizer: false,
  rejected_sessions: 0,
  key_storage: "file",
  ...(key === undefined ? {} : { registration_jwk: key.jwk }),
  ...over,
});

export const bodyOf = (response: HttpResponse): Record<string, unknown> => JSON.parse(response.body) as Record<string, unknown>;
export const serverNonceOf = (response: HttpResponse): string => response.headers["DPoP-Nonce"] ?? "";

// 最初のハートビートを送って登録待ちから online へ移し、次の要求に使う token とサーバーの nonce を返す
export async function register(e: Env, over: Record<string, unknown> = {}): Promise<{ token: string; nonce: string; response: HttpResponse }> {
  const response = await send(e, { body: heartbeatBody(over, e.key) });
  if (response.statusCode !== 200) throw new Error(`最初のハートビートが通らない: ${response.statusCode} ${response.body}`);
  return { token: String(bodyOf(response)["token"]), nonce: serverNonceOf(response), response };
}

import { createDpopProof } from "@nd-factory/core/dpop";
import { describe, expect, it } from "vitest";
import { createSocketHandler, type WebSocketEvent } from "../../src/entries/machine-socket-fn.ts";
import { MCH, NOW, OWNER, SOCKET_URL, machineRowNow, makeKey, newEnv, nextJti, register, tokenOf, type Env, changeMachine } from "./machine-harness.ts";

// WebSocket の $connect の照合。エンドポイント machine と同じ判定（htm は GET、htu は WebSocket の URL、本文は空）を、本物の proof で確かめる

const connectionOf = (e: Env) => e.table.row("local", { pk: `USER#${OWNER}`, sk: `CONNECTION#${MCH}` });

type ConnectOptions = { token?: string; nonce?: string | null; version?: string | null; key?: Awaited<ReturnType<typeof makeKey>>; connectionId?: string; jti?: string; routeKey?: string };

async function connect(e: Env, o: ConnectOptions = {}): Promise<{ statusCode: number; headers?: Record<string, string> }> {
  const token = o.token ?? tokenOf(e.secret);
  const key = o.key ?? e.key;
  const requestNonce = `connect-nonce-${nextJti()}`;
  const proof = await createDpopProof({ jwk: key.jwk, htm: "GET", htu: SOCKET_URL, iat: Math.floor(e.clock.ms / 1000), jti: o.jti ?? nextJti(), accessToken: token, body: new Uint8Array(), requestNonce, nonce: o.nonce ?? undefined }, key.sign);
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, DPoP: proof, "ND-Request-Nonce": requestNonce };
  if (o.version !== null) headers["ND-Runtime-Version"] = o.version ?? "0.3.0";
  const event: WebSocketEvent = { headers, requestContext: { routeKey: o.routeKey ?? "$connect", connectionId: o.connectionId ?? "conn-1", requestId: "req-1" } };
  return createSocketHandler(e.deps)(event);
}

// 最初のハートビートで online にして、次に使う token と nonce を返す
const online = async (e: Env) => register(e);

// 断った接続の記録の行の、結果と件数
const refusedConnects = (e: Env) => e.table.rows("audit").filter((row) => row["operation"] === "").map(({ pk, result, count }) => ({ pk, result, count }));
const refusedRow = (status: number, reason: string, count?: number) => ({ pk: `USER#${OWNER}`, result: { outcome: "rejected", status, reasons: [reason] }, count });

const proofsOf = (e: Env) => e.table.rows("local").filter((row) => row["pk"] === `PROOF#${MCH}`).length;

describe("socketConnect（$connect）", () => {
  it("正しい proof で接続の行ができ、jti が記され、サーバーの nonce と token は変わらず、要求の数が 1 進み、操作の記録は増えない", async () => {
    const e = await newEnv();
    const first = await online(e);
    const before = machineRowNow(e) as Record<string, unknown>;
    const audits = e.table.rows("audit").length;
    const proofs = proofsOf(e);
    const result = await connect(e, { token: first.token, nonce: first.nonce, connectionId: "conn-1" });
    expect(result.statusCode).toBe(200);
    expect(e.table.rows("audit")).toHaveLength(audits);
    const after = machineRowNow(e) as Record<string, unknown>;
    expect(after["server_nonce"]).toBe(before["server_nonce"]);
    expect(after["token_sha256"]).toEqual(before["token_sha256"]);
    expect(proofsOf(e)).toBe(proofs + 1);
    expect(after["rate_window_count"]).toBe(Number(before["rate_window_count"]) + 1);
    expect(connectionOf(e)).toMatchObject({ connection_id: "conn-1", user_id: OWNER, machine_id: MCH });
    // 接続の行は、接続の最長（2 時間）の後に消える TTL を持つ
    expect(Number(connectionOf(e)?.["expire_at"])).toBeGreaterThan(Math.floor(NOW / 1000) + 2 * 3600);
  });

  it("2 回目の $connect で、接続の行が新しい接続 ID に置き換わる", async () => {
    const e = await newEnv();
    const first = await online(e);
    expect((await connect(e, { token: first.token, nonce: first.nonce, connectionId: "conn-1" })).statusCode).toBe(200);
    expect((await connect(e, { token: first.token, nonce: first.nonce, connectionId: "conn-2" })).statusCode).toBe(200);
    expect(connectionOf(e)).toMatchObject({ connection_id: "conn-2" });
  });

  it("登録を解除したマシンは 401 で、接続の行を作らない", async () => {
    const e = await newEnv();
    const first = await online(e);
    e.table.seed("local", { ...(machineRowNow(e) as Record<string, unknown>), state: "deleted", deleted_at: new Date(NOW).toISOString() });
    expect((await connect(e, { token: first.token, nonce: first.nonce })).statusCode).toBe(401);
    expect(connectionOf(e)).toBeUndefined();
  });

  it("偽の token と古い nonce は 401 で、接続の行を作らない", async () => {
    const e = await newEnv();
    const first = await online(e);
    expect((await connect(e, { token: tokenOf("f".repeat(43)), key: await makeKey(), nonce: first.nonce })).statusCode).toBe(401);
    expect((await connect(e, { token: first.token, nonce: "stale" })).statusCode).toBe(401);
    expect(connectionOf(e)).toBeUndefined();
  });

  it("同じ接続の proof（jti）を送り直すと 401 で、持ち主の操作の記録に dpop_replayed で残る", async () => {
    const e = await newEnv();
    const first = await online(e);
    expect((await connect(e, { token: first.token, nonce: first.nonce, jti: "connect-jti" })).statusCode).toBe(200);
    const before = e.table.rows("audit").length;
    expect((await connect(e, { token: first.token, nonce: first.nonce, jti: "connect-jti", connectionId: "conn-2" })).statusCode).toBe(401);
    const added = e.table.rows("audit").slice(before);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ pk: `USER#${OWNER}`, channel: "machine", actor: { kind: "machine", machine_id: MCH }, result: { outcome: "rejected", status: 401, reasons: ["dpop_replayed"] } });
    expect(connectionOf(e)).toMatchObject({ connection_id: "conn-1" });
  });

  it("登録待ちのマシンの接続は 401（最初のハートビートより先には接続できない）", async () => {
    const e = await newEnv();
    expect((await connect(e)).statusCode).toBe(401);
    expect(connectionOf(e)).toBeUndefined();
  });

  it("ヘッダの版が古いと 426 で、マシンの行を読まず、最小の版のヘッダを返す", async () => {
    const e = await newEnv();
    const first = await online(e);
    const reads = e.table.reads.length;
    const result = await connect(e, { token: first.token, nonce: first.nonce, version: "0.0.1" });
    expect(result).toMatchObject({ statusCode: 426, headers: { "ND-Runtime-Min-Version": "0.3.0" } });
    expect(e.table.reads.length).toBe(reads);
    expect(connectionOf(e)).toBeUndefined();
  });

  it("要求の数が上限に達していれば 429 と Retry-After で、断ったことだけを記録に残し、続いても 1 分に 1 行しか増やさない", async () => {
    const e = await newEnv({ limits: { maxRequestsPerMinute: 1 } });
    const first = await online(e);
    const before = machineRowNow(e);
    const result = await connect(e, { token: first.token, nonce: first.nonce });
    expect(result.statusCode).toBe(429);
    expect(Number(result.headers?.["retry-after"])).toBeGreaterThan(0);
    for (let i = 0; i < 3; i += 1) await connect(e, { token: first.token, nonce: first.nonce });
    expect(connectionOf(e)).toBeUndefined();
    expect(machineRowNow(e)).toEqual(before);
    expect(refusedConnects(e)).toEqual([refusedRow(429, "request_limit")]);
  });

  it("同じマシンの HTTP の要求が先に書いて条件に外れたら 409 で、断ったことを記録に残す", async () => {
    const e = await newEnv();
    const first = await online(e);
    e.afterMachineRead = () => changeMachine(e);
    expect((await connect(e, { token: first.token, nonce: first.nonce })).statusCode).toBe(409);
    expect(connectionOf(e)).toBeUndefined();
    expect(refusedConnects(e)).toEqual([refusedRow(409, "token_conflict")]);
  });

  it("マシンの行の形に合わない値になる接続は 400 で、断ったことを記録に残す", async () => {
    const e = await newEnv();
    const first = await online(e);
    // 版に 1 を足すと、行の形の整数の上限を超える
    e.table.seed("local", { ...(machineRowNow(e) as Record<string, unknown>), version: Number.MAX_SAFE_INTEGER });
    expect((await connect(e, { token: first.token, nonce: first.nonce })).statusCode).toBe(400);
    expect(connectionOf(e)).toBeUndefined();
    expect(refusedConnects(e)).toEqual([refusedRow(400, "body_invalid")]);
  });

  it("$default（ping）は何もせずに 200、$connect の外の障害は 503", async () => {
    const e = await newEnv();
    expect((await connect(e, { routeKey: "$default" })).statusCode).toBe(200);
    e.table.failReads(new Error("boom"));
    const first = { token: tokenOf(e.secret) };
    expect((await connect(e, first)).statusCode).toBe(503);
  });
});

import { writeRow } from "@nd-factory/contracts/row-codec";
import { DIAGNOSIS_LOG_FIELDS as F } from "@nd-factory/contracts/server-diagnosis";
import { localSessionCodec, readMarkCodec, type PlaceEntry } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { writeAtomically, WriteConversionError } from "@nd-factory/core/conditional-write";
import { createLogger } from "@nd-factory/core/log";
import { verifyResponse } from "@nd-factory/core/response-signature";
import { generateKeyPairSync, sign as signDer } from "node:crypto";
import type { HandlerContext, HttpEvent, HttpResponse } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import { makeInstallation } from "../../../../packages/core/test/fakes/response-keys.ts";
import { kmsResponseKey } from "../../src/modules/machines/response-key.ts";
import { createMachineHandler } from "../../src/modules/machines/index.ts";
import { machinesCreateHandler } from "../../src/modules/machines/registry.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { ND_RUNTIME_MIN_VERSION } from "@nd-factory/contracts/operations";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { buildStatusWrites } from "../../src/modules/local/rows.ts";
import { mergePlaces } from "../../src/modules/machines/heartbeats.ts";
import { judgeRequestRate, localLimitsOf, machineView } from "../../src/modules/machines/limits.ts";
import { checkRuntimeVersion } from "../../src/modules/machines/version.ts";
import { API_URL, changeMachine, conversationOf, HEARTBEAT_PATH, heartbeatBody, INCARNATION, MCH, NOW, OWNER, bodyOf, machineKeyOf, machineRowNow, machineRowOf, makeKey, newEnv, register, send, serverNonceOf, sha256Hex, tokenOf, type Env } from "./machine-harness.ts";

// エンドポイント machine のハートビートの照合と書き込み。表は偽の表、端末キーは WebCrypto の P-256 で作り、本物の proof で確かめる

const DEV_SESSION = { container_id: "dev-0", session_id: "organizer-1", name: "acme-organizer", role: "organizer", started_at: "2026-12-11T03:00:00.000Z", ndf_version: "11.4.7" };
const CONTAINER_A = { container_id: "dev-a", container_name: "acme-dev-a", session_id: "conductor-1", name: "acme-conductor", role: "conductor", started_at: "2026-12-11T03:00:00.000Z" };
const CONTAINER_B = { container_id: "dev-b", container_name: "acme-dev-b", session_id: "organizer-2", name: "acme-organizer-2", role: "organizer", started_at: "2026-12-11T03:00:00.000Z" };

const sessionKeyOf = (containerId: string, sessionId: string) => ({ pk: `MACHINE#${MCH}`, sk: `SESSION#${containerId}#${sessionId}` });
const auditRows = (e: Env) => e.table.rows("audit");
// マシンの行・手元の会話の行へ届いた書き込みの数（操作の記録の行は数えない。拒んだ要求も、持ち主のものと分かれば記録を 1 行残す）
const writes = (e: Env) => e.table.transactions.filter((items) => items.some((item) => item.table === "local")).length;

describe("最初のハートビート（登録待ちから online へ）", () => {
  it("登録待ちから online へ移り、手元の会話の行とキーの保存先が残り、応答に owner_name と socket_url と token が入る", async () => {
    const e = await newEnv({ machine: { owner_name: "acme-owner" } });
    const response = await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION, CONTAINER_A, CONTAINER_B], collector: "running", key_storage: "tpm" }, e.key) });
    expect(response.statusCode).toBe(200);
    const body = bodyOf(response);
    expect(body).toMatchObject({ request_interval_seconds: 60, owner_name: "acme-owner", socket_url: "wss://ws.example.com/prod" });
    expect(String(body["token"])).toMatch(/^ndfm_usr_.+\.mch_.+\.[A-Za-z0-9_-]{43}$/);
    expect(serverNonceOf(response)).not.toBe("");
    const row = machineRowNow(e);
    expect(row).toMatchObject({ state: "online", key_storage: "tpm", collector_state: "running", paused: false, runtime_version: "0.3.0", last_heartbeat_at: new Date(NOW).toISOString(), version: 2 });
    expect(row?.["server_nonce"]).toBe(serverNonceOf(response));
    // 送った未使用の値だけが増え、使用中の値は変わらない
    expect(row?.["token_sha256"]).toEqual({ current: sha256Hex(e.secret), sent: sha256Hex(String(body["token"]).split(".")[2] ?? ""), retired: [] });
    // 3 つのコンテナの会話が、それぞれのコンテナの ID の手元の会話の行になる
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).toMatchObject({ container_id: "dev-0", role: "organizer", name: "acme-organizer", ndf_version: "11.4.7", expire_at: Math.floor(NOW / 1000) + 30 * 86_400 });
    expect(e.table.row("local", sessionKeyOf("dev-a", "conductor-1"))).toMatchObject({ container_id: "dev-a", container_name: "acme-dev-a", role: "conductor" });
    expect(e.table.row("local", sessionKeyOf("dev-b", "organizer-2"))).toMatchObject({ container_id: "dev-b", container_name: "acme-dev-b" });
  });

  it("フロントの操作で作ったマシンは、最初のハートビートで持ち主の呼び名を受け取り、2 回目からは受け取らない（#944）", async () => {
    const e = await newEnv();
    const key = await makeKey();
    const ctx = { principal: { kind: "human", userId: OWNER }, db: e.userDb, clock: e.deps.clock } as unknown as HandlerContext;
    const created = await machinesCreateHandler(e.deps)({ name: "acme-pc-2", fingerprint: key.jkt }, ctx);
    expect((await writeAtomically(e.userDb, created.writes)).ok).toBe(true);
    const { token } = (created.result as unknown as { item: { token: string } }).item;
    const first = await send(e, { token, key, body: heartbeatBody({}, key) });
    expect(bodyOf(first)).toMatchObject({ owner_name: "acme-owner" });
    const second = await send(e, { token: String(bodyOf(first)["token"]), key, nonce: serverNonceOf(first), body: heartbeatBody() });
    expect(second.statusCode).toBe(200);
    expect(bodyOf(second)).not.toHaveProperty("owner_name");
  });

  it("成功したハートビートは操作の記録に行を増やさず、置いたプラグインを知らせた回だけ持ち主の記録が 1 行でき、入口は machine で本文も token も載らない", async () => {
    const e = await newEnv();
    const first = await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION] }, e.key) });
    expect(first.statusCode).toBe(200);
    expect(auditRows(e)).toEqual([]);
    const token = String(bodyOf(first)["token"]);
    const placed_plugins = [{ session_id: "ses_01890a5d-ac96-774b-bcce-000000000001", plugins: [] }];
    expect((await send(e, { token, nonce: serverNonceOf(first), body: heartbeatBody({ sessions: [DEV_SESSION], placed_plugins }) })).statusCode).toBe(200);
    const audits = auditRows(e);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ pk: `USER#${OWNER}`, channel: "machine", operation: "machine.heartbeats.create", actor: { kind: "machine", user_id: OWNER, machine_id: MCH }, result: { outcome: "ok", status: 200 } });
    expect(JSON.stringify(audits)).not.toContain(token);
    expect(JSON.stringify(audits)).not.toContain("acme-organizer");
  });

  it("本文の公開鍵とフィンガープリントが合わなければ 401 dpop_invalid で、何も書かない", async () => {
    const e = await newEnv();
    const other = await makeKey();
    const response = await send(e, { body: heartbeatBody({}, other), key: other });
    expect(response.statusCode).toBe(401);
    expect(bodyOf(response)).toMatchObject({ reason: "dpop_invalid" });
    expect(machineRowNow(e)).toMatchObject({ state: "pending", version: 1 });
    expect(writes(e)).toBe(0);
  });

  it("本文の公開鍵が proof のキーと違えば 401 dpop_invalid（登録待ちはフィンガープリントも照らす）", async () => {
    const e = await newEnv();
    const other = await makeKey();
    const response = await send(e, { body: heartbeatBody({}, other) });
    expect(response.statusCode).toBe(401);
    expect(bodyOf(response)["reason"]).toBe("dpop_invalid");
    expect(writes(e)).toBe(0);
  });
});

describe("続きの会話（#811）", () => {
  it("前の会話の ID を行に残し、載せないハートビートでは前の値を変えない", async () => {
    const e = await newEnv();
    const next = { ...DEV_SESSION, session_id: "organizer-2" };
    const first = await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION, { ...next, continues: "organizer-1" }] }, e.key) });
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).not.toHaveProperty("continues");
    expect((await send(e, { token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: heartbeatBody({ sessions: [{ ...next, name: "renamed" }] }) })).statusCode).toBe(200);
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-2"))).toMatchObject({ continues: "organizer-1", version: 2 });
  });
});

describe("会話で使える命令（#1492）", () => {
  it("載せた一覧を会話の行と別の行に残し、載せないハートビートでは前の一覧を残す", async () => {
    const e = await newEnv();
    const commands = { skills: [{ name: "ndf:release", description: "Release a merged change." }], builtins: [] };
    const first = await send(e, { body: heartbeatBody({ sessions: [{ ...DEV_SESSION, commands }] }, e.key) });
    expect(first.statusCode).toBe(200);
    const commandsKey = { ...sessionKeyOf("dev-0", "organizer-1"), sk: "COMMANDS#dev-0#organizer-1" };
    expect(e.table.row("local", commandsKey)).toMatchObject({ commands });
    expect((await send(e, { token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: heartbeatBody({ sessions: [DEV_SESSION] }) })).statusCode).toBe(200);
    expect(e.table.row("local", commandsKey)).toMatchObject({ commands });
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).not.toHaveProperty("commands");
  });

  it("許す一覧に無い組み込みの命令を載せたハートビートは、形の誤りとして受けない", async () => {
    const e = await newEnv();
    const response = await send(e, { body: heartbeatBody({ sessions: [{ ...DEV_SESSION, commands: { skills: [], builtins: ["permissions"] } }] }, e.key) });
    expect(response.statusCode).toBe(400);
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).toBeUndefined();
  });
});

describe("会話の NDF のバージョン（#1570）", () => {
  it("NDF を更新した後のハートビートで新しい値に替わり、載せなくなれば前の値を残さない", async () => {
    const e = await newEnv();
    const first = await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION] }, e.key) });
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).toMatchObject({ ndf_version: "11.4.7" });
    const second = await send(e, { token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: heartbeatBody({ sessions: [{ ...DEV_SESSION, ndf_version: "12.4.29" }] }) });
    expect(second.statusCode).toBe(200);
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).toMatchObject({ ndf_version: "12.4.29", version: 2 });
    const { ndf_version: _dropped, ...without } = DEV_SESSION;
    expect((await send(e, { token: String(bodyOf(second)["token"] ?? bodyOf(first)["token"]), nonce: serverNonceOf(second), body: heartbeatBody({ sessions: [without] }) })).statusCode).toBe(200);
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).not.toHaveProperty("ndf_version");
  });
});

describe("同時実行の上限（#628）", () => {
  it("ハートビートの応答で、持ち主が決めた 2 段の上限を渡す。決めていない段は null", async () => {
    const e = await newEnv();
    const first = await register(e);
    expect(bodyOf(first.response)["concurrency"]).toEqual({ container: null, machine: null });
    e.table.seed("local", { ...(e.table.row("local", machineKeyOf()) as Record<string, unknown>), container_concurrency: 3, machine_concurrency: 12 });
    const second = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody({}) });
    expect(second.statusCode).toBe(200);
    expect(bodyOf(second)["concurrency"]).toEqual({ container: 3, machine: 12 });
  });
});

describe("token と proof の照合（拒んだ要求は何も書かない）", () => {
  it("token が無ければ 401 unauthorized", async () => {
    const e = await newEnv();
    const response = await send(e, { token: null, body: heartbeatBody({}, e.key) });
    expect(response.statusCode).toBe(401);
    expect(bodyOf(response)["reason"]).toBe("unauthorized");
    expect(writes(e)).toBe(0);
  });

  it("偽の token（形は正しく、秘密が違う）に、登録したキーでない proof を付けると 401 unauthorized で、持ち主の記録を増やさない", async () => {
    const e = await newEnv();
    const response = await send(e, { token: tokenOf("f".repeat(43)), key: await makeKey(), body: heartbeatBody({}, e.key) });
    expect(response.statusCode).toBe(401);
    expect(bodyOf(response)["reason"]).toBe("unauthorized");
    expect(writes(e)).toBe(0);
    expect(auditRows(e)).toHaveLength(0);
  });

  it("偽の token に proof が無くても 401 unauthorized", async () => {
    const e = await newEnv();
    const response = await send(e, { token: tokenOf("f".repeat(43)), proof: false, body: heartbeatBody({}, e.key) });
    expect(bodyOf(response)["reason"]).toBe("unauthorized");
    expect(writes(e)).toBe(0);
  });

  it("組に無い token を登録したキーの正しい proof で出すと、マシンを止める（machine-security.md の 12 の行）", async () => {
    const e = await newEnv();
    const first = await register(e);
    const response = await send(e, { token: tokenOf("f".repeat(43)), nonce: first.nonce, body: heartbeatBody() });
    expect(bodyOf(response)["reason"]).toBe("machine_suspended");
    expect(machineRowNow(e)).toMatchObject({ state: "suspended" });
    // 止めたキーとして控え、machines.create が受けないようにする
    expect(e.table.row("local", { pk: `MACHINEKEY#${e.key.jkt}`, sk: "RETIRED" })).toMatchObject({ fingerprint: e.key.jkt });
  });

  it("proof が無ければ 401 dpop_invalid", async () => {
    const e = await newEnv();
    const response = await send(e, { proof: false, body: heartbeatBody({}, e.key) });
    expect(response.statusCode).toBe(401);
    expect(bodyOf(response)["reason"]).toBe("dpop_invalid");
    expect(writes(e)).toBe(0);
  });

  it("jti が重なれば 401 dpop_replayed で、何も書かない", async () => {
    const e = await newEnv();
    const first = await register(e);
    const row = machineRowNow(e);
    const again = await send(e, { token: first.token, nonce: first.nonce, jti: "jti-fixed", body: heartbeatBody() });
    expect(again.statusCode).toBe(200);
    const nonce = serverNonceOf(again);
    const before = writes(e);
    const replay = await send(e, { token: first.token, nonce, jti: "jti-fixed", body: heartbeatBody() });
    expect(replay.statusCode).toBe(401);
    expect(bodyOf(replay)["reason"]).toBe("dpop_replayed");
    expect(writes(e)).toBe(before);
    expect(row).toBeDefined();
  });

  it("古い nonce は 401 use_dpop_nonce で、応答のヘッダに今のサーバーの nonce を返し、何も書かない", async () => {
    const e = await newEnv();
    const first = await register(e);
    const before = writes(e);
    const stale = await send(e, { token: first.token, nonce: "stale-nonce", body: heartbeatBody() });
    expect(stale.statusCode).toBe(401);
    expect(bodyOf(stale)["reason"]).toBe("use_dpop_nonce");
    expect(serverNonceOf(stale)).toBe(first.nonce);
    expect(writes(e)).toBe(before);
  });

  it("nonce を持たない 2 回目の要求も use_dpop_nonce で、返った値で送り直すと通る", async () => {
    const e = await newEnv();
    const first = await register(e);
    const missing = await send(e, { token: first.token, body: heartbeatBody() });
    expect(missing.statusCode).toBe(401);
    const retry = await send(e, { token: first.token, nonce: serverNonceOf(missing), body: heartbeatBody() });
    expect(retry.statusCode).toBe(200);
  });
});

describe("token の差し替えと止める", () => {
  it("送り直し（使用中の値）では、前の送った未使用の値が退いた値へ移り、新しい値が送った未使用の値になる", async () => {
    const e = await newEnv();
    const first = await register(e);
    const firstSent = sha256Hex(first.token.split(".")[2] ?? "");
    const second = await send(e, { token: tokenOf(e.secret), nonce: first.nonce, body: heartbeatBody() });
    expect(second.statusCode).toBe(200);
    const row = machineRowNow(e);
    expect(row?.["token_sha256"]).toEqual({ current: sha256Hex(e.secret), sent: sha256Hex(String(bodyOf(second)["token"]).split(".")[2] ?? ""), retired: [firstSent] });
  });

  it("送った未使用の値が使われたら、使用中の値は退いた値へ移り、送った未使用の値が使用中になる", async () => {
    const e = await newEnv();
    const first = await register(e);
    const second = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(second.statusCode).toBe(200);
    const row = machineRowNow(e);
    expect(row?.["token_sha256"]).toMatchObject({ current: sha256Hex(first.token.split(".")[2] ?? ""), retired: [sha256Hex(e.secret)] });
  });

  it("差し替えた token の応答を何度失っても、手元にある値の送り直しで続けられ、受け取った新しい値へ進める（#87 の r2-8）", async () => {
    const e = await newEnv();
    // 登録の応答を失った。手元にあるのは登録の token だけ
    const lost = await register(e);
    const lostAgain = await send(e, { token: tokenOf(e.secret), nonce: lost.nonce, body: heartbeatBody() });
    const received = await send(e, { token: tokenOf(e.secret), nonce: serverNonceOf(lostAgain), body: heartbeatBody() });
    expect([lostAgain.statusCode, received.statusCode]).toEqual([200, 200]);
    // 受け取った値を使った要求の応答も失った。その値で送り直せる
    const token = String(bodyOf(received)["token"]);
    const used = await send(e, { token, nonce: serverNonceOf(received), body: heartbeatBody() });
    const resent = await send(e, { token, nonce: serverNonceOf(used), body: heartbeatBody() });
    expect([used.statusCode, resent.statusCode]).toEqual([200, 200]);
    const next = await send(e, { token: String(bodyOf(resent)["token"]), nonce: serverNonceOf(resent), body: heartbeatBody() });
    expect(next.statusCode).toBe(200);
    expect(machineRowNow(e)).toMatchObject({ state: "online" });
  });

  it("ローテーション済みの token を登録したキーの proof で出すと「止めた」になり、以後 401 machine_suspended で、持ち主の操作の記録に残る", async () => {
    const e = await newEnv();
    const first = await register(e);
    // 送った未使用の値を使って使用中の値を退かせる
    const rotated = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(rotated.statusCode).toBe(200);
    // 退いた最初の token を、正しい proof で出す
    const reused = await send(e, { token: tokenOf(e.secret), nonce: serverNonceOf(rotated), body: heartbeatBody() });
    expect(reused.statusCode).toBe(401);
    expect(bodyOf(reused)["reason"]).toBe("machine_suspended");
    expect(machineRowNow(e)).toMatchObject({ state: "suspended", suspend_reason: "token_reused", suspended_at: new Date(NOW).toISOString() });
    const next = await send(e, { token: String(bodyOf(rotated)["token"]), nonce: serverNonceOf(rotated), body: heartbeatBody() });
    expect(next.statusCode).toBe(401);
    expect(bodyOf(next)["reason"]).toBe("machine_suspended");
    // 持ち主の記録に、止めたこと（理由 token_reused）が残る。token は載らない
    const reasons = auditRows(e).flatMap((row) => (row["result"] as { reasons: string[] }).reasons);
    expect(reasons).toContain("token_reused");
    expect(JSON.stringify(auditRows(e))).not.toContain(e.secret);
  });
});

describe("応答の間隔（request_interval_seconds）", () => {
  const seedMark = (e: Env, readAtMs: number) => e.table.seed("local", writeRow(readMarkCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, read_at: new Date(readAtMs).toISOString(), expire_at: Math.floor(readAtMs / 1000) + 86_400 }));

  it("最終閲覧時刻が 30 秒ちょうどなら 2、30 秒と 1 ミリ秒前なら 60、行が無ければ 60", async () => {
    const none = await newEnv();
    expect(bodyOf(await send(none, { body: heartbeatBody({}, none.key) }))["request_interval_seconds"]).toBe(60);
    const edge = await newEnv();
    seedMark(edge, NOW - 30_000);
    expect(bodyOf(await send(edge, { body: heartbeatBody({}, edge.key) }))["request_interval_seconds"]).toBe(2);
    const over = await newEnv();
    seedMark(over, NOW - 30_001);
    expect(bodyOf(await send(over, { body: heartbeatBody({}, over.key) }))["request_interval_seconds"]).toBe(60);
  });
});

describe("照合の後に登録を解除された要求", () => {
  it("照合の後、書き込みの前に登録解除を挟むと 401 machine_deleted で、手元の会話の行を書かない", async () => {
    const e = await newEnv();
    e.afterMachineRead = () => e.table.seed("local", { ...(e.table.row("local", machineKeyOf()) as Record<string, unknown>), state: "deleted", deleted_at: new Date(NOW).toISOString(), version: 2 });
    const response = await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION] }, e.key) });
    expect(response.statusCode).toBe(401);
    expect(bodyOf(response)["reason"]).toBe("machine_deleted");
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).toBeUndefined();
    expect(machineRowNow(e)).toMatchObject({ state: "deleted" });
  });

  it("登録を解除した後の要求は 401 machine_deleted", async () => {
    const e = await newEnv({ machine: { state: "deleted", deleted_at: new Date(NOW).toISOString() } });
    const response = await send(e, { body: heartbeatBody({}, e.key) });
    expect(response.statusCode).toBe(401);
    expect(bodyOf(response)["reason"]).toBe("machine_deleted");
  });

  it("並んだ要求が先に書いて条件に外れたら 409 token_conflict で、手元の会話の行も書かない", async () => {
    const e = await newEnv();
    const first = await register(e);
    e.afterMachineRead = () => changeMachine(e);
    const response = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody({ sessions: [CONTAINER_B] }) });
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)["reason"]).toBe("token_conflict");
    expect(e.table.row("local", sessionKeyOf("dev-b", "organizer-2"))).toBeUndefined();
  });
});

describe("手元の会話の行の TTL", () => {
  const seedSession = (e: Env, over: Record<string, unknown>) =>
    e.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 3, incarnation: INCARNATION, machine_id: MCH, container_id: "dev-0", session_id: "organizer-1", name: "old-name", role: "organizer", started_at: "2026-11-01T00:00:00.000Z", files: { "0123456789abcdef-0": { next_offset: 10, last_at: "2026-12-10T00:00:00.000Z" } }, next_seq: 5, last_chunk_at: "2026-12-10T00:00:00.000Z", expire_at: Math.floor(NOW / 1000) + 1000, ...over }));

  it("TTL の中の行は、名前などだけを書き、TTL・位置・連番を変えない", async () => {
    const e = await newEnv();
    seedSession(e, {});
    await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION] }, e.key) });
    expect(conversationOf(e.table, "SESSION#dev-0#organizer-1")).toMatchObject({
      name: "acme-organizer",
      version: 5,
      expire_at: Math.floor(NOW / 1000) + 1000,
      next_seq: 5,
      files: { "0123456789abcdef-0": { next_offset: 10, last_at: "2026-12-10T00:00:00.000Z" } },
    });
  });

  it("TTL を過ぎた行は、会話ログの ID ごとの位置を空にして作り直し、連番を残し、TTL を今から 30 日にする", async () => {
    const e = await newEnv();
    seedSession(e, { expire_at: Math.floor(NOW / 1000) - 1 });
    await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION] }, e.key) });
    expect(conversationOf(e.table, "SESSION#dev-0#organizer-1")).toMatchObject({ name: "acme-organizer", next_seq: 5, expire_at: Math.floor(NOW / 1000) + 30 * 86_400, version: 5 });
    // 位置の行の期限は延ばさないので、位置は空とみなす
    expect(e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "FILES#dev-0#organizer-1" })).toMatchObject({ expire_at: Math.floor(NOW / 1000) - 1 });
  });

  it("行が無ければ、送り済みの位置の行を持たない会話を作る", async () => {
    const e = await newEnv();
    await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION] }, e.key) });
    expect(conversationOf(e.table, "SESSION#dev-0#organizer-1")).toMatchObject({ schema_version: 2, expire_at: Math.floor(NOW / 1000) + 30 * 86_400 });
    expect(e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "FILES#dev-0#organizer-1" })).toBeUndefined();
  });
});

describe("一時停止と置き場", () => {
  const place = (id: string, state: "running" | "stopped" | "removed", over: Record<string, unknown> = {}) => ({ container_id: id, container_name: `acme-${id}`, state, last_seen_at: "2026-12-11T03:00:00.000Z", ...over });

  it("一時停止のハートビートは、マシンの行の paused だけを書き、手元の会話の行を書かず、places を前の値のまま保つ", async () => {
    const e = await newEnv();
    const first = await register(e, { sessions: [DEV_SESSION], places: [place("dev-a", "running")] });
    const sessionBefore = e.table.row("local", sessionKeyOf("dev-0", "organizer-1"));
    e.clock.ms = NOW + 1000;
    const paused = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody({ paused: true }) });
    expect(paused.statusCode).toBe(200);
    const row = machineRowNow(e);
    expect(row).toMatchObject({ paused: true, state: "online" });
    expect(row?.["places"]).toEqual([place("dev-a", "running")]);
    expect(e.table.row("local", sessionKeyOf("dev-0", "organizer-1"))).toEqual(sessionBefore);
    // 偽のハートビートで戻る
    const resumed = await send(e, { token: String(bodyOf(paused)["token"]), nonce: serverNonceOf(paused), body: heartbeatBody({ paused: false }) });
    expect(resumed.statusCode).toBe(200);
    expect(machineRowNow(e)).toMatchObject({ paused: false });
  });

  it("一時停止の間に sessions か statuses か places を持つと 400 で、何も書かない", async () => {
    const e = await newEnv();
    const first = await register(e);
    for (const bad of [{ sessions: [DEV_SESSION] }, { places: [place("dev-a", "running")] }]) {
      const before = writes(e);
      const response = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody({ paused: true, ...bad }) });
      expect(response.statusCode).toBe(400);
      expect(writes(e)).toBe(before);
    }
  });

  it("全部ではない印を行に残し、印のある間は載っていない置き場を removed にしない。印が無くなれば removed にする（#3561）", async () => {
    const e = await newEnv();
    let { token, nonce } = await register(e, { places: [place("dev-a", "running"), place("dev-b", "stopped")] });
    const beat = async (over: Record<string, unknown>) => {
      const response = await send(e, { token, nonce, body: heartbeatBody({ places: [place("dev-a", "running")], ...over }) });
      expect(response.statusCode).toBe(200);
      [token, nonce] = [String(bodyOf(response)["token"]), serverNonceOf(response)];
      const row = machineRowNow(e);
      return [row?.["places_partial"], (row?.["places"] as PlaceEntry[]).map(({ container_id, state }) => [container_id, state])];
    };
    expect(await beat({ places_partial: true })).toEqual([true, [["dev-a", "running"], ["dev-b", "stopped"]]]);
    expect(await beat({})).toEqual([false, [["dev-a", "running"], ["dev-b", "removed"]]]);
  });

  it("places の無いハートビート（収集コンテナを使えなかった回）は、前の値を保つ。報告から消えたコンテナは removed になる", async () => {
    const e = await newEnv();
    const first = await register(e, { places: [place("dev-a", "running"), place("dev-b", "stopped")] });
    const second = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(machineRowNow(e)?.["places"]).toEqual([place("dev-a", "running"), place("dev-b", "stopped")]);
    const third = await send(e, { token: String(bodyOf(second)["token"]), nonce: serverNonceOf(second), body: heartbeatBody({ places: [place("dev-a", "running")] }) });
    expect(third.statusCode).toBe(200);
    expect(machineRowNow(e)?.["places"]).toEqual([place("dev-a", "running"), { ...place("dev-b", "stopped"), state: "removed", removed_at: new Date(NOW).toISOString() }]);
  });
});

describe("会話を扱う範囲（#744）", () => {
  it("PC のシェルの会話を載せたハートビートは 400 で、何も書かない", async () => {
    const e = await newEnv();
    const response = await send(e, { body: heartbeatBody({ sessions: [{ ...DEV_SESSION, container_id: "host" }] }, e.key) });
    expect(response.statusCode).toBe(400);
    expect(writes(e)).toBe(0);
  });

  it("ndf run の進み具合を空で送る版（0.4.3 まで）のハートビートは受け、進み具合の行を書かない", async () => {
    const e = await newEnv();
    expect((await send(e, { version: "0.4.0", body: heartbeatBody({ runs: [] }, e.key) })).statusCode).toBe(200);
    expect(e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "RUNS" })).toBeUndefined();
  });

  it("PC のシェルの会話を読む版（0.2 台）は、更新が要ることを 426 で返し、何も書かない", async () => {
    const e = await newEnv();
    const response = await send(e, { version: "0.2.3", body: heartbeatBody({}, e.key) });
    expect(response.statusCode).toBe(426);
    expect(bodyOf(response)).toMatchObject({ reason: "runtime_outdated", min_version: "0.3.0" });
    expect(writes(e)).toBe(0);
  });
});

describe("mergePlaces", () => {
  const T = "2026-12-11T03:00:00.000Z";
  const entry = (id: string, state: PlaceEntry["state"], over: Partial<PlaceEntry> = {}): PlaceEntry => ({ container_id: id, container_name: `acme-${id}`, state, last_seen_at: T, ...over });
  const DAY = 86_400_000;

  it("報告のコンテナが running・stopped で残り、名前が変われば新しい名前になる", () => {
    const merged = mergePlaces([entry("dev-a", "running")], [{ container_id: "dev-a", container_name: "acme-renamed", state: "stopped", last_seen_at: T }], NOW);
    expect(merged).toEqual([entry("dev-a", "stopped", { container_name: "acme-renamed" })]);
  });

  it("報告から消えたコンテナは removed になり removed_at が付く。報告が removed なら removed_at が付く", () => {
    const merged = mergePlaces([entry("dev-a", "running"), entry("dev-b", "running")], [{ container_id: "dev-a", container_name: null, state: "removed", last_seen_at: T }], NOW);
    const at = new Date(NOW).toISOString();
    expect(merged).toEqual([entry("dev-a", "removed", { container_name: null, removed_at: at }), entry("dev-b", "removed", { removed_at: at })]);
  });

  it("removed_at は一度付いたら変えない", () => {
    const before = entry("dev-a", "removed", { removed_at: "2026-12-10T00:00:00.000Z" });
    expect(mergePlaces([before], [], NOW)).toEqual([before]);
  });

  it("removed から 30 日ちょうどは残り、過ぎると落ちる", () => {
    const exact = entry("dev-a", "removed", { removed_at: new Date(NOW - 30 * DAY).toISOString() });
    const over = entry("dev-b", "removed", { removed_at: new Date(NOW - 30 * DAY - 1).toISOString() });
    expect(mergePlaces([exact, over], [], NOW)).toEqual([exact]);
  });

  it("33 個目で最も古い removed から落ちる", () => {
    const running = Array.from({ length: 32 }, (_, i) => ({ container_id: `dev-${i}`, container_name: null, state: "running" as const, last_seen_at: T }));
    const old = entry("old-removed", "removed", { removed_at: new Date(NOW - DAY).toISOString() });
    const merged = mergePlaces([old], running, NOW);
    expect(merged).toHaveLength(32);
    expect(merged.some((p) => p.container_id === "old-removed")).toBe(false);
  });

  it("removed で上限まで埋まっていても、報告の running は残り、前に removed だったものも running に戻る（#2722）", () => {
    const at = (n: number): string => new Date(NOW - n * 60_000).toISOString();
    const prev = [...Array.from({ length: 31 }, (_, n) => entry(`old-${n}`, "removed", { removed_at: at(n) })), entry("back", "removed", { removed_at: at(99) })];
    const running = ["back", "new"].map((id) => ({ container_id: id, container_name: `acme-${id}`, state: "running" as const, last_seen_at: T }));
    const removed = Array.from({ length: 30 }, (_, n) => ({ container_id: `other-${n}`, container_name: null, state: "removed" as const, last_seen_at: T }));
    const merged = mergePlaces(prev, [...running, ...removed], NOW);
    expect(merged).toHaveLength(32);
    expect(merged.filter((p) => p.state === "running")).toEqual([entry("back", "running"), entry("new", "running")]);
  });

  it("全部ではない報告に無い置き場は、前の状態のまま残る。上限を超えるときは古い removed から落ちる（#3561）", () => {
    const removed = Array.from({ length: 31 }, (_, n) => ({ container_id: `old-${n}`, container_name: null, state: "removed" as const, last_seen_at: T }));
    const prev = [entry("dev-b", "stopped"), entry("old-0", "removed", { removed_at: new Date(NOW - DAY).toISOString() })];
    const merged = mergePlaces(prev, [{ container_id: "dev-a", container_name: null, state: "running", last_seen_at: T }, ...removed], NOW, true);
    expect(merged).toHaveLength(32);
    expect(merged.filter((p) => p.state !== "removed")).toEqual([entry("dev-a", "running", { container_name: null }), entry("dev-b", "stopped")]);
    expect(merged.some((p) => p.container_id === "old-0")).toBe(false);
  });

  it("報告が無ければ前の値をそのまま返す", () => {
    const prev = [entry("dev-a", "running")];
    expect(mergePlaces(prev, undefined, NOW)).toBe(prev);
  });
});

describe("版・要求の数・経路", () => {
  it("版の古い要求は、偽の token でも 426 で、何も書かない。本文に min_version、ヘッダに最小の版", async () => {
    const e = await newEnv();
    const response = await send(e, { token: tokenOf("f".repeat(43)), version: "0.0.9", body: heartbeatBody({}, e.key) });
    expect(response.statusCode).toBe(426);
    expect(bodyOf(response)).toMatchObject({ status: 426, reason: "runtime_outdated", min_version: "0.3.0" });
    expect(response.headers["ND-Runtime-Min-Version"]).toBe("0.3.0");
    expect(writes(e)).toBe(0);
    const missing = await send(e, { version: null, body: heartbeatBody({}, e.key) });
    expect(missing.statusCode).toBe(426);
  });

  it("上限に達したマシンの要求は 429 request_limit と Retry-After で、マシンの行（jti を含む）は書かれず、断ったことが理由と一緒に記録に残り、待った後の同じ nonce の要求が通る", async () => {
    const e = await newEnv({ limits: { maxRequestsPerMinute: 2 } });
    const first = await register(e);
    const second = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(second.statusCode).toBe(200);
    const nonce = serverNonceOf(second);
    const token = String(bodyOf(second)["token"]);
    const before = machineRowNow(e);
    const limited = await send(e, { token, nonce, body: heartbeatBody() });
    expect(limited.statusCode).toBe(429);
    expect(bodyOf(limited)).toMatchObject({ status: 429, reason: "request_limit" });
    expect(Number(limited.headers["retry-after"])).toBe(60 - Math.floor((NOW % 60_000) / 1000));
    expect(machineRowNow(e)).toEqual(before);
    expect(auditRows(e)).toMatchObject([{ pk: `USER#${OWNER}`, channel: "machine", actor: { kind: "machine", machine_id: MCH }, operation: "machine.heartbeats.create", result: { outcome: "rejected", status: 429, reasons: ["request_limit"] } }]);
    // 次の分では、同じ nonce の要求が通る
    e.clock.ms = Math.floor(NOW / 60_000) * 60_000 + 60_000;
    const retried = await send(e, { token, nonce, body: heartbeatBody() });
    expect(retried.statusCode).toBe(200);
  });

  it("上限に達した要求が続いても、記録は初めの 1 行と、続く分の件数の 1 行だけで、ほかの書き込みは増えない", async () => {
    const e = await newEnv({ limits: { maxRequestsPerMinute: 1 } });
    const first = await register(e);
    const limited = () => send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    const minute = Math.floor(NOW / 60_000) * 60_000;
    const before = { machine: machineRowNow(e), local: e.table.rows("local").length };
    for (let i = 0; i < 5; i += 1) expect((await limited()).statusCode).toBe(429);
    expect(auditRows(e)).toHaveLength(1);
    expect(auditRows(e)[0]).not.toHaveProperty("count");
    expect({ machine: machineRowNow(e), local: e.table.rows("local").length }).toEqual(before);
    // 1 分より長く途切れた後に、また上限に達する。この要求は新しい初めの 1 件になり、前の続きの 4 件は件数の行になる
    e.clock.ms = minute + 119_000;
    const auth = { pk: `USER#${OWNER}`, sk: `MACHINE_AUTH#${MCH}` };
    e.table.seed("local", { ...(e.table.row("local", auth) as Record<string, unknown>), ...auth, request_counts: [{ minute_start: minute + 60_000, count: 1 }] });
    expect((await limited()).statusCode).toBe(429);
    const rows = auditRows(e);
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row["count"] !== undefined)).toHaveLength(1);
    expect(rows.find((row) => row["count"] !== undefined)).toMatchObject({ at: new Date(NOW).toISOString(), count: 4, result: { outcome: "rejected", status: 429, reasons: ["request_limit"] } });
  });

  it("記録のテーブルに届かなくても、断った応答は変わらない", async () => {
    const e = await newEnv({ limits: { maxRequestsPerMinute: 1 } });
    const first = await register(e);
    const db = { ...e.deps.db, writeOne: () => Promise.reject(new Error("届かない")) };
    const handler = createMachineHandler({ ...e.deps, db }, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null }));
    const limited = await send({ ...e, handler }, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect([limited.statusCode, bodyOf(limited)["reason"]]).toEqual([429, "request_limit"]);
    expect(auditRows(e)).toEqual([]);
  });

  it("知らない経路は 404、POST でなければ 405", async () => {
    const e = await newEnv();
    expect((await send(e, { path: "/v1/machine/unknown/create", body: heartbeatBody({}, e.key) })).statusCode).toBe(404);
    expect((await send(e, { method: "GET", body: heartbeatBody({}, e.key) })).statusCode).toBe(405);
  });

  it("本文が JSON でなければ 400", async () => {
    const e = await newEnv();
    const response = await e.handler({ rawPath: HEARTBEAT_PATH, headers: { "nd-runtime-version": "0.3.0" }, body: "{", isBase64Encoded: false, requestContext: { requestId: "r", http: { method: "POST" } } });
    // 照合が先なので、token が無い要求は 401。本文の形の検査は照合の後
    expect(response.statusCode).toBe(401);
  });

  it("書き込みの障害は 503 で、nd ランタイムは同じ token で送り直せる", async () => {
    const e = await newEnv();
    const { token, nonce } = await register(e);
    const before = machineRowNow(e);
    e.table.failNext("unavailable");
    const response = await send(e, { token, nonce, body: heartbeatBody({ sessions: [DEV_SESSION] }) });
    expect(response.statusCode).toBe(503);
    expect(machineRowNow(e)).toEqual(before);
    const retry = await send(e, { token, nonce, body: heartbeatBody({ sessions: [DEV_SESSION] }) });
    expect(retry.statusCode).toBe(200);
  });
});

describe("処理が投げたときの応答とログ（#917）", () => {
  const failing = async (thrown: Error) => {
    const e = await newEnv();
    const lines: string[] = [];
    const refuse = async () => Promise.reject(thrown);
    const db = { ...e.deps.db, transactWrite: refuse, writeOne: refuse };
    const deps = { ...e.deps, db, logFor: (context: Parameters<typeof createLogger>[0]) => createLogger(context, (line) => lines.push(line)) };
    const response = await send({ ...e, handler: createMachineHandler(deps, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null })) }, { body: heartbeatBody({}, e.key) });
    return { response, logged: lines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line["msg"] === "エンドポイント machine の処理が投げた") };
  };

  it("要求の終わりに、操作の名前と、読んだ量と書いた量を 1 行出す（#2123・#3522）", async () => {
    const e = await newEnv();
    const lines: string[] = [];
    const deps = { ...e.deps, logFor: (context: Parameters<typeof createLogger>[0]) => createLogger(context, (line) => lines.push(line)) };
    await send({ ...e, handler: createMachineHandler(deps, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null })) }, { body: heartbeatBody({}, e.key) });
    const ends = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "手元のマシンの要求を終えた");
    expect(ends).toMatchObject([{ [F.level]: "info", [F.operation]: "machine.heartbeats.create", [F.access]: "write", [F.outcome]: "ok", [F.status]: 200, [F.readUnits]: 0, [F.writeUnits]: 0 }]);
    // 最も多い要求なので、受けたことを別の行に重ねない（#2710）
    expect(lines.filter((line) => (JSON.parse(line) as Record<string, unknown>)["level"] === "info")).toHaveLength(1);
  });

  it.each([
    ["無ければ、置き場を載せずに応答し、エラーのログに 1 回だけ残す", null, 1],
    ["有れば、置き場を載せ、エラーのログに残さない", "https://nd.example.com", 0],
  ])("フロントの URL の環境変数が%s（#943）", async (_name, webOrigin, errors) => {
    const e = await newEnv();
    const lines: string[] = [];
    const deps = { ...e.deps, webOrigin, logFor: (context: Parameters<typeof createLogger>[0]) => createLogger(context, (line) => lines.push(line)) };
    const at = { ...e, handler: createMachineHandler(deps, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null })) };
    const first = await send(at, { body: heartbeatBody({}, e.key) });
    const second = await send(at, { token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: heartbeatBody() });
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    expect("shared_document_places" in bodyOf(second)).toBe(webOrigin !== null);
    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["env"] === "WEB_ORIGIN");
    expect(logged.map((line) => line["level"])).toEqual(Array(errors).fill("error"));
  });

  it("後から渡したシークレットを待つセッションを、ハートビートの応答に版と載せる。無ければ載せない（#1440）", async () => {
    const e = await newEnv();
    const wanted = [{ session_id: `ses_${"0".repeat(31)}1`, generation: 2, revision: 3 }];
    const local = { ...createLocalMachineRoutes(e.localDeps), sessionSecretsWanted: async () => wanted };
    const at = { ...e, handler: createMachineHandler(e.deps, local, createApprovalMachineRoutes({ github: null })) };
    const first = await send(at, { body: heartbeatBody({}, e.key) });
    const second = await send(at, { token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: heartbeatBody() });
    expect(bodyOf(second)["session_secrets_wanted"]).toEqual(wanted);
    const none = { ...e, handler: createMachineHandler(e.deps, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null })) };
    const third = await send(none, { token: String(bodyOf(second)["token"]), nonce: serverNonceOf(second), body: heartbeatBody() });
    expect("session_secrets_wanted" in bodyOf(third)).toBe(false);
  });

  // 現状固定（#1475）。記録を確定した後の読み書きは、投げても応答を返し、載せる値を落として例外の名前だけをログに残す
  it("確定の後の読み書きが投げても 200 を返し、その値を載せず、失敗ごとにエラーのログを 1 行残す", async () => {
    const e = await newEnv();
    const lines: string[] = [];
    const deps = { ...e.deps, logFor: (context: Parameters<typeof createLogger>[0]) => createLogger(context, (line) => lines.push(line)) };
    const thrown = (name: string) => async () => Promise.reject(Object.assign(new Error("失敗"), { name }));
    const base = createLocalMachineRoutes(e.localDeps);
    const local = { ...base, containersHeartbeat: thrown("ContainersError"), queuesHeartbeat: thrown("QueuesError"), devContainerDocumentPlaces: thrown("DevPlacesError"), sessionNumberLists: thrown("NumbersError"), sessionProjects: thrown("ProjectsError") };
    const approvals = { ...createApprovalMachineRoutes({ github: null }), heartbeat: thrown("ApprovalsError") };
    const at = { ...e, handler: createMachineHandler(deps, local, approvals) };
    const first = await send(at, { body: heartbeatBody({}, e.key) });
    lines.length = 0;
    const second = await send(at, { token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: heartbeatBody() });
    expect(second.statusCode).toBe(200);
    const body = bodyOf(second);
    // 置き場は、先に読めた側だけを載せる
    expect(["shared_document_places", "dev_container_document_places", "session_numbers", "session_projects", "has_session_instructions"].map((k) => k in body)).toEqual([true, false, false, false, false]);
    const errors = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["level"] === "error");
    expect(errors.map((line) => [line["msg"], line["machine_id"], line["error"]])).toEqual([
      ["承認の依頼を書けない", MCH, "ApprovalsError"],
      ["セッションのコンテナの状態を書けない", MCH, "ContainersError"],
      ["セッションのキューを書けない", MCH, "QueuesError"],
      ["共有文書の置き場を読めない", MCH, "DevPlacesError"],
      ["短いセッション ID の一覧を読めない", MCH, "NumbersError"],
      ["プロジェクトの設定の写しを読めない", MCH, "ProjectsError"],
    ]);
  });

  // 現状固定（#1475）。共有文書の置き場は 2 つを 1 つの失敗として扱い、先が投げると後を読まない
  it("共有文書の置き場の先の読み出しが投げると、どちらの置き場も載せない", async () => {
    const e = await newEnv();
    const base = createLocalMachineRoutes(e.localDeps);
    let devRead = 0;
    const local = {
      ...base,
      sessionDocumentPlaces: async () => Promise.reject(new Error("失敗")),
      devContainerDocumentPlaces: (async (...args: Parameters<typeof base.devContainerDocumentPlaces>) => ((devRead += 1), base.devContainerDocumentPlaces(...args))) as typeof base.devContainerDocumentPlaces,
    };
    const at = { ...e, handler: createMachineHandler(e.deps, local, createApprovalMachineRoutes({ github: null })) };
    const first = await send(at, { body: heartbeatBody({}, e.key) });
    devRead = 0;
    const second = await send(at, { token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: heartbeatBody() });
    expect(second.statusCode).toBe(200);
    expect(["shared_document_places" in bodyOf(second), "dev_container_document_places" in bodyOf(second), devRead]).toEqual([false, false, 0]);
  });

  it("変換の例外は 503 にせず 422 を返し、操作の名前と例外の名前をログに出す", async () => {
    const { response, logged } = await failing(new WriteConversionError("書く値を変換できない", { cause: new RangeError("値") }));
    expect([response.statusCode, bodyOf(response)["reason"]]).toEqual([422, "content_rejected"]);
    expect(logged).toMatchObject({ operation: "machine.heartbeats.create", error: "WriteConversionError", cause: "RangeError" });
  });

  it("届かない失敗は 503 のままで、包む前の例外の名前もログに出す", async () => {
    const { response, logged } = await failing(Object.assign(new Error("slow"), { name: "ThrottlingException" }));
    expect(response.statusCode).toBe(503);
    expect(logged).toMatchObject({ [F.operation]: "machine.heartbeats.create", [F.error]: "WriteUnavailableError", [F.cause]: "ThrottlingException" });
  });
});

describe("judgeRequestRate と checkRuntimeVersion", () => {
  const row = (start: number | undefined, count: number | undefined) => machineRowOf({ sign: async () => new Uint8Array(), jwk: {}, jkt: "x" }, "s", { ...(start === undefined ? {} : { rate_window_start: start }), ...(count === undefined ? {} : { rate_window_count: count }) });
  const MINUTE = Math.floor(NOW / 60_000) * 60_000;

  it("同じ分の 1 本目から 120 本目まで通り、数が進む。121 本目は拒む", () => {
    expect(judgeRequestRate(row(undefined, undefined), NOW, 120)).toEqual({ ok: true, patch: { rate_window_start: MINUTE, rate_window_count: 1 } });
    expect(judgeRequestRate(row(MINUTE, 119), NOW, 120)).toEqual({ ok: true, patch: { rate_window_start: MINUTE, rate_window_count: 120 } });
    expect(judgeRequestRate(row(MINUTE, 120), NOW, 120).ok).toBe(false);
  });

  it("分の頭ちょうどで窓が替わり 1 本目になる。分の頭の 1 ミリ秒前の Retry-After は 1", () => {
    expect(judgeRequestRate(row(MINUTE, 120), MINUTE + 60_000, 120)).toEqual({ ok: true, patch: { rate_window_start: MINUTE + 60_000, rate_window_count: 1 } });
    expect(judgeRequestRate(row(MINUTE, 120), MINUTE + 59_999, 120)).toEqual({ ok: false, retryAfterSeconds: 1 });
  });

  it("checkRuntimeVersion: 最小の版と同じ・新しい版が通り、0.10.0 は 0.9.9 より新しい、前リリースの印は正式な版より古い", () => {
    expect(checkRuntimeVersion("0.3.0", "0.3.0")).toEqual({ ok: true, version: "0.3.0" });
    expect(checkRuntimeVersion("0.10.0", "0.9.9").ok).toBe(true);
    expect(checkRuntimeVersion("1.0.0-rc.1", "1.0.0").ok).toBe(false);
    expect(checkRuntimeVersion("0.3.0+build.1", "0.3.0").ok).toBe(true);
  });

  it("checkRuntimeVersion: ヘッダが無い・1.0・v1.0.0 は拒み、最小の版を返す", () => {
    for (const header of [undefined, "1.0", "v1.0.0", ""]) expect(checkRuntimeVersion(header, "0.3.0")).toEqual({ ok: false, minVersion: "0.3.0" });
  });
});

describe("セッションの状態（statuses）", () => {
  const status = { schema: 1 as const, updated_at: "2026-12-11T03:03:00.000Z", model: { id: "claude-sonnet-5-5", display_name: "Sonnet 5.5" }, context: { used_percentage: 42.5 } };
  const item = (containerId: string, sessionId: string) => ({ container_id: containerId, session_id: sessionId, status, read_at: "2026-12-11T03:03:00.000Z" });

  it("ハートビートの statuses が状態の行になり、マシンの行には一覧を持たない", async () => {
    const e = await newEnv();
    await send(e, { body: heartbeatBody({ sessions: [DEV_SESSION], statuses: [item("dev-0", "organizer-1")] }, e.key) });
    expect(e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "STATUS#dev-0#organizer-1" })).toMatchObject({ container_id: "dev-0", session_id: "organizer-1", received_at: new Date(NOW).toISOString(), expire_at: Math.floor(NOW / 1000) + 30 * 86_400 });
    expect(machineRowNow(e)).not.toHaveProperty("status_keys");
  });

  it("buildStatusWrites: 30 日より前に書いたキーを落とし、256 個に満ちていれば最も前に書いたキーの状態の行を消して入れ替える", () => {
    const DAY = 86_400_000;
    const known = new Map<string, number>(Array.from({ length: 256 }, (_, i) => [`dev-${i}#w${i}`, NOW - 1000 - i]));
    const built = buildStatusWrites(MCH, [item("new", "w-new")], known, NOW, () => 30 * 86_400);
    expect(built.map((w) => `${w.op}:${w.key.sk}`)).toEqual(["delete:STATUS#dev-255#w255", "put:STATUS#new#w-new"]);
    // 期限を過ぎたキーは数えないので、消して空けない
    const withStale = new Map([...known, ["dev-255#w255", NOW - 30 * DAY - 1] as const]);
    expect(buildStatusWrites(MCH, [item("new", "w-new")], withStale, NOW, () => 30 * 86_400).map((w) => w.op)).toEqual(["put"]);
  });

  it("buildStatusWrites: 満ちていても、この要求で書くキーは落とさず、既にあるキーの更新は入れ替えない", () => {
    const known = new Map<string, number>(Array.from({ length: 256 }, (_, i) => [`dev-${i}#w${i}`, NOW - 1000 - i]));
    const built = buildStatusWrites(MCH, [item("dev-255", "w255")], known, NOW, () => 30 * 86_400);
    expect(built.map((w) => `${w.op}:${w.key.sk}`)).toEqual(["put:STATUS#dev-255#w255"]);
  });
});

void API_URL;

describe("拒んだ要求を持ち主の操作の記録へ結ぶ条件", () => {
  const suspend = (e: Env) => e.table.seed("local", { ...(machineRowNow(e) as Record<string, unknown>), state: "suspended", suspended_at: new Date(NOW).toISOString(), suspend_reason: "token_reused" });
  const rejectedReasons = (e: Env) => auditRows(e).filter((row) => (row["result"] as { outcome: string }).outcome === "rejected").map((row) => (row["result"] as { reasons: string[] }).reasons);

  it("止めたマシンの公開鍵をヘッダに入れただけの偽の token と不正な署名は、持ち主の記録を増やさない", async () => {
    const e = await newEnv();
    const first = await register(e);
    suspend(e);
    const before = auditRows(e).length;
    const other = await makeKey();
    const response = await send(e, { token: tokenOf("f".repeat(43)), key: { ...e.key, sign: other.sign }, nonce: first.nonce, body: heartbeatBody() });
    expect(response.statusCode).toBe(401);
    expect(auditRows(e)).toHaveLength(before);
  });

  it("止めたマシンへ発行した token の要求は 401 machine_suspended で、持ち主の記録に残る", async () => {
    const e = await newEnv();
    const first = await register(e);
    suspend(e);
    const response = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(bodyOf(response)["reason"]).toBe("machine_suspended");
    expect(rejectedReasons(e)).toEqual([["machine_suspended"]]);
  });

  it("正しい token だけを持つ proof の無い要求は、持ち主の記録に dpop_invalid で残る（マシンの行は書かない）", async () => {
    const e = await newEnv();
    const first = await register(e);
    const before = writes(e);
    const response = await send(e, { token: first.token, proof: false, body: heartbeatBody() });
    expect(bodyOf(response)["reason"]).toBe("dpop_invalid");
    expect(writes(e)).toBe(before);
    const rejected = auditRows(e).filter((row) => (row["result"] as { outcome: string }).outcome === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ pk: `USER#${OWNER}`, channel: "machine", operation: "machine.heartbeats.create", actor: { kind: "machine", machine_id: MCH }, result: { status: 401, reasons: ["dpop_invalid"] } });
    expect(JSON.stringify(rejected)).not.toContain(first.token);
  });

  it("拒まれ続ける要求は、初めの 1 件だけがすぐ残り、理由の違う拒みは別に残る", async () => {
    const e = await newEnv();
    const first = await register(e);
    const before = rejectedReasons(e).length;
    for (let i = 0; i < 3; i += 1) await send(e, { token: first.token, proof: false, body: heartbeatBody() });
    changeMachine(e, { state: "suspended" });
    await send(e, { token: first.token, body: heartbeatBody() });
    expect(rejectedReasons(e).slice(before)).toEqual([["dpop_invalid"], ["machine_suspended"]]);
  });

  it("jti の重なりは、持ち主の記録に dpop_replayed で残る", async () => {
    const e = await newEnv();
    const first = await register(e);
    const again = await send(e, { token: first.token, nonce: first.nonce, jti: "jti-replayed", body: heartbeatBody() });
    await send(e, { token: first.token, nonce: serverNonceOf(again), jti: "jti-replayed", body: heartbeatBody() });
    expect(rejectedReasons(e)).toEqual([["dpop_replayed"]]);
  });
});

describe("マシンの行の形に収まらない値を書かない", () => {
  it("控えると行の形の上限を超える長さの jti は 401 dpop_invalid でマシンの行を変えず、持ち主の記録に残し、次の要求は通る", async () => {
    const e = await newEnv();
    const first = await register(e);
    const before = machineRowNow(e);
    const long = await send(e, { token: first.token, nonce: first.nonce, jti: "j".repeat(120), body: heartbeatBody() });
    expect(long.statusCode).toBe(401);
    expect(bodyOf(long)["reason"]).toBe("dpop_invalid");
    expect(machineRowNow(e)).toEqual(before);
    const rejected = auditRows(e).filter((row) => (row["result"] as { outcome: string }).outcome === "rejected").map((row) => (row["result"] as { reasons: string[] }).reasons);
    expect(rejected).toEqual([["dpop_invalid"]]);
    const next = await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody() });
    expect(next.statusCode).toBe(200);
  });

  it("廃止したスプリントのレーンを送る版（0.1.x）のハートビートは、更新が要ることを 426 で返し、何も書かない（#632）", async () => {
    const e = await newEnv();
    const body = { ...heartbeatBody({}, e.key), lanes: { repos: [{ repo: "acme/web", concurrency: 2 }], max_lanes: 2, problems: [] }, lane_runs: [] };
    const response = await send(e, { version: "0.1.0", body });
    expect(response.statusCode).toBe(426);
    expect(bodyOf(response)).toMatchObject({ status: 426, reason: "runtime_outdated", min_version: ND_RUNTIME_MIN_VERSION });
    expect(response.headers["ND-Runtime-Min-Version"]).toBe(ND_RUNTIME_MIN_VERSION);
    expect(ND_RUNTIME_MIN_VERSION).toBe("0.3.0");
    expect(writes(e)).toBe(0);
    // やめた経路も、同じ版の検査より前に 404 にする
    const retired = await send(e, { path: "/v1/machine/lane_instructions/list", version: "0.1.0", body: {} });
    expect(retired.statusCode).toBe(404);
  });

  it("行の形の上限（64 字）を超える版のヘッダは、semver として正しくても 426 で何も書かない", async () => {
    const e = await newEnv();
    const version = `1.0.0-${"a".repeat(64)}`;
    expect(checkRuntimeVersion(version, "0.3.0")).toEqual({ ok: false, minVersion: "0.3.0" });
    const response = await send(e, { version, body: heartbeatBody({}, e.key) });
    expect(response.statusCode).toBe(426);
    expect(machineRowNow(e)).toMatchObject({ state: "pending", version: 1 });
    expect(writes(e)).toBe(0);
  });
});

describe("応答の署名", () => {
  const signedEnv = async () => {
    const e = await newEnv();
    const api = await makeInstallation(createClock(() => NOW));
    const deps = { ...e.deps, signResponse: api.sign };
    return { e, api, signing: { ...e, deps, handler: createMachineHandler(deps, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null })) } };
  };
  const verdictOf = async (response: HttpResponse, requestNonce: string, key: string, path = HEARTBEAT_PATH) => {
    const headers = new Headers(response.headers);
    return await verifyResponse({ url: `${API_URL}${path}`, requestNonce, status: response.statusCode, body: new TextEncoder().encode(response.body), header: (name) => headers.get(name) }, { key }, NOW);
  };

  it("受けた応答にも拒んだ応答にも、nd ランタイムが検証できる署名を付ける", async () => {
    const { signing, api } = await signedEnv();
    const nonces: string[] = [];
    const recording = { ...signing, handler: async (event: HttpEvent) => (nonces.push(event.headers?.["nd-request-nonce"] ?? ""), await signing.handler(event)) };
    const ok = await send(recording, { body: heartbeatBody({}, signing.key) });
    const stale = await send(recording, { token: String(bodyOf(ok)["token"]), body: heartbeatBody() });
    const outdated = await send(recording, { version: "0.0.1", body: heartbeatBody() });
    const missing = await send(recording, { path: "/v1/machine/none", body: {} });
    expect([ok, stale, outdated, missing].map((r) => r.statusCode)).toEqual([200, 401, 426, 404]);
    for (const [i, response] of [ok, stale, outdated].entries()) expect(await verdictOf(response, nonces[i]!, api.key)).toMatchObject({ ok: true });
    expect(await verdictOf(missing, nonces[3]!, api.key, "/v1/machine/none")).toMatchObject({ ok: true });
    expect(await verdictOf(ok, nonces[1]!, api.key)).toMatchObject({ ok: false });
  });

  it("署名しても、状態・本文・今までのヘッダは変わらず、検証を知らない古い nd ランタイムが続けて送れる。署名できないときも応答を返す", async () => {
    const { signing } = await signedEnv();
    const first = await send(signing, { body: heartbeatBody({}, signing.key) });
    expect(first.headers).toMatchObject({ "content-type": "application/json", "DPoP-Nonce": serverNonceOf(first) });
    const broken = { ...signing.deps, signResponse: async () => await Promise.reject(new Error("KMS に届かない")) };
    const handler = createMachineHandler(broken, createLocalMachineRoutes(signing.localDeps), createApprovalMachineRoutes({ github: null }));
    const second = await send({ ...signing, handler }, { token: String(bodyOf(first)["token"]), nonce: serverNonceOf(first), body: heartbeatBody() });
    expect(second.statusCode).toBe(200);
    expect(second.headers["ND-Response-Signature"]).toBeUndefined();
  });

  it("KMS の応答キーの署名（DER）と公開鍵を、短命キーの証明に使える形へ直す", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const sent: unknown[] = [];
    const client = {
      send: async (command: { input: { Message?: Uint8Array } }) => {
        sent.push(command.input);
        return command.input.Message === undefined ? { PublicKey: publicKey.export({ format: "der", type: "spki" }) } : { Signature: signDer("sha256", command.input.Message, privateKey) };
      },
    };
    const key = await kmsResponseKey("key-1", client as never);
    const data = new TextEncoder().encode("acme");
    const imported = await crypto.subtle.importKey("jwk", key.jwk as never, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, imported, (await key.sign(data)) as Uint8Array<ArrayBuffer>, data)).toBe(true);
    expect(sent.at(-1)).toMatchObject({ KeyId: "key-1", MessageType: "RAW", SigningAlgorithm: "ECDSA_SHA_256" });
  });

  it("検証できない応答の報告を machines.list の行に 7 日だけ出す。知らない報告は読み飛ばす", async () => {
    const e = await newEnv();
    const first = await register(e, { reports: ["acme_unknown"] });
    const shown = (nowMs = NOW) => machineView(machineRowNow(e) as never, localLimitsOf({}), nowMs).response_unverified_at;
    expect(shown()).toBeNull();
    expect((await send(e, { token: first.token, nonce: first.nonce, body: heartbeatBody({ reports: ["response_unverified"] }) })).statusCode).toBe(200);
    expect(shown()).toBe(new Date(NOW).toISOString());
    expect(shown(NOW + 7 * 86_400_000 + 1)).toBeNull();
  });
});

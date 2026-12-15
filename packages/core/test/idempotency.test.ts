import { API_FUNCTION_TIMING } from "@nd-factory/contracts/api-timing";
import { IDEMPOTENCY_TTL_SECONDS } from "@nd-factory/contracts/operation";
import { describe, expect, it } from "vitest";
import { createClock, type Clock } from "../src/clock.ts";
import { expressionsOf, WriteUnavailableError, writeAtomically } from "../src/conditional-write.ts";
import {
  claimIdempotency,
  IDEMPOTENCY_LEASE_MS,
  idempotencyKeyOf,
  LOGIN_DELETE_LEASE_MS,
  readIdempotency,
  releaseIdempotency,
  settleIdempotency,
  type IdempotencyClaim,
  type IdempotencyClaimInput,
  IdempotencyRowError,
  type ItemResult,
} from "../src/idempotency.ts";
import type { Logger } from "../src/log.ts";
import { SECRET_SAMPLES } from "./fixtures/secrets.ts";
import { fakeTable } from "./fakes/table.ts";

// DynamoDB は呼ばない。偽の表で借りと済みの行を照らす

const T0 = Date.parse("2026-11-21T00:00:00.000Z");

function clockAt(ms: number) {
  let now = ms;
  return { clock: createClock(() => now), set: (next: number) => (now = next) };
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// fresh のときに返る借りの行
function leasedOf(claimed: IdempotencyClaim) {
  if (claimed.kind !== "fresh") throw new Error(`fresh でない: ${claimed.kind}`);
  return claimed.leased;
}

const claim = (over: Partial<IdempotencyClaimInput> = {}): IdempotencyClaimInput => ({
  principalKey: "usr_01890a5d-ac96-774b-bcce-b302099a8057",
  operation: "reports.create",
  key: "4a6f1f0e-1f8b-4c7e-9a52-6b8f0f0e1f8b",
  fingerprint: "a".repeat(64),
  requestId: "req-1",
  retakeOnChange: true,
  ...over,
});

describe("リースの長さ（#106 の受け入れ条件 5・不変条件 L4）", () => {
  it("API の関数のタイムアウトは 10 秒、署名の有効期間は 300 秒、処理の余裕と時計のずれの余裕はどちらも 60 秒", () => {
    expect(API_FUNCTION_TIMING).toEqual({ functionTimeoutSeconds: 10, signedRequestMaxAgeSeconds: 300, processingMarginSeconds: 60, clockSkewMarginSeconds: 60 });
  });

  it("実行のリースの長さは 4 つの長さの和をミリ秒にした値（430,000）", () => {
    const { functionTimeoutSeconds, signedRequestMaxAgeSeconds, processingMarginSeconds, clockSkewMarginSeconds } = API_FUNCTION_TIMING;
    expect(LOGIN_DELETE_LEASE_MS).toBe((functionTimeoutSeconds + signedRequestMaxAgeSeconds + processingMarginSeconds + clockSkewMarginSeconds) * 1000);
    expect(LOGIN_DELETE_LEASE_MS).toBe(430_000);
  });

  it("冪等キーのリースの長さは API の関数のタイムアウトの 2 倍をミリ秒にした値で、今の 20 秒から変わらない", () => {
    expect(IDEMPOTENCY_LEASE_MS).toBe(2 * API_FUNCTION_TIMING.functionTimeoutSeconds * 1000);
    expect(IDEMPOTENCY_LEASE_MS).toBe(20_000);
  });
});

describe("claimIdempotency", () => {
  it("1 回目は fresh で、借りの行がある", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    leasedOf(await claimIdempotency(table.db, claim(), clock));
    const stored = table.row("idempotency", idempotencyKeyOf(claim()));
    expect(stored).toMatchObject({
      state: "leased",
      owner_request_id: "req-1",
      fingerprint: "a".repeat(64),
      lease_until: new Date(T0 + IDEMPOTENCY_LEASE_MS).toISOString(),
      expire_at: Math.floor(T0 / 1000) + IDEMPOTENCY_TTL_SECONDS,
      schema_version: 1,
      version: 1,
    });
    expect(stored?.["incarnation"]).toMatch(UUID_V4);
  });

  it("fresh は書いた借りの行（version 1 と putIfAbsent が入れた incarnation）を返す", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    const { pk: _pk, ...stored } = table.row("idempotency", idempotencyKeyOf(claim())) ?? {};
    expect(leased).toEqual(stored);
    expect(leased).toMatchObject({ version: 1, state: "leased", principal_key: claim().principalKey, operation: "reports.create", key: claim().key });
  });

  it("処理中は in_progress、中身の違いは reused", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    expect(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock)).toEqual({ kind: "in_progress" });
    expect(await claimIdempotency(table.db, claim({ requestId: "req-2", fingerprint: "b".repeat(64) }), clock)).toEqual({ kind: "reused" });
  });

  it("借りの期限ちょうどの前は in_progress、ちょうどからは fresh で持ち主が替わる", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    set(T0 + IDEMPOTENCY_LEASE_MS - 1);
    expect(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock)).toEqual({ kind: "in_progress" });
    set(T0 + IDEMPOTENCY_LEASE_MS);
    const leased = leasedOf(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock));
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ owner_request_id: "req-2", state: "leased" });
    expect(leased).toMatchObject({ owner_request_id: "req-2", lease_until: new Date(T0 + 2 * IDEMPOTENCY_LEASE_MS).toISOString() });
  });

  it("取り直しは新しい借りの行全体を、読んだ version と incarnation を条件に置き換え、version を 1 上げて incarnation を保ち、書いた行を返す", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    const first = leasedOf(await claimIdempotency(table.db, claim(), clock));
    set(T0 + IDEMPOTENCY_LEASE_MS);
    const taken = leasedOf(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock));
    expect(taken).toMatchObject({ version: 2, incarnation: first.incarnation, owner_request_id: "req-2" });
    const retake = table.transactions.at(-1)?.[0];
    expect(retake).toMatchObject({ table: "idempotency", op: "put" });
    expect(expressionsOf(retake?.condition ?? { kind: "and", of: [] }).ExpressionAttributeValues).toEqual({ ":v0": 1, ":v1": first.incarnation });
    const { pk: _pk, ...stored } = table.row("idempotency", idempotencyKeyOf(claim())) ?? {};
    expect(taken).toEqual(stored);
  });

  it("retakeOnChange が偽なら、借りの期限の後の中身の違う送り直しは reused で、行を書き換えない（#113 の受け入れ条件 4）", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    set(T0 + IDEMPOTENCY_LEASE_MS * 10);
    const before = table.transactions.length;
    expect(await claimIdempotency(table.db, claim({ requestId: "req-2", fingerprint: "b".repeat(64), retakeOnChange: false }), clock)).toEqual({ kind: "reused" });
    // 借りの行の putIfAbsent の 1 回だけで、取り直しを書かない
    expect(table.transactions.length).toBe(before + 1);
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ owner_request_id: "req-1", fingerprint: "a".repeat(64), version: 1 });
  });

  it("retakeOnChange が真なら、借りの期限の後の中身の違う送り直しは借りを取り直し、行が送り直しの指紋の借りになる（#113 の受け入れ条件 1）", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    set(T0 + IDEMPOTENCY_LEASE_MS);
    const taken = leasedOf(await claimIdempotency(table.db, claim({ requestId: "req-2", fingerprint: "b".repeat(64) }), clock));
    expect(taken).toMatchObject({ state: "leased", owner_request_id: "req-2", fingerprint: "b".repeat(64), version: 2 });
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ owner_request_id: "req-2", fingerprint: "b".repeat(64), version: 2 });
  });

  it("中身の違う 2 つの送り直しが同じ古い借りを読んでから取り直すと、1 つが fresh、もう 1 つが in_progress（#113 の受け入れ条件 6）", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    set(T0 + IDEMPOTENCY_LEASE_MS);
    const results = await Promise.all([
      claimIdempotency(table.db, claim({ requestId: "req-2", fingerprint: "b".repeat(64) }), clock),
      claimIdempotency(table.db, claim({ requestId: "req-3", fingerprint: "c".repeat(64) }), clock),
    ]);
    expect(results.map((r) => r.kind).sort()).toEqual(["fresh", "in_progress"]);
  });

  it("取り直しの後に読んだ送り直しは、借りの期限の前の送り直しと同じ扱い（中身が違えば reused、同じなら in_progress）（#113 の受け入れ条件 6）", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    set(T0 + IDEMPOTENCY_LEASE_MS);
    leasedOf(await claimIdempotency(table.db, claim({ requestId: "req-2", fingerprint: "b".repeat(64) }), clock));
    expect(await claimIdempotency(table.db, claim({ requestId: "req-3", fingerprint: "c".repeat(64) }), clock)).toEqual({ kind: "reused" });
    expect(await claimIdempotency(table.db, claim({ requestId: "req-3", fingerprint: "b".repeat(64) }), clock)).toEqual({ kind: "in_progress" });
  });

  it("U3b より前の書き手が保存した行（version と incarnation の無い行）を読み、取り直しで incarnation を保存する", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0 + IDEMPOTENCY_LEASE_MS);
    const key = idempotencyKeyOf(claim());
    // 区切りの鍵だけの表の行は sk の列を持たない（DynamoDB が返す行と同じ形にする）
    table.seed("idempotency", {
      pk: key.pk,
      schema_version: 1,
      principal_key: claim().principalKey,
      operation: "reports.create",
      key: claim().key,
      fingerprint: "a".repeat(64),
      state: "leased",
      owner_request_id: "req-1",
      lease_until: new Date(T0).toISOString(),
      expire_at: Math.floor(T0 / 1000) + IDEMPOTENCY_TTL_SECONDS,
    });
    const taken = leasedOf(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock));
    expect(taken.version).toBe(2);
    expect(table.row("idempotency", key)).toMatchObject({ version: 2, incarnation: taken.incarnation, owner_request_id: "req-2" });
  });

  it("読めない行（形を外れた行）は投げる（呼び手が 503 にする）", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    table.seed("idempotency", { ...idempotencyKeyOf(claim()), schema_version: 1, state: "unknown" });
    await expect(claimIdempotency(table.db, claim(), clock)).rejects.toThrow();
  });

  it("期限を過ぎた借りを 2 つが同時に取り直すと、1 つだけが fresh", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    set(T0 + IDEMPOTENCY_LEASE_MS);
    const results = await Promise.all([claimIdempotency(table.db, claim({ requestId: "req-2" }), clock), claimIdempotency(table.db, claim({ requestId: "req-3" }), clock)]);
    expect(results.map((r) => r.kind).sort()).toEqual(["fresh", "in_progress"]);
  });

  it("済みの行で中身が同じなら replay で前の要素の結果を返す", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    const result = { ok: true, item: { message_id: "msg_01890a5d-ac96-774b-bcce-b302099a8057" } };
    expect(await writeAtomically(table.db, [settleIdempotency(leased, result, NO_ONCE_ONLY, clock)])).toEqual({ ok: true });
    expect(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock)).toEqual({ kind: "replay", result });
  });

  it("24 時間を過ぎた済みの行は、表の消しの前でも fresh として取り直す", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    await writeAtomically(table.db, [settleIdempotency(leased, { ok: true, item: {} }, NO_ONCE_ONLY, clock)]);
    set(T0 + IDEMPOTENCY_TTL_SECONDS * 1000);
    expect((await claimIdempotency(table.db, claim({ requestId: "req-2", fingerprint: "b".repeat(64) }), clock)).kind).toBe("fresh");
    const row = table.row("idempotency", idempotencyKeyOf(claim()));
    expect(row).toMatchObject({ state: "leased", owner_request_id: "req-2", fingerprint: "b".repeat(64) });
    expect(row).not.toHaveProperty("result");
  });

  it("表の失敗は投げる（呼び手が 503 にする）", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    table.failNext("unavailable");
    await expect(claimIdempotency(table.db, claim(), clock)).rejects.toBeInstanceOf(WriteUnavailableError);
    table.failNext();
    await claimIdempotency(table.db, claim(), clock);
    table.failReads(Object.assign(new Error("down"), { name: "InternalServerError" }));
    await expect(claimIdempotency(table.db, claim({ requestId: "req-2" }), clock)).rejects.toThrow("down");
  });

  // 照合の順を変えても変わらない振る舞いの退行テスト（#113 の受け入れ条件 2・3・5）
  it("借りの期限の 1 ミリ秒前の中身の違う送り直しは reused で、行を書き換えない（#113 の受け入れ条件 2）", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    set(T0 + IDEMPOTENCY_LEASE_MS - 1);
    const before = table.transactions.length;
    expect(await claimIdempotency(table.db, claim({ requestId: "req-2", fingerprint: "b".repeat(64) }), clock)).toEqual({ kind: "reused" });
    // 借りの行の putIfAbsent の 1 回だけで、取り直しを書かない
    expect(table.transactions.length).toBe(before + 1);
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ state: "leased", owner_request_id: "req-1", fingerprint: "a".repeat(64), version: 1 });
  });

  it("借りの期限の後の中身が同じ送り直しは、借りを取り直す（#113 の受け入れ条件 3）", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    const first = leasedOf(await claimIdempotency(table.db, claim(), clock));
    set(T0 + IDEMPOTENCY_LEASE_MS + 1);
    const taken = leasedOf(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock));
    expect(taken).toMatchObject({ version: 2, incarnation: first.incarnation, owner_request_id: "req-2", fingerprint: "a".repeat(64), state: "leased" });
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ owner_request_id: "req-2", version: 2 });
  });

  it("済みの行は、借りの期限を過ぎても行の期限の 24 時間の間は、中身の違う送り直しを reused にする（#113 の受け入れ条件 5）", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    const result = { ok: true, item: {} };
    await writeAtomically(table.db, [settleIdempotency(leased, result, NO_ONCE_ONLY, clock)]);
    const other = claim({ requestId: "req-2", fingerprint: "b".repeat(64) });
    for (const at of [T0 + IDEMPOTENCY_LEASE_MS, T0 + IDEMPOTENCY_TTL_SECONDS * 1000 - 1]) {
      set(at);
      const before = table.transactions.length;
      expect(await claimIdempotency(table.db, other, clock)).toEqual({ kind: "reused" });
      expect(table.transactions.length).toBe(before + 1);
    }
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ state: "settled", owner_request_id: "req-1", fingerprint: "a".repeat(64), result });
  });

  it("2 回目の読みは強い整合", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    await claimIdempotency(table.db, claim(), clock);
    await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock);
    expect(table.reads.every((r) => r.consistent)).toBe(true);
  });
});

// 結果の照会（#158）が使う、行を読むだけの関数。claim の fingerprint は呼び手が照会の項目を除いて作る
describe("readIdempotency", () => {
  const TTL_MS = IDEMPOTENCY_TTL_SECONDS * 1000;
  const SUCCESS = { ok: true, item: { idp: "github", subject: "acme-github" } };
  const FAILURE = { ok: false, status: 409, reason: "login_delete_in_progress" };

  // 1 回目の要求が書いた行（リースか済み）を持つ表を作る
  async function tableWith(result?: ItemResult) {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    if (result !== undefined) await writeAtomically(table.db, [settleIdempotency(leased, result, NO_ONCE_ONLY, clock)]);
    return { table, clock, set };
  }

  // 読むだけの関数を呼び、戻り値を返す。どの戻り値でも書き込みは 0 件で、行は変わらない
  async function lookUp(table: ReturnType<typeof fakeTable>, clock: Clock, over: Partial<IdempotencyClaimInput> = {}) {
    const input = claim({ requestId: "req-2", ...over });
    const writes = table.transactions.length;
    const before = structuredClone(table.row("idempotency", idempotencyKeyOf(input)));
    const reads = table.reads.length;
    const found = await readIdempotency(table.db, input, clock);
    expect(table.transactions.length).toBe(writes);
    expect(table.row("idempotency", idempotencyKeyOf(input))).toEqual(before);
    expect(table.reads.slice(reads)).toEqual([expect.objectContaining({ table: "idempotency", consistent: true })]);
    return found;
  }

  it("行が無ければ unknown で、行を作らない", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    expect(await lookUp(table, clock)).toEqual({ kind: "unknown" });
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toBeUndefined();
  });

  it("リースの行は、期限ちょうどの前は in_progress、ちょうどからは unknown", async () => {
    const { table, clock, set } = await tableWith();
    set(T0 + IDEMPOTENCY_LEASE_MS - 1);
    expect(await lookUp(table, clock)).toEqual({ kind: "in_progress" });
    set(T0 + IDEMPOTENCY_LEASE_MS);
    expect(await lookUp(table, clock)).toEqual({ kind: "unknown" });
  });

  it.each([
    ["成功", SUCCESS],
    ["アイテムの失敗", FAILURE],
  ])("済みの行の%sはそのまま replay になり、保持期限ちょうどからは unknown", async (_name, result) => {
    const { table, clock, set } = await tableWith(result);
    expect(await lookUp(table, clock)).toEqual({ kind: "replay", result });
    set(T0 + TTL_MS - 1);
    expect(await lookUp(table, clock)).toEqual({ kind: "replay", result });
    set(T0 + TTL_MS);
    expect(await lookUp(table, clock)).toEqual({ kind: "unknown" });
  });

  it("保持期限を過ぎた行は、中身が違っても unknown", async () => {
    const { table, clock, set } = await tableWith(SUCCESS);
    set(T0 + TTL_MS);
    expect(await lookUp(table, clock, { fingerprint: "b".repeat(64) })).toEqual({ kind: "unknown" });
  });

  it("中身の違う読みは、済みの行でもリースの行（期限の前と後）でも reused", async () => {
    const other = { fingerprint: "b".repeat(64) };
    const settled = await tableWith(SUCCESS);
    expect(await lookUp(settled.table, settled.clock, other)).toEqual({ kind: "reused" });
    const leased = await tableWith();
    expect(await lookUp(leased.table, leased.clock, other)).toEqual({ kind: "reused" });
    leased.set(T0 + IDEMPOTENCY_LEASE_MS);
    expect(await lookUp(leased.table, leased.clock, other)).toEqual({ kind: "reused" });
  });

  it("読めない行は投げる（結果が残っていないとは答えない）", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    table.seed("idempotency", { pk: idempotencyKeyOf(claim()).pk, schema_version: 1, state: "unknown" });
    await expect(readIdempotency(table.db, claim(), clock)).rejects.toBeInstanceOf(IdempotencyRowError);
    expect(table.transactions).toHaveLength(0);
  });

  it("表の失敗は投げる", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    table.failReads(Object.assign(new Error("down"), { name: "InternalServerError" }));
    await expect(readIdempotency(table.db, claim(), clock)).rejects.toThrow("down");
    expect(table.transactions).toHaveLength(0);
  });

  it("ログは操作の名前と結果の種類だけを info で出し、読めない行は warn にする。鍵の値・fingerprint・保存した結果は出さない", async () => {
    const lines: { level: string; message: string; fields: unknown }[] = [];
    const record = (level: string) => (message: string, fields?: unknown) => void lines.push({ level, message, fields });
    const log: Logger = { info: record("info"), warn: record("warn"), error: record("error"), child: () => log };
    const { table, clock } = await tableWith(SUCCESS);
    await readIdempotency(table.db, claim(), clock, log);
    expect(lines).toEqual([{ level: "info", message: "冪等キーの行を読んだ", fields: { operation: "reports.create", result: "replay" } }]);

    lines.length = 0;
    const broken = fakeTable();
    broken.seed("idempotency", { pk: idempotencyKeyOf(claim()).pk, schema_version: 1, state: "unknown" });
    await expect(readIdempotency(broken.db, claim(), clock, log)).rejects.toThrow();
    expect(lines.map((l) => l.level)).toEqual(["warn"]);
    const text = JSON.stringify(lines);
    for (const secret of [claim().key, claim().fingerprint, SUCCESS.item.subject]) expect(text).not.toContain(secret);
  });
});

// 1 回だけ返す値を持たない操作と、item.token を 1 回だけ返す操作
const NO_ONCE_ONLY = { onceOnly: [] };
const ISSUES_TOKEN = { onceOnly: ["item.token"] };

describe("settleIdempotency", () => {
  it("済みにし要素の結果を足した行全体を、借りの行の version と incarnation を条件に置き換える 1 件を返す", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    const item = settleIdempotency(leased, { ok: false, status: 409, reason: "state_mismatch" }, ISSUES_TOKEN, clock);
    expect(item).toMatchObject({ table: "idempotency", op: "put", key: idempotencyKeyOf(claim()) });
    expect(expressionsOf(item.condition)).toMatchObject({
      ConditionExpression: "(attribute_exists(#n0) AND #n1 = :v0 AND #n2 = :v1)",
      ExpressionAttributeValues: { ":v0": 1, ":v1": leased.incarnation },
    });
    expect(await writeAtomically(table.db, [item])).toEqual({ ok: true });
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({
      state: "settled",
      result: { ok: false, status: 409, reason: "state_mismatch" },
      schema_version: 1,
      version: 2,
      incarnation: leased.incarnation,
      owner_request_id: "req-1",
      fingerprint: "a".repeat(64),
    });
  });

  it("操作が定めた 1 回だけ返す値の場所だけを null に替え、ほかの値は控える", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim({ operation: "delegations.create" }), clock));
    const token = SECRET_SAMPLES["delegation_token"];
    const result = { ok: true, item: { delegation_id: "dlg_01890a5d-ac96-774b-bcce-b302099a8057", token, token_expires_at: "2026-11-22T03:04:05.678Z", note: { secret: "x" } } };
    await writeAtomically(table.db, [settleIdempotency(leased, result, ISSUES_TOKEN, clock)]);
    const stored = table.row("idempotency", idempotencyKeyOf(claim({ operation: "delegations.create" })));
    // 名前に token を含む token_expires_at や、名前に secret を含む項目は 1 回だけ返す値でないため値のまま
    expect(stored?.["result"]).toEqual({ ok: true, item: { delegation_id: "dlg_01890a5d-ac96-774b-bcce-b302099a8057", token: null, token_expires_at: "2026-11-22T03:04:05.678Z", note: { secret: "x" } } });
    // 元の結果は変えない（呼び手へは 1 回目だけ値を返す）
    expect(result.item.token).toBe(token);
  });

  it("一覧の結果は要素ごとに同じ場所を替える", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    const item = settleIdempotency(leased, { ok: true, items: [{ token: "a", id: 1 }, { token: "b", id: 2 }] }, { onceOnly: ["items.token"] }, clock);
    expect(item.item?.["result"]).toEqual({ ok: true, items: [{ token: null, id: 1 }, { token: null, id: 2 }] });
  });

  it("取り直された後（version が変わった後）は条件で外れ、取り直した借りを書き換えない", async () => {
    const table = fakeTable();
    const { clock, set } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    set(T0 + IDEMPOTENCY_LEASE_MS);
    leasedOf(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock));
    const outcome = await writeAtomically(table.db, [settleIdempotency(leased, { ok: true, item: {} }, NO_ONCE_ONLY, clock)]);
    expect(outcome).toEqual({ ok: false, failed: [{ index: 0, onConflict: "fail" }] });
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ state: "leased", owner_request_id: "req-2" });
  });

  it("手放した借りを別の要求が同じ鍵で version 1 から借り直すと、前の借りの確定と手放しが incarnation の違いで外れる", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    expect(await writeAtomically(table.db, [releaseIdempotency(leased)])).toEqual({ ok: true });
    const again = leasedOf(await claimIdempotency(table.db, claim({ requestId: "req-2" }), clock));
    expect(again.version).toBe(1);
    expect(again.incarnation).not.toBe(leased.incarnation);
    expect((await writeAtomically(table.db, [settleIdempotency(leased, { ok: true, item: {} }, NO_ONCE_ONLY, clock)])).ok).toBe(false);
    expect((await writeAtomically(table.db, [releaseIdempotency(leased)])).ok).toBe(false);
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ state: "leased", owner_request_id: "req-2", incarnation: again.incarnation });
  });
});

describe("releaseIdempotency", () => {
  it("借りの行の version と incarnation を条件に消す 1 件を返す", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    const item = releaseIdempotency(leased);
    expect(item).toMatchObject({ table: "idempotency", op: "delete", key: idempotencyKeyOf(claim()), onConflict: "fail" });
    expect(expressionsOf(item.condition).ExpressionAttributeValues).toEqual({ ":v0": 1, ":v1": leased.incarnation });
    expect(await writeAtomically(table.db, [item])).toEqual({ ok: true });
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toBeUndefined();
  });

  it("済みにした後や取り直された後の行は消さない", async () => {
    const table = fakeTable();
    const { clock } = clockAt(T0);
    const leased = leasedOf(await claimIdempotency(table.db, claim(), clock));
    await writeAtomically(table.db, [settleIdempotency(leased, { ok: true, item: {} }, NO_ONCE_ONLY, clock)]);
    expect((await writeAtomically(table.db, [releaseIdempotency(leased)])).ok).toBe(false);
    expect(table.row("idempotency", idempotencyKeyOf(claim()))).toMatchObject({ state: "settled" });
  });
});

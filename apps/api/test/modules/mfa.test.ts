import { writeRow } from "@nd-factory/contracts/row-codec";
import { mfaConfirmationCodec, mfaConfirmationKey, mfaMethodCodec, mfaMethodKey, mfaRecoveryCodec, mfaRecoveryKey, mfaSummaryCodec } from "@nd-factory/contracts/rows/mfa";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { STEP_UP_LIFETIME_MS } from "@nd-factory/contracts/tokens";
import type { Principal } from "@nd-factory/core/auth";
import { dispatch, type Handler } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import { human, INC, MEMBER, OWNER, T0, uuid, world } from "./world.ts";

// 多要素認証の土台（docs/nd-factory/mfa.md）。振り分け・認可・本物の読み手を、偽の表の上で動かす

const METHOD = `mfa_${uuid(0xa1)}`;
const ME = human(OWNER) as Extract<Principal, { kind: "human" }>;
const SIGN_IN = { cognito_sub: ME.cognitoSub, session_id: ME.sessionId };
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** 手段が 1 つあり、このサインインで確かめたばかりの人。重要な操作の中身の代わりに、呼ばれたことだけを数える */
function setup({ isOn = true, isConfirmed = true } = {}) {
  const w = world();
  const base = { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER } as const;
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mfa", on: isOn, updated_at: iso(T0) }));
  w.table.seed("users", writeRow(mfaSummaryCodec, { ...base, method_count: 1, failed_codes: 0, codes_locked_until: null, recovery_code_hashes: [], last_change: null }));
  w.table.seed("users", writeRow(mfaMethodCodec, { ...base, method_id: METHOD, name: "Mac の Chrome", created_at: iso(T0), last_used_at: null, credential: { kind: "passkey", credential_id: "EXAMPLE", public_key: "EXAMPLE", sign_count: 0, host: "app.example.com" } }));
  if (isConfirmed) w.table.seed("users", writeRow(mfaConfirmationCodec, { ...base, ...SIGN_IN, method_id: METHOD, last_critical_at: iso(T0), expire_at: Math.floor((T0 + STEP_UP_LIFETIME_MS) / 1000) }));
  const done: unknown[] = [];
  const act = async (who: Principal = ME) => {
    const operate: Handler = async (item) => (done.push(item), { result: { ok: true, item: { method_id: METHOD } }, writes: [] });
    const deps = { ...w.deps, handlers: { ...w.deps.handlers, "mfa_methods.delete": operate } };
    const result = await dispatch({ endpoint: "user", channel: "screen", operation: "mfa_methods.delete", token: null, principal: who, items: [{ method_id: METHOD }], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    if (result.kind === "problem") return result.reason;
    const [item] = result.items;
    return item?.ok === true ? "done" : (item as { reason?: string } | undefined)?.reason;
  };
  const confirmation = () => w.table.row("users", mfaConfirmationKey(SIGN_IN));
  return { ...w, act, done, confirmation };
}

describe("重要な操作の前の追加認証", () => {
  it("最後の重要な操作から 2 時間を数え直し、過ぎるとまた断る", async () => {
    const w = setup();
    w.now.ms = T0 + 119 * MINUTE;
    expect(await w.act()).toBe("done");
    expect(w.confirmation()).toMatchObject({ last_critical_at: iso(w.now.ms), expire_at: Math.floor((w.now.ms + STEP_UP_LIFETIME_MS) / 1000), version: 2 });
    w.now.ms += 119 * MINUTE;
    expect(await w.act()).toBe("done");
    w.now.ms += 120 * MINUTE;
    // 行は DynamoDB の期限の削除まで残るが、通さない
    expect(w.confirmation()).toBeDefined();
    expect(await w.act()).toBe("step_up_required");
    expect(w.done).toHaveLength(2);
  });

  it("別のサインインと、別の利用者では効かない", async () => {
    const w = setup();
    expect(await w.act({ ...ME, sessionId: "session-2" })).toBe("step_up_required");
    expect(await w.act(human(MEMBER))).toBe("mfa_not_registered");
    expect(await w.act({ ...(human(MEMBER) as typeof ME), cognitoSub: ME.cognitoSub })).toBe("mfa_not_registered");
    expect(w.done).toEqual([]);
  });

  it("確かめに使った手段を消すと、効かなくなる", async () => {
    const w = setup();
    await w.db.transactWrite([{ table: "users", op: "delete", key: mfaMethodKey({ user_id: OWNER, method_id: METHOD }), condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
    expect(await w.act()).toBe("step_up_required");
  });

  it("控えのコードを使っただけ（登録し直しの途中）では通さない", async () => {
    const w = setup({ isConfirmed: false });
    w.table.seed("users", writeRow(mfaRecoveryCodec, { schema_version: 1, incarnation: INC, user_id: OWNER, ...SIGN_IN, started_at: iso(T0), expire_at: Math.floor(T0 / 1000) + 900 }));
    expect(await w.act()).toBe("step_up_required");
  });

  it("行を読めなければ 503 で断る", async () => {
    const w = setup();
    const { get } = w.db;
    Object.assign(w.db, {
      get: (async (table, key, consistent) => {
        if (key.sk?.startsWith("CONFIRMED#") === true) throw new Error("表に届かない");
        return get(table, key, consistent);
      }) as typeof get,
    });
    expect(await w.act()).toBe("unavailable");
    expect(w.done).toEqual([]);
  });

  it("トグルが Off の間は、確認済みでも断る", async () => {
    expect(await setup({ isOn: false }).act()).toBe("feature_disabled");
  });
});

describe("サインアウト", () => {
  it("取り消しと同じトランザクションで、そのサインインの確認済みと登録し直しの行だけを消す", async () => {
    const w = setup();
    const other = { ...SIGN_IN, session_id: "session-2" };
    const recovery = { schema_version: 1, incarnation: INC, user_id: OWNER, started_at: iso(T0), expire_at: Math.floor(T0 / 1000) + 900 } as const;
    for (const signIn of [SIGN_IN, other]) w.table.seed("users", writeRow(mfaRecoveryCodec, { ...recovery, ...signIn }));
    const written: string[][] = [];
    const { transactWrite } = w.db;
    Object.assign(w.db, { transactWrite: (async (items) => (written.push(items.map(({ op, key }) => `${op} ${key.sk}`)), transactWrite(items))) as typeof transactWrite });
    expect(await w.read(ME, "sessions.delete", {})).toMatchObject({ ok: true });
    expect(written.find((items) => items.includes("put REVOKED#session-1"))).toEqual(expect.arrayContaining(["delete CONFIRMED#session-1", "delete MFA_RECOVERY#session-1"]));
    expect(w.confirmation()).toBeUndefined();
    expect(w.table.row("users", mfaRecoveryKey(SIGN_IN))).toBeUndefined();
    expect(w.table.row("users", mfaRecoveryKey(other))).toBeDefined();
  });

  it("重要な操作の判定と重なっても、消した行を作り直さず、操作も通さない", async () => {
    const w = setup();
    const { get } = w.db;
    // 確認済みを読んだ直後に、サインアウトが確定する
    Object.assign(w.db, {
      get: (async (table, key, consistent) => {
        const row = await get(table, key, consistent);
        if (key.sk === "CONFIRMED#session-1") await w.read(ME, "sessions.delete", {});
        return row;
      }) as typeof get,
    });
    expect(await w.act()).toBe("step_up_required");
    expect(w.confirmation()).toBeUndefined();
    expect(w.done).toEqual([]);
  });
});

describe("処理をまだ作っていない操作", () => {
  const challenge_id = `mfc_${uuid(0xa2)}`;
  const idempotency_key = uuid(0xa3);
  it.each([
    ["mfa_methods.list", {}],
    ["mfa_challenges.create", { purpose: "register_totp", idempotency_key }],
    ["mfa_methods.create", { kind: "totp", challenge_id, name: "認証アプリ", code: "123456", idempotency_key }],
    ["mfa_methods.create", { kind: "passkey", challenge_id, name: "Mac の Chrome", response_json: "{}", idempotency_key }],
    ["mfa_methods.update", { method_id: METHOD, name: "仕事用の Mac" }],
    ["mfa_methods.delete", { method_id: METHOD }],
    ["mfa_recovery_codes.create", { idempotency_key }],
    ["mfa_confirmations.create", { kind: "totp", code: "123456", idempotency_key }],
    ["mfa_confirmations.create", { kind: "passkey", challenge_id, response_json: "{}", idempotency_key }],
    ["mfa_recoveries.create", { code: "EXAMPLECODE00000", idempotency_key }],
  ])("%s %o は、トグルが On でも Off でも断り、手段も確認済みも作らない", async (operation, item) => {
    for (const isOn of [true, false]) {
      const w = setup({ isOn, isConfirmed: operation === "mfa_methods.delete" || operation === "mfa_recovery_codes.create" });
      const rows = () => w.table.rows("users").map((row) => row["sk"]).toSorted();
      const before = rows();
      expect(await w.read(ME, operation, item)).toMatchObject({ ok: false, status: 404, reason: "feature_disabled" });
      expect(rows()).toEqual(before);
    }
  });
});

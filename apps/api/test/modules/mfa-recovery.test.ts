import { writeRow } from "@nd-factory/contracts/row-codec";
import { mfaRecoveryKey, mfaSummaryKey } from "@nd-factory/contracts/rows/mfa";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { URI } from "otpauth";
import { describe, expect, it } from "vitest";
import { createDirectCipher } from "../../src/modules/secrets/encrypt.ts";
import { fakeKms } from "./fake-kms.ts";
import { fakePasskey } from "./fake-passkey.ts";
import { delegation, human, INC, MEMBER, mission, OWNER, refusal, type Result, T0, uuid, world } from "./world.ts";

// 控えのコードと登録し直し（docs/nd-factory/mfa.md の「手段をすべて失ったとき」）。振り分け・認可・部品の検証を、偽の表と偽の端末の上で動かす

type Human = Extract<Principal, { kind: "human" }>;
type Passkey = ReturnType<typeof fakePasskey>;

const ME = human(OWNER) as Human;
/** 手段をすべて失った後に、サインインし直したブラウザー */
const AGAIN: Human = { ...ME, sessionId: "session-2" };
const OTHER: Human = { ...ME, sessionId: "session-3" };
const STEP = 30_000;
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CODE_INVALID = refusal(403, "code_invalid");
const STEP_UP_REQUIRED = refusal(403, "step_up_required");

function setup({ isOn = true, webOrigin = "https://app.example.com" } = {}) {
  const lines: string[] = [];
  const w = world({ logSink: (line) => lines.push(line), cipher: createDirectCipher("acme-key", fakeKms().client), webOrigin });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mfa", on: isOn, updated_at: iso(T0) }));

  const ask = (who: Principal, purpose: string) => w.call(who, "mfa_challenges.create", { purpose });
  const answer = (who: Principal, key: Passkey, { item }: Result) => w.call(who, "mfa_methods.create", { kind: "passkey", challenge_id: item["challenge_id"], name: "Mac の Chrome", response_json: key.register(String(item["options_json"])) });
  /** パスキーの問いを受けて登録する。問いを断られたら、その答え */
  const register = async (who: Principal, key: Passkey = fakePasskey()): Promise<Result> => {
    const asked = await ask(who, "register_passkey");
    return asked.ok ? answer(who, key, asked) : asked;
  };
  /** 認証アプリを登録する */
  const registerTotp = async (who: Principal) => {
    const { item } = await ask(who, "register_totp");
    const app = URI.parse(String(item["otpauth_uri"]));
    return { app, result: await w.call(who, "mfa_methods.create", { kind: "totp", challenge_id: item["challenge_id"], name: "認証アプリ", code: app.generate({ timestamp: w.now.ms }) }) };
  };
  const confirm = async (who: Principal, key: Passkey): Promise<Result> => {
    const asked = await ask(who, "confirm_passkey");
    return asked.ok ? w.call(who, "mfa_confirmations.create", { kind: "passkey", challenge_id: asked.item["challenge_id"], response_json: key.confirm(String(asked.item["options_json"])) }) : asked;
  };
  const recover = (who: Principal, code: string) => w.call(who, "mfa_recoveries.create", { code });
  const recreate = (who: Principal) => w.call(who, "mfa_recovery_codes.create", {});
  const list = async (who: Principal = ME) => (await w.read(who, "mfa_methods.list", {})).items[0] as { methods: { method_id: string; usable: boolean }[]; recovery_codes_left: number; confirmed_until: string | null };
  const remove = (who: Principal, method_id: string) => w.read(who, "mfa_methods.delete", { method_id });
  /** パスキーを 1 つ登録し、控えのコードを受け取った人 */
  const registered = async () => {
    const key = fakePasskey();
    const { item } = await register(ME, key);
    return { key, method_id: String(item["method_id"]), codes: codesOf(item) };
  };
  const summary = () => w.table.row("users", mfaSummaryKey({ user_id: OWNER }))!;
  const audits = (operation: string) => w.table.rows("audit").filter((row) => row["operation"] === operation);
  return { ...w, lines, ask, answer, register, registerTotp, confirm, recover, recreate, list, remove, registered, summary, audits };
}

const codesOf = (item: Record<string, unknown>) => item["recovery_codes"] as string[];

describe("控えのコードを渡す", () => {
  it("最初の登録で 10 個を返し、行には要約値だけを置き、2 つ目の登録では返さない", async () => {
    const w = setup();
    const { codes } = await w.registered();
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(/^[A-Z0-9]{16}$/);
    expect((await w.list()).recovery_codes_left).toBe(10);
    for (const code of codes) expect(JSON.stringify(w.table.rows("users"))).not.toContain(code);
    expect((await w.register(ME)).item["recovery_codes"]).toBeNull();
    expect((await w.list()).recovery_codes_left).toBe(10);
  });

  it("同じ冪等キーで登録をやり直しても、2 回目には返さない", async () => {
    const w = setup();
    const { item } = await w.ask(ME, "register_passkey");
    const request = { kind: "passkey", challenge_id: item["challenge_id"], name: "Mac の Chrome", response_json: fakePasskey().register(String(item["options_json"])), idempotency_key: uuid(0xf1) };
    expect(codesOf((await w.read(ME, "mfa_methods.create", request)).item)).toHaveLength(10);
    expect(await w.read(ME, "mfa_methods.create", request)).toMatchObject({ ok: true, item: { recovery_codes: null } });
  });

  it("最後の手段を消すと、残りのコードも使えなくなる", async () => {
    const w = setup();
    const { codes, method_id } = await w.registered();
    await w.remove(ME, method_id);
    expect((await w.list()).recovery_codes_left).toBe(0);
    expect(await w.recover(ME, codes[0]!)).toMatchObject(CODE_INVALID);
  });
});

describe("登録し直し", () => {
  it("控えのコードを使うと、15 分のうちに、同じサインインから新しい手段を登録し、新しい控えのコードを受け取れる", async () => {
    const w = setup();
    const { codes } = await w.registered();
    w.now.ms += MINUTE;
    expect(await w.recover(AGAIN, codes[0]!)).toMatchObject({ ok: true, item: { expires_at: iso(w.now.ms + 15 * MINUTE) } });
    expect((await w.list()).recovery_codes_left).toBe(9);
    w.now.ms += 15 * MINUTE - 1;
    const { ok, item } = await w.register(AGAIN);
    expect(ok).toBe(true);
    expect(codesOf(item)).toHaveLength(10);
    expect(await w.list(AGAIN)).toMatchObject({ methods: [{ method_id: item["method_id"] }], recovery_codes_left: 10, confirmed_until: iso(w.now.ms + 120 * MINUTE) });
    expect(w.summary()).toMatchObject({ method_count: 1, recent_changes: expect.arrayContaining([expect.objectContaining({ change: { kind: "method_added", method: { kind: "passkey", name: "Mac の Chrome" } } })]) });
  });

  it("15 分を過ぎると登録できず、前の手段が残る。次のコードでやり直せる", async () => {
    const w = setup();
    const { codes, method_id } = await w.registered();
    await w.recover(AGAIN, codes[0]!);
    const asked = await w.ask(AGAIN, "register_passkey");
    w.now.ms += 15 * MINUTE;
    expect(await w.answer(AGAIN, fakePasskey(), asked)).toMatchObject(STEP_UP_REQUIRED);
    expect(await w.register(AGAIN)).toMatchObject(STEP_UP_REQUIRED);
    expect((await w.list()).methods).toMatchObject([{ method_id }]);
    expect(await w.recover(AGAIN, codes[1]!)).toMatchObject({ ok: true });
    expect(await w.register(AGAIN)).toMatchObject({ ok: true });
  });

  it("コードを通さなければ登録し直せず、使ったのと別のサインインからも登録し直せない", async () => {
    const w = setup();
    const { codes } = await w.registered();
    expect(await w.register(AGAIN)).toMatchObject(STEP_UP_REQUIRED);
    expect(await w.recover(AGAIN, "EXAMPLECODE00000")).toMatchObject(CODE_INVALID);
    expect(await w.register(AGAIN)).toMatchObject(STEP_UP_REQUIRED);
    expect(await w.recover(human(MEMBER), codes[0]!)).toMatchObject(CODE_INVALID);
    await w.recover(AGAIN, codes[0]!);
    expect(await w.register(OTHER)).toMatchObject(STEP_UP_REQUIRED);
  });

  it("同じコードは 2 回使えず、同時に届いても 1 つだけ通る", async () => {
    const w = setup();
    const { codes } = await w.registered();
    const results = await Promise.all([w.recover(AGAIN, codes[0]!), w.recover(OTHER, codes[0]!)]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.find(({ ok }) => !ok)).toMatchObject(CODE_INVALID);
    expect(await w.recover(AGAIN, codes[0]!)).toMatchObject(CODE_INVALID);
  });

  it("コードを使っただけでは、手段の削除も控えのコードの作り直しもできず、確認済みにもならない", async () => {
    const w = setup();
    const { codes, method_id } = await w.registered();
    await w.recover(AGAIN, codes[0]!);
    expect(await w.remove(AGAIN, method_id)).toMatchObject({ reason: "step_up_required" });
    expect(await w.recreate(AGAIN)).toMatchObject({ reason: "step_up_required" });
    expect((await w.list(AGAIN)).confirmed_until).toBeNull();
  });

  it("登録し直すと、前の手段・前の控えのコード・ほかのブラウザーの確認済みが、どれも効かなくなる", async () => {
    const w = setup();
    const { key, codes } = await w.registered();
    const second = fakePasskey();
    await w.register(ME, second);
    await w.confirm(OTHER, second);
    await w.recover(AGAIN, codes[0]!);
    const { item } = await w.register(AGAIN);
    for (const lost of [key, second]) expect(await w.confirm(AGAIN, lost)).toMatchObject(CODE_INVALID);
    expect(await w.recover(AGAIN, codes[1]!)).toMatchObject(CODE_INVALID);
    for (const who of [ME, OTHER]) {
      expect((await w.list(who)).confirmed_until).toBeNull();
      expect(await w.remove(who, String(item["method_id"]))).toMatchObject({ reason: "step_up_required" });
      expect(await w.register(who)).toMatchObject(STEP_UP_REQUIRED);
    }
  });

  it("登録し直しは 1 回だけで、次の登録は前の手段を消さない", async () => {
    const w = setup();
    const { codes } = await w.registered();
    await w.recover(AGAIN, codes[0]!);
    await w.register(AGAIN);
    expect(w.table.row("users", mfaRecoveryKey({ cognito_sub: AGAIN.cognitoSub, session_id: AGAIN.sessionId }))).toBeUndefined();
    expect((await w.register(AGAIN)).item["recovery_codes"]).toBeNull();
    expect((await w.list()).methods).toHaveLength(2);
  });

  it.each([
    ["登録し直した", async (w: ReturnType<typeof setup>, codes: string[]) => (await w.recover(AGAIN, codes[1]!), w.register(AGAIN))],
    ["控えのコードを作り直した", (w: ReturnType<typeof setup>) => w.recreate(ME)],
  ])("ほかのブラウザーが%s後は、前のコードで始めた登録し直しを続けられない", async (_name, act) => {
    const w = setup();
    const { codes } = await w.registered();
    await w.recover(OTHER, codes[0]!);
    const asked = await w.ask(OTHER, "register_passkey");
    expect(await act(w, codes)).toMatchObject({ ok: true });
    const before = (await w.list()).methods;
    expect(await w.answer(OTHER, fakePasskey(), asked)).toMatchObject(STEP_UP_REQUIRED);
    expect((await w.list()).methods).toEqual(before);
  });

  it("確認済みのまま控えのコードを使っても、前の手段をすべて消して登録し直す", async () => {
    const w = setup();
    const { codes } = await w.registered();
    await w.recover(ME, codes[0]!);
    const { item } = await w.register(ME);
    expect((await w.list()).methods).toMatchObject([{ method_id: item["method_id"] }]);
  });

  it("持てる数まで登録していた人も、登録し直せる", async () => {
    const w = setup();
    const { codes } = await w.registered();
    for (let n = 0; n < 9; n += 1) await w.register(ME);
    await w.recover(AGAIN, codes[0]!);
    expect(await w.register(AGAIN)).toMatchObject({ ok: true });
    expect((await w.list()).methods).toHaveLength(1);
  });

  it("前の URL のパスキーしか無い人も、控えのコードで新しい手段を登録できる", async () => {
    const before = setup({ webOrigin: "https://old.example.com" });
    const { item } = await before.register(ME, fakePasskey("old.example.com"));
    const w = setup();
    for (const row of before.table.rows("users").filter(({ sk }) => /^MFA(#|$)/.test(String(sk)))) w.table.seed("users", row);
    expect((await w.list()).methods).toMatchObject([{ usable: false }]);
    expect(await w.register(AGAIN)).toMatchObject(STEP_UP_REQUIRED);
    expect(await w.recover(AGAIN, codesOf(item)[0]!)).toMatchObject({ ok: true });
    expect(await w.register(AGAIN)).toMatchObject({ ok: true });
    expect((await w.list()).methods).toMatchObject([{ usable: true }]);
  });
});

describe("認証アプリのコードを止めている間", () => {
  it.each([
    ["24 時間", 9],
    ["期限なし", 99],
  ])("%s止まっていても控えのコードは使え、使った後は認証アプリで登録し直せる", async (_name, failures) => {
    const w = setup();
    const { app, result } = await w.registerTotp(ME);
    w.now.ms += STEP;
    w.table.seed("users", { ...w.summary(), failed_codes: failures, codes_locked_until: null } as never);
    const near = [-1, 0, 1].map((n) => app.generate({ timestamp: w.now.ms + n * STEP }));
    const wrong = ["000000", "111111", "222222", "333333"].find((code) => !near.includes(code));
    expect(await w.call(AGAIN, "mfa_confirmations.create", { kind: "totp", code: wrong })).toMatchObject({ reason: "code_locked" });
    expect(await w.call(AGAIN, "mfa_confirmations.create", { kind: "totp", code: near[1] })).toMatchObject({ reason: "code_locked" });

    expect(await w.recover(AGAIN, codesOf(result.item)[0]!)).toMatchObject({ ok: true });
    expect((await w.registerTotp(AGAIN)).result).toMatchObject({ ok: true, item: { kind: "totp" } });
    expect((await w.list()).methods).toHaveLength(1);
  });
});

describe("控えのコードの作り直し", () => {
  it("追加認証を通すまで断り、作り直すと前のコードは使えず、新しいコードは使える", async () => {
    const w = setup();
    const { key, codes } = await w.registered();
    expect(await w.recreate(AGAIN)).toMatchObject({ reason: "step_up_required" });
    await w.confirm(AGAIN, key);
    const { item } = await w.recreate(AGAIN);
    expect(codesOf(item)).toHaveLength(10);
    expect(await w.recover(OTHER, codes[0]!)).toMatchObject(CODE_INVALID);
    expect(await w.recover(OTHER, codesOf(item)[0]!)).toMatchObject({ ok: true });
  });

  it("判定の後にほかのブラウザーが登録し直したら断り、登録し直しで渡したコードを替えない", async () => {
    const w = setup();
    const { codes } = await w.registered();
    await w.recover(AGAIN, codes[0]!);
    const { transactWrite } = w.db;
    let isDone = false;
    // 作り直しを書き込む直前に、登録し直しが確定する
    Object.assign(w.db, {
      transactWrite: (async (items) => {
        if (!isDone && items.some(({ key, op }) => key.sk === "MFA" && op === "put")) {
          isDone = true;
          expect(await w.register(AGAIN)).toMatchObject({ ok: true });
        }
        return transactWrite(items);
      }) as typeof transactWrite,
    });
    expect(await w.recreate(ME)).toMatchObject({ reason: "step_up_required" });
    expect(isDone).toBe(true);
    expect(w.summary()).toMatchObject({ recent_changes: expect.arrayContaining([expect.objectContaining({ change: { kind: "method_added", method: { kind: "passkey", name: "Mac の Chrome" } } })]) });
  });
});

describe("記録", () => {
  it("使用と作り直しが残り、控えのコードは、記録・ログ・冪等の結果・DB の行に残らない", async () => {
    const w = setup();
    const { codes } = await w.registered();
    const made = codesOf((await w.recreate(ME)).item);
    await w.recover(AGAIN, codes[0]!);
    await w.recover(AGAIN, made[0]!);
    const renewed = codesOf((await w.register(AGAIN)).item);

    expect(w.audits("mfa_recovery_codes.create")).toContainEqual(expect.objectContaining({ mfa: { event: "recovery_codes_created" } }));
    expect(w.audits("mfa_recoveries.create")).toContainEqual(expect.objectContaining({ mfa: { event: "recovery_code_used" } }));
    expect(w.audits("mfa_recoveries.create")).toContainEqual(expect.objectContaining({ result: { outcome: "rejected", status: 403, reasons: ["code_invalid"] } }));
    expect(w.table.rows("idempotency").length).toBeGreaterThan(0);
    const kept = JSON.stringify([w.table.rows("audit"), w.table.rows("idempotency"), w.table.rows("users")]) + w.lines.join("\n");
    for (const code of [...codes, ...made, ...renewed]) expect(kept).not.toContain(code);
  });
});

describe("通さない相手", () => {
  it.each([["委任", delegation(OWNER)], ["ミッションの証明", mission(OWNER)]])("%sからは、使用も作り直しも断り、コードを減らさない", async (_name, who) => {
    const w = setup();
    const { codes } = await w.registered();
    const before = w.summary();
    for (const { ok, reason } of [await w.recover(who, codes[0]!), await w.recreate(who)]) {
      expect(ok).not.toBe(true);
      expect(["human_only", "scope_insufficient"]).toContain(reason);
    }
    expect(w.summary()).toEqual(before);
  });

  it("トグル mfa が Off の間は、使用も作り直しも 404 で断る", async () => {
    const w = setup({ isOn: false });
    for (const result of [await w.recover(ME, "EXAMPLECODE00000"), await w.recreate(ME)]) expect(result).toMatchObject({ status: 404, reason: "feature_disabled" });
  });
});

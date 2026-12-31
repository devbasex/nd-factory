import { writeRow } from "@nd-factory/contracts/row-codec";
import { mfaConfirmationKey, mfaMethodKey, mfaSummaryKey } from "@nd-factory/contracts/rows/mfa";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import type { Id } from "@nd-factory/core/ids";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recorded } from "../../src/modules/mfa/events.ts";
import { totpVerifier } from "../../src/modules/mfa/totp.ts";
import { remainingOf } from "../../src/modules/users/move.ts";
import { fakePasskey } from "./fake-passkey.ts";
import { delegation, human, INC, mission, OWNER, refusal, type Result, SES, T0, uuid, world } from "./world.ts";

// パスキーの登録・確かめと、手段の種類によらない処理（docs/nd-factory/mfa.md）。振り分け・認可・部品の検証を、偽の表と偽の端末の上で動かす

type Human = Extract<Principal, { kind: "human" }>;
type Passkey = ReturnType<typeof fakePasskey>;

const ME = human(OWNER) as Human;
const OTHER_SIGN_IN: Human = { ...ME, sessionId: "session-2" };
const MINUTE = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const CODE_INVALID = refusal(403, "code_invalid");
const STEP_UP_REQUIRED = refusal(403, "step_up_required");

afterEach(() => vi.restoreAllMocks());

function setup({ isOn = true, ...options }: { isOn?: boolean } & Parameters<typeof world>[0] = {}) {
  const lines: string[] = [];
  const w = world({ logSink: (line) => lines.push(line), ...options });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mfa", on: isOn, updated_at: iso(T0) }));

  const ask = async (purpose: string, who: Principal = ME) => {
    const { item, ...rest } = await w.call(who, "mfa_challenges.create", { purpose });
    return { ...rest, challenge_id: String(item?.["challenge_id"]), options: String(item?.["options_json"]) };
  };
  const create = (challenge_id: string, response_json: string, who: Principal = ME) => w.call(who, "mfa_methods.create", { kind: "passkey", challenge_id, name: "Mac の Chrome", response_json });
  const confirmWith = (challenge_id: string, response_json: string, who: Principal = ME) => w.call(who, "mfa_confirmations.create", { kind: "passkey", challenge_id, response_json });

  /** 問いを受けて登録する。断られたら、その答え */
  const register = async (key: Passkey, who: Principal = ME): Promise<Result> => {
    const asked = await ask("register_passkey", who);
    return asked.ok ? create(asked.challenge_id, key.register(asked.options), who) : { ...asked, item: {} };
  };
  const confirm = async (key: Passkey, who: Principal = ME) => {
    const { challenge_id, options } = await ask("confirm_passkey", who);
    return confirmWith(challenge_id, key.confirm(options), who);
  };
  const list = async (who: Principal = ME) => (await w.read(who, "mfa_methods.list", {})).items[0] as { methods: Record<string, unknown>[]; confirmed_until: string | null; recovery_codes_left: number };
  const remove = (method_id: unknown, who: Principal = ME) => w.read(who, "mfa_methods.delete", { method_id: String(method_id) });
  /** 1 つ登録した人。登録したサインインは、確かめも済んでいる */
  const registered = async () => {
    const key = fakePasskey();
    const { item } = await register(key);
    return { key, method_id: String(item["method_id"]) };
  };
  const mfaRows = () => w.table.rows("users").filter(({ sk }) => /^(MFA|CONFIRMED)/.test(String(sk)));
  const audits = (operation: string) => w.table.rows("audit").filter((row) => row["operation"] === operation);
  return { ...w, lines, ask, create, confirmWith, register, confirm, list, remove, registered, mfaRows, audits };
}

describe("手段の登録・一覧・名前の変更・削除", () => {
  it("登録した手段が一覧に出て、名前を変え、消せる", async () => {
    const w = setup();
    const { method_id } = await w.registered();
    const shown = { method_id, kind: "passkey", name: "Mac の Chrome", created_at: iso(T0), last_used_at: null, usable: true };
    expect(await w.list()).toEqual({ methods: [shown], recovery_codes_left: 0, confirmed_until: iso(T0 + 120 * MINUTE) });
    expect(await w.read(ME, "mfa_methods.update", { method_id, name: "仕事用の Mac" })).toMatchObject({ ok: true, item: { ...shown, name: "仕事用の Mac" } });
    expect((await w.list()).methods).toMatchObject([{ name: "仕事用の Mac" }]);
    expect(await w.remove(method_id)).toMatchObject({ ok: true });
    expect(await w.list()).toEqual({ methods: [], recovery_codes_left: 0, confirmed_until: null });
  });

  it("確かめに使うと、最後に使った日時が変わる", async () => {
    const w = setup();
    const { key } = await w.registered();
    w.now.ms += 5 * MINUTE;
    expect(await w.confirm(key)).toMatchObject({ ok: true, item: { confirmed_until: iso(w.now.ms + 120 * MINUTE) } });
    expect((await w.list()).methods).toMatchObject([{ last_used_at: iso(w.now.ms) }]);
  });

  it("無い手段の名前の変更と削除は 404 で断る", async () => {
    const w = setup();
    await w.registered();
    const method_id = `mfa_${uuid(0xff)}`;
    expect(await w.read(ME, "mfa_methods.update", { method_id, name: "仕事用の Mac" })).toMatchObject(refusal(404, "not_found"));
    expect(await w.remove(method_id)).toMatchObject(refusal(404, "not_found"));
  });

  it("パスキーは 10 個まで登録でき、11 個目は断る", async () => {
    const w = setup();
    for (let n = 0; n < 9; n += 1) expect(await w.register(fakePasskey())).toMatchObject({ ok: true });
    // 10 個目の問いを 2 つ受けておき、答えの側の上限も見る
    const [tenth, eleventh] = [await w.ask("register_passkey"), await w.ask("register_passkey")];
    expect(await w.create(tenth.challenge_id, fakePasskey().register(tenth.options))).toMatchObject({ ok: true });
    expect(await w.create(eleventh.challenge_id, fakePasskey().register(eleventh.options))).toMatchObject(refusal(409, "mfa_method_limit"));
    expect(await w.ask("register_passkey")).toMatchObject(refusal(409, "mfa_method_limit"));
    expect((await w.list()).methods).toHaveLength(10);
  });

  it("登録済みの鍵を、もう 1 つの手段にしない", async () => {
    const w = setup();
    const { key } = await w.registered();
    expect(await w.register(key)).toMatchObject(CODE_INVALID);
  });
});

describe("手段の追加と削除に求める追加認証", () => {
  it("最初の 1 つはサインインだけで通し、次からは、通すまで断り、最後の重要な操作から 2 時間は通す", async () => {
    const w = setup();
    const { key, method_id } = await w.registered();
    // 別のサインインは、まだ確かめていない
    expect(await w.register(fakePasskey(), OTHER_SIGN_IN)).toMatchObject(STEP_UP_REQUIRED);
    expect(await w.remove(method_id, OTHER_SIGN_IN)).toMatchObject({ reason: "step_up_required" });
    expect(await w.confirm(key, OTHER_SIGN_IN)).toMatchObject({ ok: true });

    w.now.ms += 119 * MINUTE;
    const second = await w.register(fakePasskey(), OTHER_SIGN_IN);
    expect(second).toMatchObject({ ok: true });
    // 追加で数え直したので、確かめてから 2 時間を過ぎても通る
    w.now.ms += 119 * MINUTE;
    expect(await w.remove(second.item["method_id"], OTHER_SIGN_IN)).toMatchObject({ ok: true });

    w.now.ms += 120 * MINUTE;
    expect(await w.register(fakePasskey(), OTHER_SIGN_IN)).toMatchObject(STEP_UP_REQUIRED);
    expect(await w.remove(method_id, OTHER_SIGN_IN)).toMatchObject({ reason: "step_up_required" });
    expect((await w.list()).methods).toHaveLength(1);
  });

  it("問いを受けた後に確認済みでなくなれば、答えが正しくても足さない", async () => {
    const w = setup();
    await w.registered();
    w.now.ms += 118 * MINUTE;
    const { challenge_id, options } = await w.ask("register_passkey");
    w.now.ms += 3 * MINUTE;
    expect(await w.create(challenge_id, fakePasskey().register(options))).toMatchObject(STEP_UP_REQUIRED);
    expect((await w.list()).methods).toHaveLength(1);
  });

  it.each([["同じサインイン", ME], ["別のサインイン", OTHER_SIGN_IN]])("手段が 0 個の人に%sから同時に 2 つの登録が届いても、1 つだけを通す", async (_name, second) => {
    const w = setup();
    const [a, b] = [await w.ask("register_passkey"), await w.ask("register_passkey", second)];
    const { transactWrite } = w.db;
    let raced: Promise<unknown> | null = null;
    // 1 つ目が手段の数を読み終えて書き込む直前に、2 つ目が確定する
    Object.assign(w.db, {
      transactWrite: (async (items) => {
        if (raced === null && items.some(({ key }) => key.sk === "MFA")) {
          raced = w.create(b.challenge_id, fakePasskey().register(b.options), second);
          expect(await raced).toMatchObject({ ok: true });
        }
        return transactWrite(items);
      }) as typeof transactWrite,
    });
    expect(await w.create(a.challenge_id, fakePasskey().register(a.options))).toMatchObject(STEP_UP_REQUIRED);
    expect((await w.list()).methods).toHaveLength(1);
    expect(w.table.row("users", mfaSummaryKey({ user_id: OWNER }))).toMatchObject({ method_count: 1 });
  });

  it("確認済みの人の追加が重なれば、読み直してどちらも足す", async () => {
    const w = setup();
    await w.registered();
    const asked = [await w.ask("register_passkey"), await w.ask("register_passkey")];
    const results = await Promise.all(asked.map(({ challenge_id, options }) => w.create(challenge_id, fakePasskey().register(options))));
    expect(results).toMatchObject([{ ok: true }, { ok: true }]);
    expect(w.table.row("users", mfaSummaryKey({ user_id: OWNER }))).toMatchObject({ method_count: 3 });
  });

  it("確かめに使った手段を消すと、どのブラウザーでも効かなくなる", async () => {
    const w = setup();
    const { key, method_id } = await w.registered();
    const other = fakePasskey();
    await w.register(other);
    await w.confirm(key, OTHER_SIGN_IN);
    expect((await w.list(OTHER_SIGN_IN)).confirmed_until).not.toBeNull();
    expect(await w.remove(method_id)).toMatchObject({ ok: true });
    for (const who of [ME, OTHER_SIGN_IN]) {
      expect((await w.list(who)).confirmed_until).toBeNull();
      expect(await w.register(fakePasskey(), who)).toMatchObject(STEP_UP_REQUIRED);
    }
    expect(await w.confirm(key)).toMatchObject(CODE_INVALID);
    expect(await w.confirm(other)).toMatchObject({ ok: true });
  });
});

describe("パスキーの問い", () => {
  /** 登録と確かめの、問いの受け方と答え方 */
  const kinds = [
    ["登録", "register_passkey", (w: ReturnType<typeof setup>, key: Passkey) => ({ answer: key.register, send: w.create })],
    ["確かめ", "confirm_passkey", (w: ReturnType<typeof setup>, key: Passkey) => ({ answer: key.confirm, send: w.confirmWith })],
  ] as const;

  /** 2 つのサインインの両方で確かめ済みの人 */
  async function asked(purpose: string, use: (typeof kinds)[number][2]) {
    const w = setup();
    const { key } = await w.registered();
    await w.confirm(key, OTHER_SIGN_IN);
    return { ...w, ...(await w.ask(purpose)), ...use(w, purpose === "confirm_passkey" ? key : fakePasskey()) };
  }

  it.each(kinds)("%sの答えは、5 分の手前では受け、5 分を過ぎると断る", async (_name, purpose, use) => {
    for (const [waitMs, expected] of [[5 * MINUTE - 1, { ok: true }], [5 * MINUTE, CODE_INVALID]] as const) {
      const at = await asked(purpose, use);
      at.now.ms += waitMs;
      expect(await at.send(at.challenge_id, at.answer(at.options))).toMatchObject(expected);
    }
  });

  it.each(kinds)("%sの 2 回目の答えを断る", async (_name, purpose, use) => {
    const at = await asked(purpose, use);
    expect(await at.send(at.challenge_id, at.answer(at.options))).toMatchObject({ ok: true });
    expect(await at.send(at.challenge_id, at.answer(at.options))).toMatchObject(CODE_INVALID);
  });

  it.each(kinds)("%sの同じ問いへ同時に届いた 2 つの答えは、1 つだけを通す", async (_name, purpose, use) => {
    const at = await asked(purpose, use);
    const answers = [at.answer(at.options), at.answer(at.options)];
    const results = await Promise.all(answers.map((answer) => at.send(at.challenge_id, answer)));
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.filter(({ ok }) => !ok)).toMatchObject([CODE_INVALID]);
  });

  it.each(kinds)("%sの答えを、問いを出したのと別のサインインからは断り、元のサインインでは使えるままにする", async (_name, purpose, use) => {
    const at = await asked(purpose, use);
    expect(await at.send(at.challenge_id, at.answer(at.options), OTHER_SIGN_IN)).toMatchObject(CODE_INVALID);
    expect(await at.send(at.challenge_id, at.answer(at.options))).toMatchObject({ ok: true });
  });

  it.each(kinds)("%sの答えは、持ち主の確かめ（指紋・顔・PIN）を経ていなければ断り、その問いをもう受けない", async (_name, purpose, use) => {
    const at = await asked(purpose, use);
    expect(await at.send(at.challenge_id, at.answer(at.options, { isVerified: false }))).toMatchObject(CODE_INVALID);
    expect(await at.send(at.challenge_id, at.answer(at.options))).toMatchObject(CODE_INVALID);
  });

  it.each(kinds)("%sの答えは、別のページで作ったもの・JSON でないものなら断る", async (_name, purpose, use) => {
    for (const make of [(at: Awaited<ReturnType<typeof asked>>) => at.answer(at.options, { origin: "https://phish.example.com" }), () => "not json", () => "null"]) {
      const at = await asked(purpose, use);
      expect(await at.send(at.challenge_id, make(at))).toMatchObject(CODE_INVALID);
    }
  });

  it("持ち主の確かめを、端末にも求める", async () => {
    const w = setup();
    const registering = JSON.parse((await w.ask("register_passkey")).options) as object;
    expect(registering).toMatchObject({ rp: { id: "app.example.com" }, attestation: "none", authenticatorSelection: { userVerification: "required" } });
    await w.registered();
    expect(JSON.parse((await w.ask("confirm_passkey")).options)).toMatchObject({ rpId: "app.example.com", userVerification: "required" });
  });

  it("別の鍵で署名した答えを断る", async () => {
    const w = setup();
    const { key } = await w.registered();
    const { challenge_id, options } = await w.ask("confirm_passkey");
    const forged = { ...(JSON.parse(fakePasskey().confirm(options)) as object), id: key.id, rawId: key.id };
    expect(await w.confirmWith(challenge_id, JSON.stringify(forged))).toMatchObject(CODE_INVALID);
  });
});

describe("前の URL で登録したパスキー", () => {
  /** 前の URL で 1 つ登録した人の行を、今の URL の表へ移す */
  async function moved() {
    const before = setup({ webOrigin: "https://old.example.com" });
    const old = fakePasskey("old.example.com");
    await before.register(old);
    const w = setup();
    for (const row of before.mfaRows().filter(({ sk }) => !String(sk).startsWith("CONFIRMED"))) w.table.seed("users", row);
    return { ...w, old };
  }

  it("一覧に使えないものとして返し、手段を登録済みとして扱うので、サインインだけでは新しい手段を足せない", async () => {
    const w = await moved();
    expect((await w.list()).methods).toMatchObject([{ kind: "passkey", usable: false }]);
    expect(await w.register(fakePasskey())).toMatchObject(STEP_UP_REQUIRED);
    expect(await w.ask("confirm_passkey")).toMatchObject(refusal(404, "not_found"));
  });

  it("確かめの選択肢に入れない", async () => {
    const w = setup();
    const { key } = await w.registered();
    const from = await moved();
    for (const row of from.mfaRows().filter(({ sk }) => String(sk).startsWith("MFA#"))) w.table.seed("users", row);
    expect((await w.list()).methods).toHaveLength(2);
    const { options } = await w.ask("confirm_passkey");
    expect((JSON.parse(options) as { allowCredentials: { id: string }[] }).allowCredentials.map(({ id }) => id)).toEqual([key.id]);
    expect(await w.confirm(from.old)).toMatchObject(CODE_INVALID);
  });
});

describe("認証アプリの確かめ役の答え", () => {
  it("種類によらない処理が、確かめ役の答えだけで、登録し、確認済みにし、使った日時を書き、失敗の数を戻す", async () => {
    const w = setup();
    vi.spyOn(totpVerifier, "issue").mockResolvedValue({ ok: true, secretCiphertext: "EXAMPLE", otpauthUri: "otpauth://totp/nd-factory?secret=EXAMPLE" });
    vi.spyOn(totpVerifier, "checkNew").mockResolvedValue({ ok: true, lastStep: 7 });
    const { challenge_id } = await w.ask("register_totp");
    w.now.ms += 9 * MINUTE;
    const { item } = await w.call(ME, "mfa_methods.create", { kind: "totp", challenge_id, name: "認証アプリ", code: "123456" });
    const methodId = item["method_id"] as Id<"mfa">;
    const key = mfaMethodKey({ user_id: OWNER, method_id: methodId });
    expect(w.table.row("users", key)).toMatchObject({ credential: { kind: "totp", secret_ciphertext: "EXAMPLE", last_step: 7 } });

    w.table.seed("users", { ...w.table.row("users", mfaSummaryKey({ user_id: OWNER }))!, failed_codes: 4 });
    vi.spyOn(totpVerifier, "checkRegistered").mockResolvedValue({ ok: true, methodId, writes: [{ table: "users", op: "update", key, update: [{ kind: "set", path: "credential.last_step", value: 8 }], condition: { kind: "exists", path: "pk" }, onConflict: "state_mismatch" }] });
    expect(await w.call(OTHER_SIGN_IN, "mfa_confirmations.create", { kind: "totp", code: "123456" })).toMatchObject({ ok: true });
    expect(w.table.row("users", key)).toMatchObject({ last_used_at: iso(w.now.ms), credential: { last_step: 8 } });
    expect(w.table.row("users", mfaSummaryKey({ user_id: OWNER }))).toMatchObject({ failed_codes: 0 });
    expect((await w.list(OTHER_SIGN_IN)).confirmed_until).not.toBeNull();
  });

  it("コードを止めたことは、断った要求でも記録に残る", async () => {
    const w = setup();
    await w.registered();
    const locked = recorded({ event: "codes_locked" }, { result: { ok: false, status: 403, reason: "code_locked" }, writes: [] });
    vi.spyOn(totpVerifier, "checkRegistered").mockResolvedValue({ ok: false, output: locked });
    expect(await w.call(ME, "mfa_confirmations.create", { kind: "totp", code: "123456" })).toMatchObject({ reason: "code_locked" });
    expect(w.audits("mfa_confirmations.create")).toContainEqual(expect.objectContaining({ mfa: { event: "codes_locked" }, result: { outcome: "rejected", status: 403, reasons: ["code_locked"] } }));
  });
});

describe("記録", () => {
  it("追加・削除・追加認証の成功と失敗が残り、パスキーの応答と鍵は、記録・ログ・冪等の結果に残らない", async () => {
    const w = setup();
    const key = fakePasskey();
    const answers: string[] = [];
    const sent = (answer: string) => (answers.push(answer), answer);
    const first = await w.ask("register_passkey");
    const { item } = await w.create(first.challenge_id, sent(key.register(first.options)));
    const method_id = item["method_id"];
    const wrong = await w.ask("confirm_passkey");
    await w.confirmWith(wrong.challenge_id, sent(key.confirm(wrong.options, { isVerified: false })));
    const right = await w.ask("confirm_passkey");
    await w.confirmWith(right.challenge_id, sent(key.confirm(right.options)));
    const { credential } = w.table.row("users", mfaMethodKey({ user_id: OWNER, method_id: String(method_id) }))! as unknown as { credential: { public_key: string } };
    await w.remove(method_id);

    expect(w.audits("mfa_methods.create")).toContainEqual(expect.objectContaining({ mfa: { event: "method_added", kind: "passkey", method_id } }));
    expect(w.audits("mfa_confirmations.create")).toContainEqual(expect.objectContaining({ mfa: { event: "confirmed", kind: "passkey", method_id } }));
    expect(w.audits("mfa_confirmations.create")).toContainEqual(expect.objectContaining({ result: { outcome: "rejected", status: 403, reasons: ["code_invalid"] } }));
    expect(w.audits("mfa_methods.delete")).toContainEqual(expect.objectContaining({ mfa: { event: "method_deleted", kind: "passkey", method_id } }));

    const idempotency = w.table.rows("idempotency");
    expect(idempotency.length).toBeGreaterThan(0);
    const kept = JSON.stringify([w.table.rows("audit"), idempotency]) + w.lines.join("\n");
    const parts = answers.flatMap((answer) => Object.values((JSON.parse(answer) as { response: Record<string, string> }).response));
    for (const hidden of [credential.public_key, ...parts]) expect(kept).not.toContain(hidden);
  });
});

describe("AI からは通せない", () => {
  const DEVELOPER: Human = { ...ME, developer: { kind: "agent", sessionId: SES, connectionId: `bcn_${uuid(0xb1)}` } };
  const TAB = { ...(mission(OWNER) as object), isTab: true } as Principal;
  const MACHINE = { kind: "machine", userId: OWNER, machineId: `mch_${uuid(1)}` } as Principal;

  it.each([["委任", delegation(OWNER)], ["ミッションの証明", mission(OWNER)], ["マシン", MACHINE], ["つないだタブ", TAB], ["開発者モードのタブ", DEVELOPER]])("%sからは、手段の操作も追加認証もすべて断り、行を書かない", async (_name, who) => {
    const w = setup();
    const { key, method_id } = await w.registered();
    const register = await w.ask("register_passkey");
    const confirm = await w.ask("confirm_passkey");
    const before = JSON.stringify(w.mfaRows());
    const results = [
      await w.read(who, "mfa_methods.list", {}),
      await w.ask("register_passkey", who),
      await w.ask("confirm_passkey", who),
      await w.create(register.challenge_id, fakePasskey().register(register.options), who),
      await w.confirmWith(confirm.challenge_id, key.confirm(confirm.options), who),
      await w.read(who, "mfa_methods.update", { method_id, name: "仕事用の Mac" }),
      await w.remove(method_id, who),
    ];
    for (const { ok, reason } of results) {
      expect(ok).not.toBe(true);
      expect(["human_only", "not_found", "scope_insufficient"]).toContain(reason);
    }
    expect(JSON.stringify(w.mfaRows())).toBe(before);
  });
});

describe("ログインの移し", () => {
  const LOGIN = { idp: "google", subject: "none" } as const;

  it("手段が残る利用者は空とみなさず、すべて消した利用者は、まとめと問いの行が残っても止めない", async () => {
    const w = setup();
    const { method_id } = await w.registered();
    expect(await remainingOf(w.db, OWNER, LOGIN)).toContain("other");
    await w.ask("confirm_passkey");
    await w.remove(method_id);
    expect(w.mfaRows().map(({ sk }) => String(sk).replace(/#.*/, ""))).toEqual(expect.arrayContaining(["MFA", "MFA_CHALLENGE"]));
    expect(await remainingOf(w.db, OWNER, LOGIN)).not.toContain("other");
  });
});

describe("トグル mfa が Off の間", () => {
  it("一覧・登録・名前の変更・削除・追加認証を、どれも 404 で断り、何も書かない", async () => {
    const from = setup();
    const { key, method_id } = await from.registered();
    const register = await from.ask("register_passkey");
    const confirm = await from.ask("confirm_passkey");
    const w = setup({ isOn: false });
    for (const row of from.mfaRows()) w.table.seed("users", row);
    const before = JSON.stringify(w.mfaRows());
    const results = [
      await w.read(ME, "mfa_methods.list", {}),
      await w.ask("register_passkey"),
      await w.ask("confirm_passkey"),
      await w.create(register.challenge_id, fakePasskey().register(register.options)),
      await w.confirmWith(confirm.challenge_id, key.confirm(confirm.options)),
      await w.read(ME, "mfa_methods.update", { method_id, name: "仕事用の Mac" }),
      await w.remove(method_id),
    ];
    for (const result of results) expect(result).toMatchObject({ status: 404, reason: "feature_disabled" });
    expect(JSON.stringify(w.mfaRows())).toBe(before);
    expect(w.table.row("users", mfaConfirmationKey({ cognito_sub: ME.cognitoSub, session_id: ME.sessionId }))).toMatchObject({ version: 1 });
  });
});

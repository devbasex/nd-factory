import { writeRow } from "@nd-factory/contracts/row-codec";
import { mfaMethodKey, mfaSummaryKey } from "@nd-factory/contracts/rows/mfa";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { URI } from "otpauth";
import { describe, expect, it } from "vitest";
import { createDirectCipher } from "../../src/modules/secrets/encrypt.ts";
import { fakeKms } from "./fake-kms.ts";
import { fakePasskey } from "./fake-passkey.ts";
import { human, INC, MEMBER, OWNER, refusal, type Result, T0, world } from "./world.ts";

// 認証アプリの登録と確かめ（docs/nd-factory/mfa.md の「コードの確かめ方」）。振り分け・認可・部品 otpauth を、偽の表と偽の KMS の上で動かす

type Human = Extract<Principal, { kind: "human" }>;

const ME = human(OWNER) as Human;
const OTHER_SIGN_IN: Human = { ...ME, sessionId: "session-2" };
const STEP = 30_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();
const CODE_INVALID = refusal(403, "code_invalid");
const lockedUntil = (locked_until: string | null) => ({ ...refusal(403, "code_locked"), locked_until });

/** 発行された URI を読み取った認証アプリ */
const appOf = (uri: string) => {
  const totp = URI.parse(uri);
  const codeAt = (ms: number) => totp.generate({ timestamp: ms });
  return {
    uri,
    secret: totp.secret.base32,
    codeAt,
    /** 今の前後の 30 秒の、どのコードとも違うコード */
    wrongAt: (ms: number) => {
      const near = [-2, -1, 0, 1, 2].map((n) => codeAt(ms + n * STEP));
      return ["000000", "111111", "222222", "333333", "444444", "555555"].find((code) => !near.includes(code))!;
    },
  };
};
type App = ReturnType<typeof appOf>;

function setup({ isOn = true } = {}) {
  const lines: string[] = [];
  const kms = fakeKms();
  const w = world({ logSink: (line) => lines.push(line), cipher: createDirectCipher("acme-key", kms.client) });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mfa", on: isOn, updated_at: iso(T0) }));

  const issue = async (who: Principal = ME) => {
    const { item } = await w.call(who, "mfa_challenges.create", { purpose: "register_totp" });
    return { challenge_id: String(item["challenge_id"]), app: appOf(String(item["otpauth_uri"])) };
  };
  const create = (challenge_id: string, code: string, who: Principal = ME) => w.call(who, "mfa_methods.create", { kind: "totp", challenge_id, name: "認証アプリ", code });
  const confirm = (code: string, who: Principal = ME) => w.call(who, "mfa_confirmations.create", { kind: "totp", code });
  const list = async (who: Principal = ME) => (await w.read(who, "mfa_methods.list", {})).items[0] as { methods: Record<string, unknown>[]; confirmed_until: string | null };
  /** 認証アプリを 1 つ登録した人。時計は、登録に使ったコードの次の 30 秒へ進める */
  const registered = async () => {
    const { challenge_id, app } = await issue();
    const { item } = await create(challenge_id, app.codeAt(w.now.ms));
    w.now.ms += STEP;
    return { app, method_id: String(item["method_id"]) };
  };
  const fail = async (app: App, times: number, who: Principal = ME): Promise<Result> => {
    let last: Result | undefined;
    for (let n = 0; n < times; n += 1) last = await confirm(app.wrongAt(w.now.ms), who);
    return last!;
  };
  const summary = () => w.table.row("users", mfaSummaryKey({ user_id: OWNER }));
  const setFailures = (failed_codes: number) => w.table.seed("users", { ...summary()!, failed_codes, codes_locked_until: null });
  return { ...w, lines, kms, issue, create, confirm, list, registered, fail, summary, setFailures };
}

/** 次に MFA のまとめの行を読んだ直後に、1 回だけ割り込む */
function afterSummaryRead(w: ReturnType<typeof setup>, interrupt: () => Promise<unknown>) {
  const { get } = w.db;
  let isDone = false;
  Object.assign(w.db, {
    get: (async (table, key, consistent) => {
      const row = await get(table, key, consistent);
      if (key.sk === "MFA" && !isDone) {
        isDone = true;
        await interrupt();
      }
      return row;
    }) as typeof get,
  });
}

describe("認証アプリの登録", () => {
  it("発行したキーの正しいコードを受けるまで登録を済ませず、違うコードの後も同じキーで入れ直せる", async () => {
    const w = setup();
    const { challenge_id, app } = await w.issue();
    expect((await w.list()).methods).toEqual([]);
    expect(await w.create(challenge_id, app.wrongAt(w.now.ms))).toMatchObject(CODE_INVALID);
    expect((await w.list()).methods).toEqual([]);
    expect(await w.create(challenge_id, app.codeAt(w.now.ms))).toMatchObject({ ok: true, item: { kind: "totp", usable: true } });
    expect(await w.list()).toMatchObject({ methods: [{ kind: "totp", name: "認証アプリ" }], confirmed_until: iso(T0 + 2 * HOUR) });
    expect(w.summary()).toMatchObject({ failed_codes: 0 });
  });

  it("キーの URI は、nd-factory とフロントのホスト名を名乗る", async () => {
    const { app } = await setup().issue();
    expect(URI.parse(app.uri)).toMatchObject({ issuer: "nd-factory", label: "app.example.com", algorithm: "SHA1", digits: 6, period: 30 });
  });

  it("登録に使ったコードは、確かめに使えない", async () => {
    const w = setup();
    const { challenge_id, app } = await w.issue();
    const code = app.codeAt(w.now.ms);
    await w.create(challenge_id, code);
    expect(await w.confirm(code)).toMatchObject(CODE_INVALID);
  });
});

describe("認証アプリの確かめ", () => {
  it("正しいコードで、そのサインインだけを確認済みにし、最後に使った日時を書く", async () => {
    const w = setup();
    const { app } = await w.registered();
    expect(await w.confirm(app.codeAt(w.now.ms), OTHER_SIGN_IN)).toMatchObject({ ok: true, item: { confirmed_until: iso(w.now.ms + 2 * HOUR) } });
    expect((await w.list(OTHER_SIGN_IN)).confirmed_until).toBe(iso(w.now.ms + 2 * HOUR));
    expect((await w.list({ ...ME, sessionId: "session-3" })).confirmed_until).toBeNull();
    expect((await w.list()).methods).toMatchObject([{ last_used_at: iso(w.now.ms) }]);
  });

  it.each([
    [-2, false],
    [-1, true],
    [0, true],
    [1, true],
    [2, false],
  ])("今の 30 秒から %i つずれたコードを受けるか: %s", async (offset, isAccepted) => {
    const w = setup();
    const { app } = await w.registered();
    w.now.ms += 10 * MINUTE;
    expect(await w.confirm(app.codeAt(w.now.ms + offset * STEP))).toMatchObject(isAccepted ? { ok: true } : CODE_INVALID);
  });

  it("同じコードの 2 回目と、通ったコードより前のコードを断る", async () => {
    const w = setup();
    const { app } = await w.registered();
    w.now.ms += 10 * MINUTE;
    const [before, code] = [app.codeAt(w.now.ms - STEP), app.codeAt(w.now.ms)];
    expect(await w.confirm(code)).toMatchObject({ ok: true });
    expect(await w.confirm(code)).toMatchObject(CODE_INVALID);
    expect(await w.confirm(code, OTHER_SIGN_IN)).toMatchObject(CODE_INVALID);
    expect(await w.confirm(before)).toMatchObject(CODE_INVALID);
  });

  it("並べて送った同じコードは、1 つだけ通る", async () => {
    const w = setup();
    const { app } = await w.registered();
    const code = app.codeAt(w.now.ms);
    const results = await Promise.all([w.confirm(code), w.confirm(code, OTHER_SIGN_IN)]);
    expect(results.filter(({ ok }) => ok)).toHaveLength(1);
    expect(results.find(({ ok }) => !ok)).toMatchObject(CODE_INVALID);
  });

  it("2 つ目の認証アプリのコードでも通る", async () => {
    const w = setup();
    await w.registered();
    const { app } = await w.registered();
    expect(await w.confirm(app.codeAt(w.now.ms))).toMatchObject({ ok: true });
  });
});

describe("続けての失敗", () => {
  it("5 回で 15 分、解けた後の 5 回で 24 時間、正しいコードも断り、また受ける時刻を返す", async () => {
    const w = setup();
    const { app } = await w.registered();
    expect(await w.fail(app, 4)).toMatchObject(CODE_INVALID);
    const first = lockedUntil(iso(w.now.ms + 15 * MINUTE));
    expect(await w.fail(app, 1)).toMatchObject(first);
    w.now.ms += 15 * MINUTE - 1;
    expect(await w.confirm(app.codeAt(w.now.ms))).toMatchObject(first);

    w.now.ms += 1;
    expect(await w.fail(app, 4)).toMatchObject(CODE_INVALID);
    const second = lockedUntil(iso(w.now.ms + 24 * HOUR));
    expect(await w.fail(app, 1)).toMatchObject(second);
    w.now.ms += 24 * HOUR - 1;
    expect(await w.confirm(app.codeAt(w.now.ms))).toMatchObject(second);
    w.now.ms += 1;
    expect(await w.confirm(app.codeAt(w.now.ms))).toMatchObject({ ok: true });
    expect(w.summary()).toMatchObject({ failed_codes: 0, codes_locked_until: null });
  });

  it("止めている間の要求は数えず、止める時間も延ばさない", async () => {
    const w = setup();
    const { app } = await w.registered();
    await w.fail(app, 5);
    const before = w.summary();
    await w.fail(app, 5);
    expect(w.summary()).toEqual(before);
  });

  it("数は利用者ごとに数え、サインインし直しても戻らず、ほかの利用者は止めない", async () => {
    const w = setup();
    const { app } = await w.registered();
    await w.fail(app, 3);
    expect(await w.fail(app, 2, OTHER_SIGN_IN)).toMatchObject({ reason: "code_locked" });
    expect(await w.confirm(app.codeAt(w.now.ms), { ...ME, sessionId: "session-3" })).toMatchObject({ reason: "code_locked" });
    expect(await w.confirm("000000", human(MEMBER))).toMatchObject(CODE_INVALID);
  });

  it("登録の途中のコードの失敗も数え、止めている間は正しいコードでも登録しない", async () => {
    const w = setup();
    const { challenge_id, app } = await w.issue();
    for (let n = 0; n < 4; n += 1) expect(await w.create(challenge_id, app.wrongAt(w.now.ms))).toMatchObject(CODE_INVALID);
    expect(await w.create(challenge_id, app.wrongAt(w.now.ms))).toMatchObject(lockedUntil(iso(w.now.ms + 15 * MINUTE)));
    expect(await w.create(challenge_id, app.codeAt(w.now.ms))).toMatchObject({ reason: "code_locked" });
    expect((await w.list()).methods).toEqual([]);
  });

  it("続けて 100 回に達すると、時刻を空で返して断り続け、パスキーで通ると、また受ける", async () => {
    const w = setup();
    const { app } = await w.registered();
    const key = fakePasskey();
    const asked = await w.call(ME, "mfa_challenges.create", { purpose: "register_passkey" });
    await w.call(ME, "mfa_methods.create", { kind: "passkey", challenge_id: asked.item["challenge_id"], name: "Mac の Chrome", response_json: key.register(String(asked.item["options_json"])) });

    w.setFailures(99);
    expect(await w.fail(app, 1)).toMatchObject(lockedUntil(null));
    w.now.ms += 365 * 24 * HOUR;
    expect(await w.confirm(app.codeAt(w.now.ms))).toMatchObject(lockedUntil(null));

    const { item } = await w.call(ME, "mfa_challenges.create", { purpose: "confirm_passkey" });
    expect(await w.call(ME, "mfa_confirmations.create", { kind: "passkey", challenge_id: item["challenge_id"], response_json: key.confirm(String(item["options_json"])) })).toMatchObject({ ok: true });
    expect(await w.confirm(app.codeAt(w.now.ms))).toMatchObject({ ok: true });
  });

  it("確かめている間に、並べて送られた失敗が 5 回に達したら、正しいコードでも通さない", async () => {
    const w = setup();
    const { app } = await w.registered();
    afterSummaryRead(w, () => w.fail(app, 5, OTHER_SIGN_IN));
    expect(await w.confirm(app.codeAt(w.now.ms), { ...ME, sessionId: "session-3" })).toMatchObject({ reason: "code_locked" });
    expect((await w.list({ ...ME, sessionId: "session-3" })).confirmed_until).toBeNull();
  });

  it("止めたことは、断った要求でも操作の記録に残り、24 時間止めたときだけ直近の変更に書く", async () => {
    const w = setup();
    const { app } = await w.registered();
    const locks = () => w.table.rows("audit").filter((row) => (row["mfa"] as { event?: string } | undefined)?.event === "codes_locked");
    await w.fail(app, 5);
    expect(locks()).toEqual([expect.objectContaining({ operation: "mfa_confirmations.create", result: { outcome: "rejected", status: 403, reasons: ["code_locked"] } })]);
    expect(w.summary()).toMatchObject({ recent_changes: [{ change: { kind: "method_added" } }] });
    w.now.ms += 15 * MINUTE;
    await w.fail(app, 5);
    expect(locks()).toHaveLength(2);
    expect(w.summary()).toMatchObject({ recent_changes: [{ at: iso(w.now.ms), change: { kind: "codes_locked" } }, { change: { kind: "method_added" } }] });
  });
});

describe("キーの暗号化", () => {
  it("発行・登録・確かめのどれも、用途 mfa と利用者・手段の ID の文脈で呼ぶ", async () => {
    const w = setup();
    const { app, method_id } = await w.registered();
    await w.confirm(app.codeAt(w.now.ms));
    const context = { purpose: "mfa", user_id: OWNER, method_id };
    expect(w.kms.contexts).toEqual([
      { name: "EncryptCommand", context },
      { name: "DecryptCommand", context },
      { name: "DecryptCommand", context },
    ]);
  });

  it("別の手段か別の利用者の行へ写した暗号文は復号できず、確かめを通さない", async () => {
    const w = setup();
    const { app, method_id } = await w.registered();
    const row = w.table.row("users", mfaMethodKey({ user_id: OWNER, method_id }))!;
    const copied = (user_id: string, id: string) => w.table.seed("users", { ...row, ...mfaMethodKey({ user_id, method_id: id }), user_id, method_id: id } as never);
    copied(MEMBER, method_id);
    expect((await w.confirm(app.codeAt(w.now.ms), human(MEMBER))).ok).not.toBe(true);

    const { method_id: second } = await w.registered();
    copied(OWNER, second);
    await w.read(ME, "mfa_methods.delete", { method_id });
    expect((await w.confirm(app.codeAt(w.now.ms))).ok).not.toBe(true);
  });
});

describe("残さないもの", () => {
  it("6 桁のコードとキーは、成功でも失敗でも、記録・ログ・冪等の結果・DB の行に残らない", async () => {
    const w = setup();
    const { challenge_id, app } = await w.issue();
    const codes = [app.wrongAt(w.now.ms), app.codeAt(w.now.ms), app.codeAt(w.now.ms + STEP)];
    await w.create(challenge_id, codes[0]!);
    await w.create(challenge_id, codes[1]!);
    await w.confirm(codes[2]!);
    await w.confirm(codes[2]!);
    expect(w.table.rows("idempotency").length).toBeGreaterThan(0);
    const kept = JSON.stringify([w.table.rows("audit"), w.table.rows("idempotency"), w.table.rows("users")]) + w.lines.join("\n");
    expect(kept).not.toContain(app.secret);
    // ID の 16 進の並びにたまたま現れる 6 桁は数えない
    for (const code of codes) expect(kept).not.toMatch(new RegExp(`(?<![0-9a-f-])${code}(?![0-9a-f-])`));
  });

  it("同じ冪等キーで発行をやり直しても、キーは 2 回目には返さない", async () => {
    const w = setup();
    const item = { purpose: "register_totp", idempotency_key: "00000000-0000-4000-8000-0000000000f1" };
    expect((await w.read(ME, "mfa_challenges.create", item)).item["otpauth_uri"]).toMatch(/^otpauth:/);
    expect(await w.read(ME, "mfa_challenges.create", item)).toMatchObject({ ok: true, item: { otpauth_uri: null } });
  });
});

it("トグル mfa が Off の間は、発行も確かめも 404 で断り、鍵を使わない", async () => {
  const w = setup({ isOn: false });
  for (const result of [await w.call(ME, "mfa_challenges.create", { purpose: "register_totp" }), await w.confirm("000000")]) expect(result).toMatchObject(refusal(404, "feature_disabled"));
  expect(w.kms.contexts).toEqual([]);
  expect(w.summary()).toBeUndefined();
});

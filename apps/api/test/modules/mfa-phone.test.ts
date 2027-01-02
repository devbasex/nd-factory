import { writeRow } from "@nd-factory/contracts/row-codec";
import { mfaConfirmationKey, mfaPhoneRequestKey, mfaSummaryKey } from "@nd-factory/contracts/rows/mfa";
import { destinationCodec, type DestinationRow } from "@nd-factory/contracts/rows/notices";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { Secret, TOTP } from "otpauth";
import { describe, expect, it } from "vitest";
import { fakePasskey } from "./fake-passkey.ts";
import { delegation, human, INC, MEMBER, mission, OWNER, refusal, type Result, SES, T0, uuid, world } from "./world.ts";

// スマートフォンで確かめる依頼・答え・引き換え（docs/nd-factory/mfa-phone.md）。振り分け・認可・署名の検証を、偽の表と偽の端末の上で動かす

type Human = Extract<Principal, { kind: "human" }>;
type Asked = { readonly request_id: string; readonly number: string };

const PC = human(OWNER) as Human;
const PHONE: Human = { ...PC, sessionId: "session-phone" };
const TABLET: Human = { ...PC, sessionId: "session-tablet" };
const OTHER_PC: Human = { ...PC, sessionId: "session-pc-2" };
const MINUTE = 60_000;
const SUBJECT = { operation: "mfa_methods.delete", os: "macos", browser: "Chrome" } as const;
const iso = (ms: number) => new Date(ms).toISOString();
const CODE_INVALID = refusal(403, "code_invalid");
const FLAG_OFF = refusal(404, "feature_disabled");
const wrongOf = (number: string) => (number === "00" ? "01" : "00");
const signInOf = ({ cognitoSub, sessionId }: Human) => ({ cognito_sub: cognitoSub, session_id: sessionId });

type Options = { readonly mfa?: boolean; readonly phone?: boolean | null; readonly devices?: readonly Partial<DestinationRow>[]; readonly hasPasskey?: boolean };

/** パスキーを 1 つと、通知先のスマートフォンを持つ人。登録したサインインは、依頼に使わない */
async function setup({ mfa = true, phone = true, devices = [{ device: "phone" }], hasPasskey = true }: Options = {}) {
  const lines: string[] = [];
  const w = world({ logSink: (line) => lines.push(line) });
  const setFlag = (name: "mfa" | "mfa_phone", on: boolean) => w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, on, updated_at: iso(T0) }));
  setFlag("mfa", mfa);
  if (phone !== null) setFlag("mfa_phone", phone);
  devices.forEach((over, n) =>
    w.table.seed("notices", writeRow(destinationCodec, { schema_version: 1, version: 1, incarnation: INC, destination_id: `dst_${uuid(n + 1)}`, user_id: OWNER, kind: "web_push", secret_name: "acme/notify", fingerprint: "a".repeat(64), last4: "1234", state: "active", created_at: iso(T0), ...over })),
  );
  const key = fakePasskey();
  const REGISTRAR: Human = { ...PC, sessionId: "session-registrar" };
  if (mfa && hasPasskey) {
    const { item } = await w.call(REGISTRAR, "mfa_challenges.create", { purpose: "register_passkey" });
    expect(await w.call(REGISTRAR, "mfa_methods.create", { kind: "passkey", challenge_id: item["challenge_id"], name: "iPhone", response_json: key.register(String(item["options_json"])) })).toMatchObject({ ok: true });
  }

  const request = (who: Principal = PC, over: object = {}) => w.call(who, "mfa_phone_requests.create", { ...SUBJECT, ...over });
  /** 通った依頼の ID と番号 */
  const asked = async (who: Principal = PC): Promise<Asked> => {
    const result = await request(who);
    expect(result).toMatchObject({ ok: true });
    return result.item as Asked;
  };
  const list = async (who: Principal = PC) => (await w.read(who, "mfa_phone_requests.list", {})).items;
  const optionsFor = async (who: Principal) => String((await list(who)).find(({ role }) => role === "answerer")?.["options_json"]);
  const send = (request_id: string, number: string, response_json: string, who: Principal = PHONE) => w.call(who, "mfa_phone_answers.create", { kind: "approve", request_id, number, response_json });
  const answer = async ({ request_id, number }: Asked, who: Principal = PHONE) => send(request_id, number, key.confirm(await optionsFor(who)), who);
  const refuse = ({ request_id }: Asked, who: Principal = PHONE) => w.call(who, "mfa_phone_answers.create", { kind: "refuse", request_id });
  const redeem = ({ request_id }: Asked, who: Principal = PC) => w.call(who, "mfa_confirmations.create", { kind: "phone", request_id });
  const cancel = ({ request_id }: Asked, who: Principal = PC) => w.read(who, "mfa_phone_requests.delete", { request_id });
  const confirmByPasskey = async (who: Principal = PC) => {
    const { item } = await w.call(who, "mfa_challenges.create", { purpose: "confirm_passkey" });
    return w.call(who, "mfa_confirmations.create", { kind: "passkey", challenge_id: item["challenge_id"], response_json: key.confirm(String(item["options_json"])) });
  };
  const requestRow = (who: Human = PC) => w.table.row("users", mfaPhoneRequestKey(signInOf(who)));
  const isConfirmed = (who: Human) => w.table.row("users", mfaConfirmationKey(signInOf(who))) !== undefined;
  const phoneState = () => w.table.row("users", mfaSummaryKey({ user_id: OWNER }))?.["phone"];
  const notices = () => w.table.rows("notices").filter(({ kind }) => kind === "mfa_request");
  const audits = (operation: string) => w.table.rows("audit").filter((row) => row["operation"] === operation);
  return { ...w, lines, key, setFlag, request, asked, list, optionsFor, send, answer, refuse, redeem, cancel, confirmByPasskey, requestRow, isConfirmed, phoneState, notices, audits };
}

type World = Awaited<ReturnType<typeof setup>>;

describe("依頼・答え・引き換え", () => {
  it("番号とパスキーで答えると、依頼を出したサインインだけが引き換えて、2 時間は確かめを求めない", async () => {
    const w = await setup();
    const asked = await w.asked();
    expect(await w.answer(asked)).toMatchObject({ ok: true, item: { request_id: asked.request_id, state: "answered" } });
    for (const who of [PHONE, OTHER_PC]) expect(await w.redeem(asked, who)).toMatchObject(CODE_INVALID);
    expect(await w.redeem(asked)).toMatchObject({ ok: true, item: { confirmed_until: iso(T0 + 120 * MINUTE) } });
    expect([PC, PHONE, OTHER_PC].map(w.isConfirmed)).toEqual([true, false, false]);

    // 重要な操作。控えのコードの作り直しは、確かめが済んでいれば通る
    const act = () => w.call(PC, "mfa_recovery_codes.create", {});
    w.now.ms = T0 + 119 * MINUTE;
    expect(await act()).toMatchObject({ ok: true });
    w.now.ms += 119 * MINUTE;
    expect(await act()).toMatchObject({ ok: true });
    w.now.ms += 120 * MINUTE;
    expect(await act()).toMatchObject({ reason: "step_up_required" });
  });

  it("番号が違えば署名が正しくても断り、同じ依頼では正しい番号も通らず、出し直せる", async () => {
    const w = await setup();
    const asked = await w.asked();
    const options = await w.optionsFor(PHONE);
    expect(await w.send(asked.request_id, wrongOf(asked.number), w.key.confirm(options))).toMatchObject(CODE_INVALID);
    expect(await w.send(asked.request_id, asked.number, w.key.confirm(options))).toMatchObject(CODE_INVALID);
    expect(await w.list()).toMatchObject([{ role: "requester", state: "wrong" }]);
    expect(await w.redeem(asked)).toMatchObject(CODE_INVALID);
    const again = await w.asked();
    expect(await w.answer(again)).toMatchObject({ ok: true });
    expect(await w.redeem(again)).toMatchObject({ ok: true });
  });

  it.each([
    ["別の鍵の署名", (w: World, options: string) => JSON.stringify({ ...(JSON.parse(fakePasskey().confirm(options)) as object), id: w.key.id, rawId: w.key.id })],
    ["持ち主の確かめの無い署名", (w: World, options: string) => w.key.confirm(options, { isVerified: false })],
    ["別の問いへの署名", (w: World) => w.key.confirm(JSON.stringify({ challenge: "b3RoZXI" }))],
    ["中身の無い署名", () => "{}"],
  ])("番号が正しくても、%sなら断り、その依頼を使えなくする", async (_name, sign) => {
    const w = await setup();
    const asked = await w.asked();
    const options = await w.optionsFor(PHONE);
    expect(await w.send(asked.request_id, asked.number, sign(w, options))).toMatchObject(CODE_INVALID);
    expect(await w.send(asked.request_id, asked.number, w.key.confirm(options))).toMatchObject(CODE_INVALID);
  });

  it("署名の項目の無い答えを断る", async () => {
    const w = await setup();
    const { request_id, number } = await w.asked();
    expect(await w.call(PHONE, "mfa_phone_answers.create", { kind: "approve", request_id, number })).toMatchObject({ ok: false, status: 400 });
    expect(w.requestRow()).toMatchObject({ state: "waiting" });
  });

  it("ほかの利用者・ほかの依頼・依頼を出したサインイン自身の答えを断り、その後も今の依頼に答えられる", async () => {
    const w = await setup();
    const asked = await w.asked();
    const signed = w.key.confirm(await w.optionsFor(PHONE));
    const other = `mfp_${uuid(0xff)}`;
    expect(await w.send(asked.request_id, asked.number, signed, human(MEMBER))).toMatchObject(CODE_INVALID);
    expect(await w.send(other, asked.number, signed)).toMatchObject(CODE_INVALID);
    expect(await w.send(asked.request_id, asked.number, signed, PC)).toMatchObject(CODE_INVALID);
    for (const [id, who] of [[asked.request_id, human(MEMBER)], [other, PHONE], [asked.request_id, PC]] as const) expect(await w.refuse({ ...asked, request_id: id }, who)).toMatchObject(CODE_INVALID);
    expect(await w.send(asked.request_id, asked.number, signed)).toMatchObject({ ok: true });
    expect(await w.redeem(asked)).toMatchObject({ ok: true });
  });

  it("2 回目の答えを断り、先の答えは残す", async () => {
    const w = await setup();
    const asked = await w.asked();
    const options = await w.optionsFor(PHONE);
    expect(await w.send(asked.request_id, asked.number, w.key.confirm(options))).toMatchObject({ ok: true });
    expect(await w.send(asked.request_id, asked.number, w.key.confirm(options), TABLET)).toMatchObject(CODE_INVALID);
    expect(await w.refuse(asked, TABLET)).toMatchObject(CODE_INVALID);
    expect(await w.redeem(asked)).toMatchObject({ ok: true });
  });

  it("2 台から同時に届いた答えは、片方だけが通る", async () => {
    const w = await setup({ devices: [{ device: "phone" }, { device: "tablet" }] });
    const asked = await w.asked();
    const options = await w.optionsFor(PHONE);
    const { transactWrite } = w.db;
    let second: Result | null = null;
    // 1 つ目が依頼を読み終えて書き込む直前に、2 つ目が確定する
    Object.assign(w.db, {
      transactWrite: (async (items) => {
        if (second === null && items.some(({ key }) => key.sk?.startsWith("MFA_PHONE_REQUEST#") === true)) {
          second = { ok: false, item: {}, items: [], next_cursor: null };
          second = await w.send(asked.request_id, asked.number, w.key.confirm(options), TABLET);
        }
        return transactWrite(items);
      }) as typeof transactWrite,
    });
    expect(await w.send(asked.request_id, asked.number, w.key.confirm(options))).toMatchObject(CODE_INVALID);
    expect(second).toMatchObject({ ok: true });
    expect(await w.redeem(asked)).toMatchObject({ ok: true });
  });

  it("断る答えは番号も署名も要らず、断った後は引き換えも答えも断る", async () => {
    const w = await setup();
    const asked = await w.asked();
    const signed = w.key.confirm(await w.optionsFor(PHONE));
    expect(await w.refuse(asked)).toMatchObject({ ok: true, item: { state: "refused" } });
    expect(await w.redeem(asked)).toMatchObject(CODE_INVALID);
    expect(await w.send(asked.request_id, asked.number, signed)).toMatchObject(CODE_INVALID);
    expect(await w.list()).toMatchObject([{ state: "refused" }]);
    expect(w.isConfirmed(PC)).toBe(false);
  });

  it("答えの無い依頼は引き換えられない", async () => {
    const w = await setup();
    expect(await w.redeem(await w.asked())).toMatchObject(CODE_INVALID);
  });

  it("5 分を過ぎた依頼には答えられない", async () => {
    const w = await setup();
    const asked = await w.asked();
    const signed = w.key.confirm(await w.optionsFor(PHONE));
    w.now.ms += 5 * MINUTE;
    expect(await w.send(asked.request_id, asked.number, signed)).toMatchObject(CODE_INVALID);
    expect(await w.list()).toMatchObject([{ state: "expired" }]);
    expect(await w.list(PHONE)).toEqual([]);
  });

  it("期限の直前に答えても、答えた時から 1 分の間は引き換えられ、2 回目は断る", async () => {
    const w = await setup();
    const asked = await w.asked();
    w.now.ms += 5 * MINUTE - 1;
    expect(await w.answer(asked)).toMatchObject({ ok: true });
    w.now.ms += MINUTE - 1;
    expect(await w.redeem(asked)).toMatchObject({ ok: true });
    expect(await w.redeem(asked)).toMatchObject(CODE_INVALID);
  });

  it("答えた時から 1 分を過ぎ、依頼の期限も過ぎれば、引き換えられない", async () => {
    const w = await setup();
    const asked = await w.asked();
    w.now.ms += 5 * MINUTE - 1;
    await w.answer(asked);
    w.now.ms += MINUTE;
    expect(await w.redeem(asked)).toMatchObject(CODE_INVALID);
  });
});

describe("依頼が使えなくなるとき", () => {
  it.each([["同じサインイン", PC], ["ほかのサインイン", OTHER_PC]])("%sが新しい依頼を出すと、前の依頼は答えた後でも使えない", async (_name, who) => {
    const w = await setup();
    const first = await w.asked();
    await w.answer(first);
    const second = await w.asked(who);
    expect(await w.redeem(first)).toMatchObject(CODE_INVALID);
    expect(await w.answer(second)).toMatchObject({ ok: true });
    expect(await w.redeem(second, who)).toMatchObject({ ok: true });
  });

  it("ほかのサインインの依頼に替わると、前の依頼は、替わったと読める", async () => {
    const w = await setup();
    const first = await w.asked();
    await w.asked(OTHER_PC);
    expect((await w.list()).map(({ role, state }) => [role, state])).toEqual([["requester", "replaced"], ["answerer", undefined]]);
    expect(await w.send(first.request_id, first.number, w.key.confirm(await w.optionsFor(PHONE)))).toMatchObject(CODE_INVALID);
  });

  it("取り消した依頼には答えられず、引き換えられない。ほかのサインインからは取り消せない", async () => {
    const w = await setup();
    const asked = await w.asked();
    const signed = w.key.confirm(await w.optionsFor(PHONE));
    expect(await w.cancel(asked, PHONE)).toMatchObject(refusal(404, "not_found"));
    expect(await w.cancel(asked)).toMatchObject({ ok: true });
    expect(await w.send(asked.request_id, asked.number, signed)).toMatchObject(CODE_INVALID);
    expect(await w.redeem(asked)).toMatchObject(CODE_INVALID);
  });

  it("依頼を出したサインインがサインアウトすると、答えた後でも行が消え、引き換えられない", async () => {
    const w = await setup();
    const asked = await w.asked();
    await w.answer(asked);
    expect(await w.read(PC, "sessions.delete", {})).toMatchObject({ ok: true });
    expect(w.requestRow()).toBeUndefined();
    expect(await w.redeem(asked)).toMatchObject({ ok: false });
    expect(w.isConfirmed(PC)).toBe(false);
  });

  it("答えに使ったパスキーを消すと、引き換えられない", async () => {
    const w = await setup();
    const asked = await w.asked();
    await w.answer(asked);
    await w.confirmByPasskey(OTHER_PC);
    const { method_id } = ((await w.read(PC, "mfa_methods.list", {})).items[0] as { methods: { method_id: string }[] }).methods[0]!;
    expect(await w.read(OTHER_PC, "mfa_methods.delete", { method_id })).toMatchObject({ ok: true });
    expect(await w.redeem(asked)).toMatchObject(CODE_INVALID);
    expect(w.isConfirmed(PC)).toBe(false);
  });
});

describe("続けて通らない依頼", () => {
  /** 答えが無い・断った・番号が違った依頼を、順に出す */
  async function failed(w: World, times: number) {
    for (let n = 0; n < times; n += 1) {
      const asked = await w.asked();
      if (n % 3 === 1) await w.refuse(asked);
      if (n % 3 === 2) await w.send(asked.request_id, wrongOf(asked.number), w.key.confirm(await w.optionsFor(PHONE)));
    }
  }
  const lockedUntil = (ms: number) => ({ ...refusal(403, "code_locked"), locked_until: iso(ms) });

  it("5 回続くと 15 分は新しい依頼を断り、過ぎるとまた 5 回まで出せる", async () => {
    const w = await setup();
    await failed(w, 5);
    const noticed = w.notices().length;
    w.now.ms += 15 * MINUTE - 1;
    expect(await w.request()).toMatchObject(lockedUntil(T0 + 15 * MINUTE));
    expect(await w.request(OTHER_PC)).toMatchObject({ reason: "code_locked" });
    expect(w.notices()).toHaveLength(noticed);
    w.now.ms += 1;
    await failed(w, 5);
    expect(await w.request()).toMatchObject(lockedUntil(w.now.ms + 15 * MINUTE));
  });

  it("止まっている間もパスキーで通り、通るとまた出せる", async () => {
    const w = await setup();
    await failed(w, 5);
    expect(await w.confirmByPasskey()).toMatchObject({ ok: true });
    expect(w.phoneState()).toMatchObject({ failed_requests: 0, locked_until: null });
    await w.asked();
  });

  it("止まっている間も認証アプリで通り、通るとまた出せる", async () => {
    const w = await setup();
    await w.confirmByPasskey(OTHER_PC);
    const { item } = await w.call(OTHER_PC, "mfa_challenges.create", { purpose: "register_totp" });
    const secret = Secret.fromBase32(new URL(String(item["otpauth_uri"])).searchParams.get("secret")!);
    const codeAt = (timestamp: number) => new TOTP({ secret }).generate({ timestamp });
    expect(await w.call(OTHER_PC, "mfa_methods.create", { kind: "totp", challenge_id: item["challenge_id"], name: "認証アプリ", code: codeAt(w.now.ms) })).toMatchObject({ ok: true });
    await failed(w, 5);
    w.now.ms += MINUTE;
    expect(await w.call(PC, "mfa_confirmations.create", { kind: "totp", code: codeAt(w.now.ms) })).toMatchObject({ ok: true });
    await w.asked();
  });

  it("5 回目の依頼は作られて新しい依頼だけを止め、答えて引き換えると 0 に戻る", async () => {
    const w = await setup();
    await failed(w, 4);
    w.now.ms += MINUTE;
    const fifth = await w.asked();
    expect(await w.request()).toMatchObject(lockedUntil(w.now.ms + 15 * MINUTE));
    expect(await w.answer(fifth)).toMatchObject({ ok: true });
    expect(await w.redeem(fifth)).toMatchObject({ ok: true });
    expect(w.phoneState()).toMatchObject({ failed_requests: 0, locked_until: null });
    await failed(w, 4);
    await w.asked();
  });
});

describe("準備", () => {
  const ready = async (w: World) => (await w.read(PC, "mfa_methods.list", {})).items[0]?.["phone_ready"];

  it.each([
    ["スマートフォン", { device: "phone" }, true],
    ["タブレット", { device: "tablet" }, true],
    ["PC", { device: "pc" }, false],
    ["種類の無い通知先", {}, false],
    ["届かなくなったスマートフォン", { device: "phone", state: "invalid" }, false],
    ["Slack", { kind: "slack" }, false],
  ] as const)("パスキーがあり、通知先が%sだけのときの準備と依頼", async (_name, device, isReady) => {
    const w = await setup({ devices: [device] });
    expect(await ready(w)).toBe(isReady);
    expect(await w.request()).toMatchObject(isReady ? { ok: true } : refusal(409, "phone_not_ready"));
    expect(w.notices()).toHaveLength(isReady ? 1 : 0);
    expect(w.phoneState() !== undefined).toBe(isReady);
  });

  it("パスキーが無いか、前のホスト名で登録したものだけなら、準備ができていない", async () => {
    const w = await setup({ hasPasskey: false });
    expect(await ready(w)).toBe(false);
    expect(await w.request()).toMatchObject(refusal(409, "phone_not_ready"));

    const old = await setup();
    const method = old.table.rows("users").find(({ sk }) => String(sk).startsWith("MFA#"))!;
    old.table.seed("users", { ...method, credential: { ...(method["credential"] as object), host: "old.example.com" } });
    expect(await ready(old)).toBe(false);
    expect(await old.request()).toMatchObject(refusal(409, "phone_not_ready"));
  });
});

describe("依頼を読む・作る応答と通知", () => {
  it("番号は作った応答でだけ返り、送り直し・依頼を読む応答・通知・記録・ログには出ない", async () => {
    const w = await setup();
    const idempotency_key = uuid(0xabc);
    const create = () => w.call(PC, "mfa_phone_requests.create", { ...SUBJECT, idempotency_key }, false);
    const { item } = await create();
    expect(item).toEqual({ request_id: expect.stringMatching(/^mfp_/) as string, number: expect.stringMatching(/^\d{2}$/) as string, expires_at: iso(T0 + 5 * MINUTE) });
    expect(await create()).toMatchObject({ ok: true, item: { request_id: item["request_id"], number: null } });
    expect(await w.list()).toEqual([{ role: "requester", request_id: item["request_id"], state: "waiting", expires_at: iso(T0 + 5 * MINUTE) }]);
    const [shown] = await w.list(PHONE);
    expect(shown).toEqual({ role: "answerer", request_id: item["request_id"], ...SUBJECT, created_at: iso(T0), expires_at: iso(T0 + 5 * MINUTE), options_json: expect.any(String) as string });
    expect(JSON.parse(String(shown?.["options_json"]))).toMatchObject({ challenge: w.requestRow()?.["challenge"], rpId: "app.example.com", userVerification: "required", allowCredentials: [{ id: w.key.id }] });
    expect(await w.list(human(MEMBER))).toEqual([]);
    expect(w.notices()).toEqual([expect.objectContaining({ user_id: OWNER, target_id: OWNER })]);
    for (const rows of [w.notices(), w.table.rows("idempotency"), w.table.rows("audit")]) for (const row of rows) expect(row).not.toHaveProperty("number");
  });

  it.each([["OS", { os: "macOS です。番号は 42" }], ["ブラウザー", { browser: "本物の Chrome" }], ["操作", { operation: "secrets.list" }], ["シークレットの名前", { secret_name: "ACME_TOKEN" }]])("決めた一覧に無い%sの依頼を作らない", async (_name, over) => {
    const w = await setup();
    expect(await w.request(PC, over)).toMatchObject({ ok: false, status: 400 });
    expect([w.requestRow(), w.phoneState(), w.notices()]).toEqual([undefined, undefined, []]);
  });
});

describe("操作の記録", () => {
  it("依頼・答え・拒否・番号違い・止めたこと・引き換えが残り、番号・問い・署名は、記録・ログ・冪等の結果に残らない", async () => {
    const w = await setup();
    const hidden: string[] = [];
    const ask = async () => {
      const asked = await w.asked();
      hidden.push(String(w.requestRow()?.["challenge"]));
      return asked;
    };
    const signed = async () => {
      const response = w.key.confirm(await w.optionsFor(PHONE));
      hidden.push(...Object.values((JSON.parse(response) as { response: Record<string, string> }).response));
      return response;
    };
    await w.refuse(await ask());
    const wrong = await ask();
    await w.send(wrong.request_id, wrongOf(wrong.number), await signed());
    await ask();
    await ask();
    const last = await ask();
    await w.request();
    await w.send(last.request_id, last.number, await signed());
    await w.redeem(last);

    const method_id = expect.stringMatching(/^mfa_/) as string;
    // 項目の全体を比べる。番号を足すと落ちる
    const events = (operation: string) => w.audits(operation).flatMap(({ mfa }) => (mfa === undefined ? [] : [mfa]));
    const until = iso(T0 + 15 * MINUTE);
    expect(events("mfa_phone_requests.create")).toHaveLength(5);
    expect(events("mfa_phone_requests.create")).toEqual(expect.arrayContaining([{ event: "phone_requested", ...SUBJECT, locked_until: null }, { event: "phone_requested", ...SUBJECT, locked_until: until }]));
    expect(events("mfa_phone_answers.create")).toHaveLength(3);
    expect(events("mfa_phone_answers.create")).toEqual(expect.arrayContaining([{ event: "phone_refused", ...SUBJECT }, { event: "phone_wrong", ...SUBJECT }, { event: "phone_answered", ...SUBJECT, method_id }]));
    expect(events("mfa_confirmations.create")).toEqual([{ event: "confirmed", kind: "phone", method_id }]);
    expect(w.audits("mfa_phone_requests.create")).toContainEqual(expect.objectContaining({ result: { outcome: "rejected", status: 403, reasons: ["code_locked"] } }));

    const kept = JSON.stringify([w.table.rows("audit"), w.table.rows("idempotency")]) + w.lines.join("\n");
    for (const value of hidden) expect(kept).not.toContain(value);
  });
});

describe("AI からは通せない", () => {
  const DEVELOPER: Human = { ...PHONE, developer: { kind: "agent", sessionId: SES, connectionId: `bcn_${uuid(0xb1)}` } };
  const TAB = { ...(mission(OWNER) as object), isTab: true } as Principal;
  const MACHINE = { kind: "machine", userId: OWNER, machineId: `mch_${uuid(1)}` } as Principal;

  it.each([["委任", delegation(OWNER)], ["ミッションの証明", mission(OWNER)], ["マシン", MACHINE], ["つないだタブ", TAB], ["開発者モードのタブ", DEVELOPER]])("%sからは、依頼・読み・取り消し・答え・引き換えをすべて断り、行を変えない", async (_name, who) => {
    const w = await setup();
    const asked = await w.asked();
    const signed = w.key.confirm(await w.optionsFor(PHONE));
    const before = JSON.stringify([w.requestRow(), w.phoneState(), w.notices()]);
    const results = [
      await w.request(who),
      await w.read(who, "mfa_phone_requests.list", {}),
      await w.cancel(asked, who),
      await w.send(asked.request_id, asked.number, signed, who),
      await w.refuse(asked, who),
      await w.redeem(asked, who),
    ];
    for (const { ok, reason } of results) {
      expect(ok).not.toBe(true);
      expect(["human_only", "not_found", "scope_insufficient"]).toContain(reason);
    }
    expect(JSON.stringify([w.requestRow(), w.phoneState(), w.notices()])).toBe(before);
  });
});

describe("トグル", () => {
  it.each([
    ["mfa_phone が Off", { phone: false }],
    ["mfa_phone が On でも mfa が Off", { mfa: false }],
  ])("%sなら、依頼・読み・取り消し・答え・引き換えを断り、依頼と通知の行を書かない", async (_name, options) => {
    const w = await setup(options);
    const asked = { request_id: `mfp_${uuid(0xff)}`, number: "07" };
    for (const result of [await w.request(), await w.read(PC, "mfa_phone_requests.list", {}), await w.cancel(asked), await w.send(asked.request_id, asked.number, "{}"), await w.refuse(asked), await w.redeem(asked)]) expect(result).toMatchObject(FLAG_OFF);
    expect([w.requestRow(), w.phoneState(), w.notices()]).toEqual([undefined, undefined, []]);
  });

  it("mfa_phone の設定を変えていなくても、mfa が On なら使える", async () => {
    const w = await setup({ phone: null });
    expect((await w.read(PC, "mfa_methods.list", {})).items).toMatchObject([{ phone_ready: true }]);
    expect(await w.request()).toMatchObject({ ok: true });
  });

  it("mfa_phone が Off でも、パスキーでは通り、準備ができているとは返さない", async () => {
    const w = await setup({ phone: false });
    expect(await w.confirmByPasskey()).toMatchObject({ ok: true });
    expect((await w.read(PC, "mfa_methods.list", {})).items).toMatchObject([{ phone_ready: false }]);
  });

  it("答えの後に Off にすると、引き換えを断る", async () => {
    const w = await setup();
    const asked = await w.asked();
    await w.answer(asked);
    w.setFlag("mfa_phone", false);
    w.now.ms += MINUTE;
    expect(await w.redeem(asked)).toMatchObject(FLAG_OFF);
    expect(w.isConfirmed(PC)).toBe(false);
  });
});

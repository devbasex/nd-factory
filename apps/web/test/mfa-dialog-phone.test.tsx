import secretsListDoc from "@nd-factory/contracts/generated/dummy/secrets.list.json";
import { FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld, newWorld } from "../e2e/support/local-server.ts";
import { all, button, dialog, field, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, leaveApp, openWorld, receive, settle } from "./support/whole-app.tsx";

// 本人の確認のダイアログの「スマートフォンで確かめる」（docs/nd-factory/mfa-phone.md の「PC の側」「準備の案内」）。フロントの全体を描き、API とパスキーだけを偽物にする

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const USE = "スマートフォンで確認する";
const CREATE = "mfa_phone_requests.create";
const DELETE = "mfa_phone_requests.delete";
const LIST = "mfa_phone_requests.list";
const CONFIRM = "mfa_confirmations.create";
const BY_PHONE = "nd-mfa-by-phone";

type Row = Record<string, unknown>;
const SECRET: Row = { ...(secretsListDoc as { normal: { items: Row[] }[] }).normal[0]!.items[0]!, name: "NPM_TOKEN", has_value: true };
const SECRET_VALUE = "example-secret-value";
const KEY = { method_id: "mfa_01935b4e-7c2a-7d10-8f3e-00000000fa01", kind: "passkey", name: "iPhone", created_at: "2027-01-01T01:00:00.000Z", last_used_at: null, usable: true };
const APP = { ...KEY, method_id: "mfa_01935b4e-7c2a-7d10-8f3e-00000000fa02", kind: "totp", name: "認証アプリ" };
// ダミーの mode の時計（2026-01-02T03:04:05Z で止まっている）から 4 分 52 秒後
const EXPIRES = "2026-01-02T03:08:57.000Z";
const LATER = "2099-01-05T05:22:00.000Z";
const idOf = (n: number) => `mfp_01935b4e-7c2a-7d10-8f3e-00000000fa2${n}`;
const numberOf = (n: number) => `${n}7`;
const failed = (status: number, reason: string, more: Row = {}) => ({ ok: false, status, reason, ...more });
const done = (item: Row) => ({ ok: true, item });

// mfa だけを On にした環境。mfa_phone の設定は変えず、定義の既定値のままにする（段の判定は packages/core/test/feature-flags.test.ts）
const ONLY_MFA = { mfa: true, mfa_phone: FEATURE_FLAGS.mfa_phone.defaultValue };

/** 依頼を持つ API の代わり。決まりは docs/nd-factory/mfa-phone.md の「依頼の決まり」に合わせる */
class FakeApi {
  isReady = true;
  isConfirmed = false;
  methods: Row[] = [KEY, APP];
  /** 依頼を出したサインインの、今の依頼 */
  request: { request_id: string; state: string } | null = null;
  count = 0;
  next: Record<string, unknown[]> = {};
  readonly world: LocalWorld;

  constructor(flags: Record<string, boolean> = ONLY_MFA) {
    const answer = (name: string, reply: (item: Row) => unknown) => [name, (item: Row) => this.next[name]?.shift() ?? reply(item)] as const;
    this.world = newWorld({
      replies: {
        "feature_flags.get": done({ flags: Object.entries(flags).map(([name, isOn]) => ({ name, on: isOn })) }),
        "secrets.list": listOf([SECRET]),
        ...Object.fromEntries([
          answer("secret_values.get", () => (this.isConfirmed ? done({ secret_id: SECRET["secret_id"], value: SECRET_VALUE, version: 1 }) : failed(403, "step_up_required"))),
          answer("mfa_methods.list", () => listOf([{ methods: this.methods, recovery_codes_left: 8, confirmed_until: null, recent_changes: [], phone_ready: this.isReady }])),
          answer("mfa_challenges.create", () => done({ kind: "passkey", challenge_id: "mfc_01935b4e-7c2a-7d10-8f3e-00000000fa11", expires_at: LATER, options_json: JSON.stringify({ challenge: "RVhBTVBMRQ" }) })),
          answer(CREATE, () => {
            this.count += 1;
            this.request = { request_id: idOf(this.count), state: "waiting" };
            return done({ request_id: this.request.request_id, number: numberOf(this.count), expires_at: EXPIRES });
          }),
          answer(LIST, () => listOf(this.request === null ? [] : [{ role: "requester", ...this.request, expires_at: LATER }])),
          answer(DELETE, ({ request_id }) => {
            if (this.request?.request_id !== request_id) return failed(404, "not_found");
            this.request = null;
            return done({ request_id });
          }),
          answer(CONFIRM, ({ kind, request_id }) => {
            if (kind === "phone" && (this.request?.request_id !== request_id || this.request?.state !== "answered")) return failed(403, "code_invalid");
            this.isConfirmed = true;
            return done({ confirmed_until: LATER });
          }),
        ]),
      },
    });
  }
  sent(name: string): Row[] {
    return this.world.calls.filter((call) => call.name === name).map((call) => call.item);
  }
  /** スマートフォンで答える */
  answers(state: string) {
    this.request = { ...this.request!, state };
  }
}

const getPasskey = vi.fn<(options: unknown) => Promise<unknown>>();
const bytes = new Uint8Array([1, 2, 3]).buffer;
const SIGNED = { id: "AQID", rawId: bytes, type: "public-key", response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes, userHandle: null }, getClientExtensionResults: () => ({}) };

const useDevice = (userAgent: string) => vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
const view = () => all(".nd-mfa[data-view]")[0]?.dataset["view"] ?? null;
const shows = (kind: string) => settle(() => expect(view()).toBe(kind));
const press = (name: string) => on(() => button(name, dialog())).click();
const buttons = () => all("button", dialog()).map(textOf);
const openSecret = async (api: FakeApi) => {
  await openWorld("/me?item=secrets", api.world);
  await on(() => one(`[data-open="${String(SECRET["secret_id"])}"]`)).click();
};
/** シークレットの値を見るボタンを押す */
const reveal = () => on(() => one('[data-part="value-eye"]')).click();
const valueShown = () => settle(() => expect(textOf(document.body)).toContain(SECRET_VALUE));
const valueHidden = () => expect(textOf(document.body)).not.toContain(SECRET_VALUE);
/** 重要な操作をして、選んで依頼を送る */
const ask = async (api: FakeApi) => {
  await openSecret(api);
  await reveal();
  await press(USE);
  await shows("phoneWait");
};
const sendCode = async () => {
  await on(() => field("認証アプリに出ている 6 桁のコード", dialog())).fill("123456");
  await press("確認する");
};

vi.setConfig({ testTimeout: 40_000 });
beforeEach(() => {
  useDevice(MAC);
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { get: getPasskey }, configurable: true });
  // PC のパスキーは、答えるまで待ち続ける
  getPasskey.mockReset().mockReturnValue(new Promise(() => {}));
});
afterEach(async () => {
  await closeApp();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "credentials");
});
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  await import("../src/screens/mfa-dialog.tsx");
  await openWorld("/me?item=mfa", new FakeApi().world);
  await until(() => void one('[data-part="mfa"]'), 50_000);
  await closeApp();
}, 60_000);

describe("依頼を送って、答えを待つ", () => {
  it("初めは選ぶまで送らない。選ぶと番号と残りの時間とほかの方法が出て、答えると元の操作が 1 回だけ進む", async () => {
    const api = new FakeApi();
    await openSecret(api);
    await reveal();
    await shows("passkey");
    expect(api.sent(CREATE)).toEqual([]);

    await press(USE);
    await shows("phoneWait");
    expect(api.sent(CREATE)).toEqual([expect.objectContaining({ operation: "secret_values.get", os: "macos", browser: "Chrome" })]);
    expect(one('[role="img"]', dialog()).getAttribute("aria-label")).toBe("番号 1 7");
    expect(textOf(one('[data-part="phone-left"]', dialog()))).toBe("残り 4:52");
    expect(buttons()).toEqual(expect.arrayContaining(["パスキーを使う", "認証アプリのコードを使う", "キャンセル"]));
    valueHidden();

    api.answers("answered");
    // 何もしなくても、間隔ごとの読み直しで気付く
    await valueShown();
    noDialog();
    expect(api.sent(CONFIRM)).toEqual([expect.objectContaining({ kind: "phone", request_id: idOf(1) })]);
    expect(api.sent("secret_values.get")).toHaveLength(2);
    expect(api.sent(DELETE)).toEqual([]);
  });

  it("前回この方法で通ったブラウザーでは、開いた時点で送り、パスキーを呼び出さない。ほかの方法で通ると、次は選ぶまで送らない", async () => {
    const api = new FakeApi();
    await ask(api);
    api.answers("answered");
    await receive();
    await valueShown();
    await leaveApp();

    getPasskey.mockClear();
    const second = new FakeApi();
    await openSecret(second);
    await reveal();
    await shows("phoneWait");
    expect(getPasskey).not.toHaveBeenCalled();
    second.answers("answered");
    await receive();
    await valueShown();
    await leaveApp();

    const third = new FakeApi();
    await openSecret(third);
    await reveal();
    await shows("phoneWait");
    await press("認証アプリのコードを使う");
    await sendCode();
    await valueShown();
    await leaveApp();

    const fourth = new FakeApi();
    await openSecret(fourth);
    await reveal();
    await shows("passkey");
    expect(fourth.sent(CREATE)).toEqual([]);
  });

  it("重なった読み直しが 2 つとも「答えた」を受けても、引き換えは 1 回だけ", async () => {
    const api = new FakeApi();
    await ask(api);
    api.answers("answered");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await valueShown();
    expect(api.sent(CONFIRM)).toHaveLength(1);
  });

  it("引き換えの結果を受け取れなければ、依頼を取り消さず、同じ冪等キーで送り直せる", async () => {
    const api = new FakeApi();
    api.next[CONFIRM] = [failed(503, "unavailable")];
    await ask(api);
    api.answers("answered");
    await receive();
    await shows("failed");
    await press("もう一度");
    await valueShown();
    const [first, second] = api.sent(CONFIRM);
    expect(second).toEqual(first);
    expect(api.sent(DELETE)).toEqual([]);
  });
});

describe("依頼が通らなかったとき", () => {
  it.each([
    ["refused", "スマートフォンで断られました"],
    ["wrong", "番号が違いました"],
    ["expired", "時間が過ぎました"],
    ["replaced", "新しい依頼に替わりました"],
  ])("%s は「%s」と出し、操作を進めない", async (state, title) => {
    const api = new FakeApi();
    await ask(api);
    api.answers(state);
    await receive();
    await shows("phoneEnded");
    expect(textOf(dialog())).toContain(title);
    valueHidden();
    expect(api.sent(CONFIRM)).toEqual([]);
    expect(api.sent("secret_values.get")).toHaveLength(1);
  });

  it("番号が違ったときは、新しい番号で出し直して通せる", async () => {
    const api = new FakeApi();
    await ask(api);
    api.answers("wrong");
    await receive();
    await press("新しい番号で送る");
    await shows("phoneWait");
    expect(textOf(one('[role="img"]', dialog()))).toBe(numberOf(2));
    api.answers("answered");
    await receive();
    await valueShown();
  });

  it("依頼の行がもう無ければ、使えなくなったことを出す", async () => {
    const api = new FakeApi();
    await ask(api);
    api.request = null;
    await receive();
    await settle(() => expect(textOf(dialog())).toContain("依頼が使えなくなりました"));
  });

  it("送った結果を受け取れなければ、出し直せる", async () => {
    const api = new FakeApi();
    api.next[CREATE] = [failed(503, "unavailable")];
    await openSecret(api);
    await reveal();
    await press(USE);
    await settle(() => expect(textOf(dialog())).toContain("依頼を送れませんでした"));
    await press("新しい依頼を送る");
    await shows("phoneWait");
  });

  it("続けて通らず止まっている間は、また送れる時刻を出し、ほかの方法で答えられる", async () => {
    const api = new FakeApi();
    api.next[CREATE] = [failed(403, "code_locked", { locked_until: "2027-01-02T05:32:00.000Z" })];
    await openSecret(api);
    await reveal();
    await press(USE);
    await shows("phoneLimited");
    expect(textOf(dialog())).toContain("スマートフォンへは、今は送れません");
    expect(textOf(dialog())).toMatch(/2027\/01\/02.* まで送れません/);
    expect(buttons()).toContain("認証アプリのコードを使う");
    getPasskey.mockResolvedValue(SIGNED);
    await press("パスキーを使う");
    await valueShown();
  });
});

describe("待っている間に、ほかの方法に替えるか、やめる", () => {
  it.each(["パスキーを使う", "認証アプリのコードを使う"])("「%s」に替えると依頼を取り消し、通ると元の操作が進む", async (name) => {
    const api = new FakeApi();
    // 取り消しを送れなくても、切り替えは止めない
    if (name === "パスキーを使う") api.next[DELETE] = [failed(503, "unavailable")];
    await ask(api);
    getPasskey.mockResolvedValue(SIGNED);
    await press(name);
    if (name !== "パスキーを使う") await sendCode();
    await valueShown();
    expect(api.sent(DELETE)).toEqual([{ request_id: idOf(1) }]);
    expect(api.sent(CONFIRM)).toHaveLength(1);
  });

  it("キャンセルすると依頼を取り消し、後から答えても操作は進まない", async () => {
    const api = new FakeApi();
    await ask(api);
    await press("キャンセル");
    await settle(noDialog);
    await settle(() => expect(api.request).toBeNull());
    expect(api.sent(DELETE)).toEqual([{ request_id: idOf(1) }]);
    valueHidden();
    expect(api.sent("secret_values.get")).toHaveLength(1);
  });

  it("依頼を送っている間に替えても、後から届いた依頼を取り消す", async () => {
    const api = new FakeApi();
    let deliver: (reply: unknown) => void = () => {};
    api.next[CREATE] = [new Promise((resolve) => (deliver = resolve))];
    await openSecret(api);
    await reveal();
    await press(USE);
    await shows("phoneSending");
    await press("認証アプリのコードを使う");
    await shows("code");
    await act(async () => deliver(done({ request_id: idOf(9), number: "47", expires_at: LATER })));
    await settle(() => expect(api.sent(DELETE)).toEqual([{ request_id: idOf(9) }]));
    expect(view()).toBe("code");
  });
});

describe("この方法を出さないとき", () => {
  it("トグルが Off なら、準備の案内も出さず、今までどおりパスキーで答えられる", async () => {
    window.localStorage.setItem(BY_PHONE, "true");
    const api = new FakeApi({ mfa: true, mfa_phone: false });
    await openSecret(api);
    await reveal();
    await shows("passkey");
    expect(buttons()).not.toContain(USE);
    expect(all('[data-part="phone-prepare"]')).toEqual([]);
    await press("認証アプリのコードを使う");
    expect(buttons()).not.toContain(USE);
    await sendCode();
    await valueShown();
    expect(api.sent(CREATE)).toEqual([]);
  });

  it.each([
    ["スマートフォン", IPHONE],
    ["タブレット", IPAD],
  ])("%s では出さず、その端末のパスキーで答えられる", async (_device, userAgent) => {
    useDevice(userAgent);
    window.localStorage.setItem(BY_PHONE, "true");
    const api = new FakeApi();
    getPasskey.mockRejectedValueOnce(new DOMException("closed", "NotAllowedError")).mockResolvedValue(SIGNED);
    await openSecret(api);
    await reveal();
    await settle(() => expect(buttons()).toContain("もう一度パスキーを呼び出す"));
    expect(buttons()).not.toContain(USE);
    expect(all('[data-part="phone-prepare"]')).toEqual([]);
    await press("もう一度パスキーを呼び出す");
    await valueShown();
    expect(api.sent(CREATE)).toEqual([]);
  });

  it.each([
    ["通知先が無い", [KEY, APP], "passkey"],
    ["今のホスト名で使えるパスキーが無い", [{ ...KEY, usable: false }, APP], "code"],
  ])("%s人には、ほかの方法の下に準備の手順を出す", async (_why, methods, kind) => {
    window.localStorage.setItem(BY_PHONE, "true");
    const api = new FakeApi();
    api.isReady = false;
    api.methods = methods;
    await openSecret(api);
    await reveal();
    await shows(kind);
    expect(buttons()).not.toContain(USE);
    const prepare = one('[data-part="phone-prepare"]', dialog());
    expect(one(".nd-mfa", dialog()).lastElementChild).toBe(prepare);
    expect(textOf(one("summary", prepare))).toBe("準備の手順を見る");
    expect(all("section", prepare).map(textOf)).toEqual([expect.stringMatching(/iPhone・iPad.*ホーム画面に追加.*通知.*パスキー/), expect.stringMatching(/Android(?!.*ホーム画面).*通知.*パスキー/)]);
    expect(api.sent(CREATE)).toEqual([]);
  });

  it("送る前に準備が足りなくなっていれば、ほかの方法に戻して、準備の手順を出す", async () => {
    const api = new FakeApi();
    api.next[CREATE] = [failed(409, "phone_not_ready")];
    await openSecret(api);
    await reveal();
    await press(USE);
    await settle(() => void one('[data-part="phone-prepare"]', dialog()));
    expect(view()).toBe("passkey");
  });

  // NOTE: 現状固定（#4277 のリファクタリングの前に、依頼を断られた後に移る表示を固定する）。根拠は仕様でなく今の出力
  it.each([
    ["feature_disabled", "passkey"],
    ["browser_connected", "connected"],
    ["phone_request_unknown", "phoneEnded"],
  ])("依頼が %s で断られたら、%s の表示へ移る（現状固定）", async (reason, kind) => {
    const api = new FakeApi();
    api.next[CREATE] = [failed(403, reason)];
    await openSecret(api);
    await reveal();
    await press(USE);
    await shows(kind);
    expect(all('[data-part="phone-prepare"]', dialog())).toEqual([]);
    expect([api.sent(CREATE).length, api.sent(DELETE).length, api.sent(CONFIRM).length]).toEqual([1, 0, 0]);
  });
});

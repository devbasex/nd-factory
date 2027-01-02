import secretsListDoc from "@nd-factory/contracts/generated/dummy/secrets.list.json";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld, newWorld } from "../e2e/support/local-server.ts";
import { OPERATION_CLASSES } from "../src/offline/operation-classes.ts";
import { type Locale, saveLocale } from "../src/i18n/locales.ts";
import { createTranslator } from "../src/i18n/translate.ts";
import { announceWritten } from "../src/screens/shared/stale-reads.ts";
import { all, button, dialog, field, link, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, isKept, openWorld, settle } from "./support/whole-app.tsx";

// 本人の確認・登録・登録し直しのダイアログと、設定の「多要素認証」（docs/nd-factory/mfa.md の「フロント」）。フロントの全体を描き、API とパスキーだけを偽物にする

const chrome = vi.hoisted(() => ({ isHere: false, cut: vi.fn() }));
vi.mock("../src/screens/local/browser-link.ts", async (load) => ({
  ...(await load<object>()),
  useBrowserLink: () => (chrome.isHere ? {} : null),
  disconnectBrowser: chrome.cut,
}));

type Row = Record<string, unknown>;
type Method = { method_id: string; kind: "passkey" | "totp"; name: string; created_at: string; last_used_at: string | null; usable: boolean };

const SECRET: Row = { ...(secretsListDoc as { normal: { items: Row[] }[] }).normal[0]!.items[0]!, name: "NPM_TOKEN", has_value: true };
const SECRET_VALUE = "example-secret-value";
const KEY: Method = { method_id: "mfa_01935b4e-7c2a-7d10-8f3e-00000000fa01", kind: "passkey", name: "仕事の Mac", created_at: "2027-01-01T01:00:00.000Z", last_used_at: "2027-01-02T00:12:00.000Z", usable: true };
const APP: Method = { method_id: "mfa_01935b4e-7c2a-7d10-8f3e-00000000fa02", kind: "totp", name: "個人のスマートフォン", created_at: "2027-01-01T02:00:00.000Z", last_used_at: null, usable: true };
const OLD_KEY: Method = { ...KEY, usable: false };
const CHALLENGE = "mfc_01935b4e-7c2a-7d10-8f3e-00000000fa11";
const LATER = "2099-01-05T05:22:00.000Z";
const CODES = Array.from({ length: 10 }, (_, n) => `EXAMPLECODE${String(n).padStart(5, "0")}`);
const RECOVERY = "EXAMPLECODE99999";
const GOOD = "123456";
const BAD = "000000";

const failed = (status: number, reason: string, more: Row = {}) => ({ ok: false, status, reason, ...more });
const done = (item: Row) => ({ ok: true, item });

/** 追加認証を判定する API の代わり。決まりは docs/nd-factory/mfa.md の「API」に合わせる */
class FakeApi {
  methods: Method[];
  left = 8;
  isConfirmed = false;
  isConnected = false;
  isRedoing = false;
  /** 決めた回の結果を、操作の名前ごとに差し替える */
  next: Record<string, unknown[]> = {};
  readonly world: LocalWorld;

  constructor(methods: Method[], flags: Record<string, boolean> = { mfa: true }) {
    this.methods = methods;
    const answer = (name: string, reply: (item: Row) => unknown) => [name, (item: Row) => this.next[name]?.shift() ?? reply(item)] as const;
    this.world = newWorld({
      replies: {
        "feature_flags.get": done({ flags: Object.entries(flags).map(([name, isOn]) => ({ name, on: isOn })) }),
        "secrets.list": listOf([SECRET]),
        ...Object.fromEntries([
          answer("secret_values.get", () => this.critical() ?? done({ secret_id: SECRET["secret_id"], value: SECRET_VALUE, version: 1 })),
          answer("mfa_methods.list", () => listOf([{ methods: this.methods, recovery_codes_left: this.left, confirmed_until: this.isConfirmed ? LATER : null, recent_changes: [], phone_ready: false }])),
          answer("mfa_challenges.create", ({ purpose }) => this.challenge(String(purpose))),
          answer("mfa_confirmations.create", (item) => this.confirm(item)),
          answer("mfa_methods.create", (item) => this.register(item)),
          answer("mfa_methods.update", ({ method_id, name }) => {
            this.methods = this.methods.map((m) => (m.method_id === method_id ? { ...m, name: String(name) } : m));
            return done({ ...this.methods.find((m) => m.method_id === method_id)! });
          }),
          answer("mfa_methods.delete", ({ method_id }) => {
            const refused = this.critical();
            if (refused === null) this.methods = this.methods.filter((m) => m.method_id !== method_id);
            return refused ?? done({ method_id });
          }),
          answer("mfa_recovery_codes.create", () => {
            const refused = this.critical();
            if (refused === null) this.left = 10;
            return refused ?? done({ recovery_codes: CODES });
          }),
          answer("mfa_recoveries.create", ({ code }) => {
            if (code !== RECOVERY) return failed(403, "code_invalid");
            this.isRedoing = true;
            return done({ expires_at: LATER });
          }),
        ]),
      },
    });
  }
  private critical() {
    if (this.isConnected) return failed(403, "browser_connected");
    if (this.methods.length === 0) return failed(403, "mfa_not_registered");
    return this.isConfirmed ? null : failed(403, "step_up_required");
  }
  private challenge(purpose: string) {
    if (this.isConnected) return failed(403, "browser_connected");
    if (purpose !== "confirm_passkey" && this.methods.length > 0 && !this.isRedoing && !this.isConfirmed) return failed(403, "step_up_required");
    if (purpose === "register_totp") return done({ kind: "totp", challenge_id: CHALLENGE, expires_at: LATER, otpauth_uri: "otpauth://totp/nd-factory?secret=EXAMPLEKEY234567&issuer=nd-factory" });
    const options = { challenge: "RVhBTVBMRQ", rp: { name: "nd-factory", id: "localhost" }, user: { id: "AQID", name: "example", displayName: "example" }, pubKeyCredParams: [] };
    return done({ kind: "passkey", challenge_id: CHALLENGE, expires_at: LATER, options_json: JSON.stringify(options) });
  }
  private confirm({ kind, code }: Row) {
    if (kind === "totp" && code !== GOOD) return failed(403, "code_invalid");
    this.isConfirmed = true;
    return done({ confirmed_until: LATER });
  }
  private register({ kind, name, code }: Row) {
    if (kind === "totp" && code !== GOOD) return failed(403, "code_invalid");
    const isFresh = this.isRedoing || this.methods.length === 0;
    const added = { ...(kind === "totp" ? APP : KEY), method_id: `mfa_01935b4e-7c2a-7d10-8f3e-00000000fb0${this.methods.length}`, name: String(name), last_used_at: null };
    this.methods = this.isRedoing ? [added] : [...this.methods, added];
    this.isConfirmed = true;
    this.isRedoing = false;
    return done({ ...added, recovery_codes: isFresh ? CODES : null });
  }
  sent(name: string): Row[] {
    return this.world.calls.filter((call) => call.name === name).map((call) => call.item);
  }
}

const getPasskey = vi.fn<(options: unknown) => Promise<unknown>>();
const makePasskey = vi.fn<(options: unknown) => Promise<unknown>>();
const copied = vi.fn(async (_text: string) => {});
const bytes = new Uint8Array([1, 2, 3]).buffer;
const SIGNED = { id: "AQID", rawId: bytes, type: "public-key", response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes, userHandle: null }, getClientExtensionResults: () => ({}) };
const MADE = { id: "AQID", rawId: bytes, type: "public-key", response: { attestationObject: bytes, clientDataJSON: bytes }, getClientExtensionResults: () => ({}) };

const goOnline = (isOnline: boolean) =>
  act(async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(isOnline);
    window.dispatchEvent(new Event(isOnline ? "online" : "offline"));
  });
const view = () => all(".nd-mfa[data-view]")[0]?.dataset["view"] ?? null;
const shows = (kind: string) => settle(() => expect(view()).toBe(kind));
const press = (name: string | RegExp) => on(() => button(name, dialog())).click();
const enter = async (name: string, text: string, action: string) => {
  await on(() => field(name, dialog())).fill(text);
  await press(action);
};
const enterCode = (code: string) => enter("認証アプリに出ている 6 桁のコード", code, "確認する");
/** 保存して続けるまで、受け取ったコードの表示を進める */
const saveCodes = async () => {
  await shows("codes");
  await press("コピー");
  await press("続ける");
};

const PANEL = '[data-part="mfa"]';
const panel = () => one(PANEL);
const rows = () => all(`${PANEL} [data-method]`);
const openSettings = async (api: FakeApi) => {
  await openWorld("/me?item=mfa", api.world);
  await settle(() => void panel());
};
const openSecret = async (api: FakeApi) => {
  await openWorld("/me?item=secrets", api.world);
  await on(() => one(`[data-open="${String(SECRET["secret_id"])}"]`)).click();
};
/** シークレットの値を見るボタンを押す */
const reveal = () => on(() => one('[data-part="value-eye"]')).click();
const valueShown = () => settle(() => expect(textOf(document.body)).toContain(SECRET_VALUE));
const valueHidden = () => expect(textOf(document.body)).not.toContain(SECRET_VALUE);

vi.setConfig({ testTimeout: 40_000 });
beforeEach(() => {
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { get: getPasskey, create: makePasskey }, configurable: true });
  Object.defineProperty(navigator, "clipboard", { value: { writeText: copied }, configurable: true });
  getPasskey.mockReset().mockResolvedValue(SIGNED);
  makePasskey.mockReset().mockResolvedValue(MADE);
  copied.mockClear();
  chrome.isHere = false;
  chrome.cut.mockReset();
});
afterEach(async () => {
  await closeApp();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "credentials");
  Reflect.deleteProperty(navigator, "clipboard");
});
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  await import("../src/screens/mfa-dialog.tsx");
  await openWorld("/me?item=mfa", new FakeApi([KEY]).world);
  await until(() => void panel(), 50_000);
  await closeApp();
}, 60_000);

describe("重要な操作が追加認証で断られたとき", () => {
  it("パスキーがあれば、押さずに端末の確かめが始まり、通ると値が出る", async () => {
    const api = new FakeApi([KEY, APP]);
    await openSecret(api);
    await reveal();
    await valueShown();
    noDialog();
    expect(getPasskey).toHaveBeenCalledOnce();
    expect(api.sent("secret_values.get")).toHaveLength(2);
  });

  it("6 桁のコードでも通り、やめると送り直さずに何も出さない", async () => {
    const api = new FakeApi([APP]);
    await openSecret(api);
    await reveal();
    await shows("code");
    await press("キャンセル");
    await settle(noDialog);
    valueHidden();
    expect(all('[data-part="value-note"]')).toEqual([]);
    expect(api.sent("secret_values.get")).toHaveLength(1);

    await reveal();
    await shows("code");
    await enterCode(GOOD);
    await valueShown();
    expect(api.sent("secret_values.get")).toHaveLength(3);
  });

  it("端末の確かめを閉じると、押して始め直せる。まだ送っていない問いを使うので、待たずに始まる", async () => {
    const api = new FakeApi([KEY]);
    getPasskey.mockRejectedValueOnce(new DOMException("closed", "NotAllowedError"));
    await openSecret(api);
    await reveal();
    await press("もう一度パスキーを呼び出す");
    await valueShown();
    expect(api.sent("mfa_challenges.create")).toHaveLength(1);
  });

  it("結果を受け取れなければ、同じ冪等キーのまま送り直せる", async () => {
    const api = new FakeApi([APP]);
    api.next["mfa_confirmations.create"] = [failed(503, "unavailable")];
    await openSecret(api);
    await reveal();
    await shows("code");
    await enterCode(GOOD);
    await shows("failed");
    await press("もう一度");
    await valueShown();
    const [first, second] = api.sent("mfa_confirmations.create");
    expect(second).toEqual(first);
  });

  it("コードが違うと、閉じずに次のコードを待つよう出し、止まると、また受け付ける時刻を出す", async () => {
    const api = new FakeApi([KEY, APP]);
    getPasskey.mockRejectedValue(new DOMException("closed", "NotAllowedError"));
    await openSecret(api);
    await reveal();
    await press("認証アプリのコードを使う");
    await enterCode(BAD);
    await settle(() => expect(textOf(dialog())).toContain("次のコードが出るのを待って"));
    const input = field("認証アプリに出ている 6 桁のコード", dialog()) as HTMLInputElement;
    expect([input.value, input.getAttribute("aria-invalid"), input.autocomplete]).toEqual(["", "true", "one-time-code"]);

    api.next["mfa_confirmations.create"] = [failed(403, "code_locked", { locked_until: "2027-01-02T05:32:00.000Z" })];
    await enterCode(BAD);
    await shows("locked");
    expect(textOf(dialog())).toMatch(/2027\/01\/02.* まで受け付けません/);
    getPasskey.mockReset().mockResolvedValue(SIGNED);
    await press("パスキーを使う");
    await valueShown();
  });

  it("また受け付ける時刻が無ければ、パスキーか控えのコードで通るまで受け付けないことを出す", async () => {
    const api = new FakeApi([APP]);
    api.next["mfa_confirmations.create"] = [failed(403, "code_locked", { locked_until: null })];
    await openSecret(api);
    await reveal();
    await shows("code");
    await enterCode(BAD);
    await shows("locked");
    expect(textOf(dialog())).toContain("パスキーか控えのコードで確認するまで");
    button("どの方法も使えない", dialog());
  });

  it("前の URL で登録したパスキーは選択肢に出ず、端末も呼び出さない", async () => {
    await openSecret(new FakeApi([OLD_KEY, APP]));
    await reveal();
    await shows("code");
    expect(all("button", dialog()).map(textOf)).not.toContain("パスキーを使う");
    expect(getPasskey).not.toHaveBeenCalled();
  });

  it("手元の Chrome を AI が使っている間は、切断すると続けられることを出し、切断すると続く", async () => {
    const api = new FakeApi([KEY]);
    api.isConnected = true;
    chrome.isHere = true;
    chrome.cut.mockImplementation(() => {
      api.isConnected = false;
      queueMicrotask(() => announceWritten("browser_connections.close"));
    });
    await openSecret(api);
    await reveal();
    await shows("connected");
    expect(textOf(dialog())).toContain("切断すると続けられます");
    await press("切断して続ける");
    await valueShown();
    expect(chrome.cut).toHaveBeenCalledExactlyOnceWith("page");
  });

  it("別のタブでつないでいれば、切断した後に、確かめ直して続けられる", async () => {
    const api = new FakeApi([KEY]);
    api.isConnected = true;
    await openSecret(api);
    await reveal();
    await shows("connected");
    api.isConnected = false;
    await press("切断したので続ける");
    await valueShown();
  });

  it("つながらなくなると、確かめられないことを出す", async () => {
    await openSecret(new FakeApi([APP]));
    await reveal();
    await shows("code");
    await goOnline(false);
    await shows("offline");
    expect(all("input", dialog())).toEqual([]);
  });
});

describe("方法を 1 つも登録していないとき", () => {
  it("パスキーを先に案内し、登録して控えのコードを受け取ると、元の操作が続く", async () => {
    const api = new FakeApi([]);
    await openSecret(api);
    await reveal();
    await shows("choose");
    expect(all("button", dialog()).map(textOf).slice(0, 2)).toEqual(["パスキーを登録する", "認証アプリを使う"]);
    await press("パスキーを登録する");
    await shows("codes");
    expect(all(".nd-mfa-codes li", dialog())).toHaveLength(10);
    expect(textOf(dialog())).toContain("両方を失うと、多要素認証を元に戻せず");
    expect(button("続ける", dialog()).matches(":disabled")).toBe(true);
    valueHidden();
    await saveCodes();
    await valueShown();
    expect(copied.mock.calls[0]?.[0]).toContain("EXAM-PLEC-ODE0-0000");
  });

  it("認証アプリは QR コードとキーを出し、違うコードでも同じ QR コードのまま入れ直せる", async () => {
    const api = new FakeApi([]);
    await openSecret(api);
    await reveal();
    await press("認証アプリを使う");
    await shows("app");
    expect(one("svg[role=img] path", dialog()).getAttribute("d")).toMatch(/^M2 2h1v1/);
    expect(textOf(one('[data-part="key"]', dialog()))).toBe("EXAM PLEK EY23 4567");
    expect(link("このスマートフォンのアプリで開く", dialog()).getAttribute("href")).toMatch(/^otpauth:/);
    await enter("2. アプリに出た 6 桁のコード", BAD, "登録する");
    await settle(() => expect(textOf(dialog())).toContain("次のコードが出るのを待って"));
    await enter("2. アプリに出た 6 桁のコード", GOOD, "登録する");
    await saveCodes();
    await valueShown();
    expect(api.sent("mfa_challenges.create")).toHaveLength(1);
  });

  it("保存せずに閉じると、元の操作は進まない", async () => {
    const api = new FakeApi([]);
    await openSecret(api);
    await reveal();
    await press("パスキーを登録する");
    await shows("codes");
    await press("閉じる");
    await settle(noDialog);
    valueHidden();
    expect(api.sent("secret_values.get")).toHaveLength(1);
  });

  it("登録の応答が切れて控えのコードを受け取れなければ、作り直して受け取れる", async () => {
    const api = new FakeApi([]);
    await openSecret(api);
    await reveal();
    await shows("choose");
    api.next["mfa_methods.create"] = [done({ ...KEY, recovery_codes: null })];
    api.methods = [];
    await press("パスキーを登録する");
    await shows("codesLost");
    api.methods = [KEY];
    api.isConfirmed = true;
    await press("控えのコードを再作成する");
    await saveCodes();
    await valueShown();
  });
});

describe("方法をすべて失ったとき", () => {
  it("控えのコードを入れて新しい方法を登録し直すと、元の操作が続く", async () => {
    const api = new FakeApi([APP]);
    await openSecret(api);
    await reveal();
    await press("どの方法も使えない");
    await enter("控えのコード", "exam-plec-ode0-0001", "次へ");
    await settle(() => expect(textOf(dialog())).toContain("控えのコードが違うか"));
    await enter("控えのコード", "exam-plec-ode9-9999", "次へ");
    await shows("choose");
    expect(textOf(dialog())).toMatch(/2099\/01\/05.* までに登録してください/);
    valueHidden();
    expect(api.sent("secret_values.get")).toHaveLength(1);
    await press("パスキーを登録する");
    await saveCodes();
    await valueShown();
    expect(api.methods.map(({ kind }) => kind)).toEqual(["passkey"]);
  });

  // 文は docs/nd-factory/mfa.md の「フロント」が決めている
  it.each<[Locale, string]>([
    ["ja", "登録し直せる時間が過ぎたか、ほかのブラウザーで登録が変わったか、PC の Chrome を接続したため、登録し直しは終わりました。もう一度、本人を確認してください。"],
    ["en", "Registering again has ended because the time has passed, your methods were changed in another browser, or Chrome on your PC was connected. Confirm it is you again."],
  ])("登録し直しの途中が終わった後に登録しようとすると、今の方法での確認に戻り、終わった理由になりうるものを並べて出す（%s）", async (locale, text) => {
    const t = createTranslator(locale);
    saveLocale(localStorage, locale);
    const api = new FakeApi([APP]);
    await openSecret(api);
    await reveal();
    await press(t("mfa.lost.open"));
    await enter(t("mfa.codes.title"), RECOVERY, t("mfa.lost.send"));
    await shows("choose");
    api.isRedoing = false;
    await press(t("mfa.add.passkey"));
    await shows("code");
    expect(textOf(dialog())).toContain(text);
    expect(api.methods).toEqual([APP]);
  });

  it("使える方法が前の URL のパスキーだけなら、控えのコードを求める", async () => {
    await openSecret(new FakeApi([OLD_KEY]));
    await reveal();
    await shows("lost");
  });
});

describe("設定の「多要素認証」", () => {
  it("方法の一覧に、種類と、最後に使った日時と、前の URL のもので使えないことを出す", async () => {
    await openSettings(new FakeApi([OLD_KEY, APP]));
    await settle(() => expect(rows()).toHaveLength(2));
    const [key, app] = rows().map(textOf);
    expect(key).toMatch(/仕事の Mac.*パスキー.*前の URL のもの。使えません.*最後に使った日時 2027\/01\/02/);
    expect(app).toMatch(/個人のスマートフォン.*認証アプリ.*まだ使っていません/);
    expect(app).not.toContain("使えません");
  });

  it("未登録なら、本人の確認なしに最初の方法を登録できる", async () => {
    const api = new FakeApi([]);
    await openSettings(api);
    await on(() => button("パスキーを登録する", panel())).click();
    await saveCodes();
    await settle(() => expect(rows()).toHaveLength(1));
    expect(api.sent("mfa_confirmations.create")).toEqual([]);
  });

  it("追加は本人を確認してから行い、名前は確認なしに変えられる", async () => {
    const api = new FakeApi([KEY]);
    await openSettings(api);
    await on(() => button("認証アプリを追加", panel())).click();
    await shows("app");
    expect(getPasskey).toHaveBeenCalledOnce();
    await enter("2. アプリに出た 6 桁のコード", GOOD, "登録する");
    await settle(() => expect(rows()).toHaveLength(2));
    noDialog();

    api.isConfirmed = false;
    await on(() => button("「仕事の Mac」の名前を変更", panel())).click();
    await enter("名前", "自宅の Mac", "保存する");
    await settle(() => expect(textOf(rows()[0])).toContain("自宅の Mac"));
    expect(getPasskey).toHaveBeenCalledOnce();
  });

  it("削除は、本人を確認すると同じ方法を送り直して消し、やめると消さない", async () => {
    const api = new FakeApi([KEY, APP]);
    await openSettings(api);
    getPasskey.mockRejectedValueOnce(new DOMException("closed", "NotAllowedError"));
    await on(() => button("「個人のスマートフォン」を削除", panel())).click();
    await shows("passkey");
    await press("キャンセル");
    await settle(noDialog);
    expect(rows()).toHaveLength(2);

    await on(() => button("「個人のスマートフォン」を削除", panel())).click();
    await settle(() => expect(rows()).toHaveLength(1));
    expect(api.sent("mfa_methods.delete")).toEqual(Array(3).fill({ method_id: APP.method_id }));
  });

  it("控えのコードの作り直しは、確認の後に同じ冪等キーで送り直し、新しい 10 個を受け取る", async () => {
    const api = new FakeApi([KEY]);
    api.left = 2;
    await openSettings(api);
    await settle(() => expect(textOf(one('[data-part="codes-left"]'))).toContain("残り 2 個"));
    await on(() => button("控えのコードを再作成する", panel())).click();
    await shows("codes");
    expect(all(".nd-mfa-codes li", dialog())).toHaveLength(10);
    await saveCodes();
    await settle(() => expect(textOf(one('[data-part="codes-left"]'))).toContain("残り 10 個"));
    const keys = api.sent("mfa_recovery_codes.create").map((item) => item["idempotency_key"]);
    expect(keys).toEqual([keys[0], keys[0]]);
  });

  it.each([
    [3, 1],
    [4, 0],
  ])("控えのコードの残りが %i 個なら、作り直しを促す文は %i 件", async (left, count) => {
    const api = new FakeApi([KEY]);
    api.left = left;
    await openSettings(api);
    await settle(() => void one('[data-part="codes-left"]'));
    const few = all('[data-part="few-codes"]').map(textOf);
    expect(few).toHaveLength(count);
    for (const text of few) expect(text).toMatch(/再作成してください.*両方を失うと、多要素認証を元に戻せず/);
  });

  it("つながらない間は、最後に受け取った一覧を出したまま、どの操作も押せない。設定を開き直しても出す", async () => {
    const api = new FakeApi([KEY]);
    await openSettings(api);
    await settle(() => expect(rows()).toHaveLength(1));
    // 設定を開き直せるよう、アカウントの写しが置かれるまで待つ
    await isKept("self");
    await goOnline(false);
    const check = () => {
      expect(rows()).toHaveLength(1);
      expect(textOf(panel())).toContain("登録と削除は、オンラインになってから行えます");
      const buttons = all("button", panel());
      expect(buttons.map(textOf)).toEqual(["名前を変更", "削除", "パスキーを追加", "認証アプリを追加", "控えのコードを再作成する"]);
      expect(buttons.every((b) => b.matches(":disabled"))).toBe(true);
    };
    await settle(check);
    await on(() => link("所有PC")).click();
    await settle(() => expect(all(PANEL)).toEqual([]));
    await act(async () => window.history.back());
    await settle(check);
  });

  it("トグル mfa が Off の間は、項目も操作も出さず、一覧も読まない", async () => {
    const api = new FakeApi([KEY], { mfa: false });
    await openWorld("/me?item=mfa", api.world);
    await settle(() => expect(textOf(document.body)).toContain("サインイン方法"));
    await settle(() => expect(api.sent("feature_flags.get")).not.toEqual([]));
    expect(textOf(document.body)).not.toContain("多要素認証");
    expect(api.sent("mfa_methods.list")).toEqual([]);
  });
});

describe("端末に残さないもの", () => {
  it("コード・控えのコード・確認済みの期限を、端末のどこにも書かない", async () => {
    // 端末のデータは暗号化して置くので、暗号化する前の文で確かめる
    const written: string[] = [];
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
    vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (algorithm, key, data) => {
      written.push(new TextDecoder().decode(data as ArrayBuffer));
      return encrypt(algorithm, key, data);
    });
    const api = new FakeApi([APP]);
    await openSettings(api);
    await on(() => button("控えのコードを再作成する", panel())).click();
    await shows("code");
    await press("どの方法も使えない");
    await enter("控えのコード", RECOVERY, "次へ");
    await press("認証アプリを使う");
    await enter("2. アプリに出た 6 桁のコード", GOOD, "登録する");
    await saveCodes();
    await settle(() => expect(rows()).toHaveLength(1));
    expect(written.length).toBeGreaterThan(0);
    const kept = [...written, JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })].join("\n");
    for (const secret of [GOOD, RECOVERY, CODES[0]!, "EXAM-PLEC", "EXAMPLEKEY", "confirmed_until"]) expect(kept).not.toContain(secret);
  });

  it("どの書く操作も、つながらないときに後で送る列へ入れない", () => {
    const classes = Object.entries(OPERATION_CLASSES).filter(([name]) => name.startsWith("mfa_"));
    expect(classes.length).toBeGreaterThan(0);
    for (const [name, { class: kind }] of classes) expect(kind, name).toBe("online");
  });
});

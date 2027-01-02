import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld, newWorld } from "../e2e/support/local-server.ts";
import { all, button, field, on, one, textOf } from "./support/app-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, receive, settle } from "./support/whole-app.tsx";

// スマートフォンの確かめのページ（docs/nd-factory/mfa-phone.md の「スマートフォンの側」）。フロントの全体を描き、API とパスキーだけを偽物にする

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Version/26.0 Mobile/15E148 Safari/604.1";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36";
const PRESSED = "/?mfa=phone";
const LIST = "mfa_phone_requests.list";
const ANSWER = "mfa_phone_answers.create";
const ID = "mfp_01935b4e-7c2a-7d10-8f3e-00000000fa21";
const REQUEST = { role: "answerer", request_id: ID, operation: "mfa_methods.delete", os: "windows", browser: "Chrome", created_at: "2027-01-05T05:17:00.000Z", expires_at: "2099-01-05T05:22:00.000Z", options_json: JSON.stringify({ challenge: "RVhBTVBMRQ" }) };
const INVALID = { ok: false, status: 403, reason: "code_invalid" };
const BROKEN = { ok: false, status: 500, reason: "internal_error" };

function worldOf(rows: readonly object[], flags: Record<string, boolean> = { mfa: true, mfa_phone: true }): LocalWorld {
  return newWorld({
    replies: {
      "feature_flags.get": { ok: true, item: { flags: Object.entries(flags).map(([name, isOn]) => ({ name, on: isOn })) } },
      [LIST]: listOf([...rows]),
      [ANSWER]: ({ kind }: { kind: string }) => ({ ok: true, item: { request_id: ID, state: kind === "approve" ? "answered" : "refused" } }),
    },
  });
}

let worker: EventTarget;
const closed = vi.fn();
const getPasskey = vi.fn<(options: unknown) => Promise<unknown>>();
const bytes = new Uint8Array([1, 2, 3]).buffer;
const SIGNED = { id: "AQID", rawId: bytes, type: "public-key", authenticatorAttachment: "platform", response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes, userHandle: null }, getClientExtensionResults: () => ({}) };

const tell = (data: object) => act(async () => void worker.dispatchEvent(Object.assign(new Event("message"), { data, ports: [] })));
/** 開いているページで、Service Worker が、押した通知の指す所を開くよう頼む */
const pressNotice = () => tell({ type: "notice-open", url: `${window.location.origin}${PRESSED}` });
/** 開いている間に通知が届く */
const noticeArrives = () => tell({ type: "notice-listed", tag: "mfa-request" });
const goOnline = (isOnline: boolean) =>
  act(async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(isOnline);
    window.dispatchEvent(new Event(isOnline ? "online" : "offline"));
  });

const PAGE = ".nd-phone-check";
const view = () => all(PAGE)[0]?.dataset["view"] ?? null;
const shows = (kind: string | null) => settle(() => expect(view()).toBe(kind));
const pageText = () => textOf(one(PAGE).closest("dialog"));
const press = (name: string) => on(() => button(name, one(PAGE).closest("dialog")!)).click();
const callsOf = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name);
/** 読み終えるまで待つ。読まないことを確かめるテストは、トグルを読み、ページを描き終えるまで待つ */
const isDrawn = (world: LocalWorld) =>
  settle(() => {
    expect(callsOf(world, "feature_flags.get")).not.toEqual([]);
    expect(all("main")).not.toEqual([]);
  });

vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(IPHONE);
  vi.stubGlobal("PublicKeyCredential", class {});
  Object.defineProperty(navigator, "credentials", { value: { get: getPasskey }, configurable: true });
  getPasskey.mockReset().mockResolvedValue(SIGNED);
  closed.mockReset();
  worker = new EventTarget();
  const registration = { getNotifications: async ({ tag }: { tag: string }) => (tag === "mfa-request" ? [{ close: closed }] : []) };
  Object.defineProperty(navigator, "serviceWorker", { value: Object.assign(worker, { getRegistration: async () => registration, ready: Promise.resolve({ active: null }) }), configurable: true });
});
afterEach(async () => {
  await closeApp();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "credentials");
  Reflect.deleteProperty(navigator, "serviceWorker");
});
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  await openWorld("/", worldOf([]));
  await until(() => void one("main"), 50_000);
  await closeApp();
}, 60_000);

describe("確かめのページが出るきっかけ", () => {
  it("PWA を開いたときと前に出したときに、答えていない依頼があれば、番号を入れるページが出る", async () => {
    await openWorld("/", worldOf([REQUEST]));
    await shows("enter");
    await closeApp();

    const world = worldOf([]);
    await openWorld("/", world);
    await settle(() => expect(callsOf(world, LIST)).not.toEqual([]));
    world.replies[LIST] = listOf([REQUEST]);
    await receive();
    await shows("enter");
  });

  it("通知を押さずに前に出したときは、答えていない依頼が無ければ出ない", async () => {
    const world = worldOf([{ role: "requester", request_id: ID, state: "waiting", expires_at: REQUEST.expires_at }]);
    await openWorld("/", world);
    await settle(() => expect(callsOf(world, LIST)).not.toEqual([]));
    await receive();
    await settle(() => expect(callsOf(world, LIST).length).toBeGreaterThan(1));
    expect(view()).toBeNull();
  });

  it("開いているときに通知が届くと、その場に出る", async () => {
    const world = worldOf([]);
    await openWorld("/", world);
    await settle(() => expect(callsOf(world, LIST)).not.toEqual([]));
    world.replies[LIST] = listOf([REQUEST]);
    await noticeArrives();
    await shows("enter");
  });

  it("通知を押して開くと、答えていない依頼があれば出て、URL の印は残らない", async () => {
    await openWorld(PRESSED, worldOf([REQUEST]));
    await shows("enter");
    expect(window.location.search).toBe("");
  });

  it.each([
    ["新しく開いた", true],
    ["開いていた", false],
  ])("通知を押して%sとき、依頼が終わっていれば、番号の欄は出ず、終わっていることが出る", async (_name, isNew) => {
    const world = worldOf([]);
    await openWorld(isNew ? PRESSED : "/", world);
    await settle(() => expect(callsOf(world, LIST)).not.toEqual([]));
    if (!isNew) await pressNotice();
    await shows("ended");
    expect(pageText()).toContain("この依頼は終わっています");
    expect(all(".nd-phone-digits, .nd-phone-pad")).toEqual([]);
  });

  it("PC では、答えていない依頼があっても出さず、読まない", async () => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(MAC);
    const world = worldOf([REQUEST]);
    await openWorld("/", world);
    await isDrawn(world);
    await receive();
    expect(view()).toBeNull();
    expect(callsOf(world, LIST)).toEqual([]);
  });

  it.each([{ mfa: true, mfa_phone: false }, { mfa: false, mfa_phone: true }])("トグルが Off（%o）なら、どのきっかけでも出さず、依頼を読む API を呼ばない", async (flags) => {
    const world = worldOf([REQUEST], flags);
    await openWorld(PRESSED, world);
    await isDrawn(world);
    await receive();
    await noticeArrives();
    await pressNotice();
    await receive();
    expect(view()).toBeNull();
    expect(callsOf(world, LIST)).toEqual([]);
  });
});

describe("番号を入れて答える", () => {
  it("何の操作か・どの PC か・いつかと、2 時間続けられることが出て、入力欄は無い", async () => {
    await openWorld("/", worldOf([REQUEST]));
    await shows("enter");
    for (const text of ["多要素認証の方法を削除", "Windows の Chrome", "2027/01/05", "その PC では 2 時間、重要な操作を続けられます"]) expect(pageText()).toContain(text);
    expect(all("input, textarea, [contenteditable]", one(PAGE))).toEqual([]);
    expect(all(".nd-phone-pad button").map(textOf)).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "消す"]);
  });

  it("2 桁目を押した処理の中で指紋か顔の確かめを始め、番号と署名を送り、済んだことを出して通知を閉じる", async () => {
    const world = worldOf([REQUEST]);
    await openWorld("/", world);
    await shows("enter");
    await press("9");
    await press("消す");
    await press("4");
    expect(getPasskey).not.toHaveBeenCalled();
    await act(async () => {
      button("7", one(PAGE)).click();
      // ここまでに待ちを挟むと、押した操作の直後でなければ始められないブラウザーが断る
      expect(getPasskey).toHaveBeenCalledTimes(1);
    });
    await shows("answered");
    expect(pageText()).toContain("PC に戻ってください");
    expect(callsOf(world, ANSWER).map(({ item }) => item)).toEqual([{ kind: "approve", request_id: ID, number: "47", response_json: expect.stringContaining('"signature":"AQID"'), idempotency_key: expect.any(String) }]);
    await settle(() => expect(closed).toHaveBeenCalled());
  });

  it("つないだキーボードの数字でも入れられる", async () => {
    const world = worldOf([REQUEST]);
    await openWorld("/", world);
    await shows("enter");
    for (const key of ["5", "Backspace", "0", "8"]) await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key })));
    await shows("answered");
    expect(callsOf(world, ANSWER)[0]?.item).toMatchObject({ number: "08" });
  });

  it("ブラウザーに断られたら、番号を残して 1 回押す表示に替わり、押すと始まる", async () => {
    getPasskey.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    const world = worldOf([REQUEST]);
    await openWorld("/", world);
    await shows("enter");
    await press("4");
    await press("7");
    await shows("again");
    expect(callsOf(world, ANSWER)).toEqual([]);
    await press("指紋か顔で確認する");
    await shows("answered");
    expect(callsOf(world, ANSWER)[0]?.item).toMatchObject({ number: "47" });
  });

  it("番号が違って断られると、もう使えないことと、PC で出し直すことが出て、番号の欄は出ない", async () => {
    const world = worldOf([REQUEST]);
    world.replies[ANSWER] = INVALID;
    await openWorld("/", world);
    await shows("enter");
    await press("1");
    await press("1");
    await shows("wrong");
    for (const text of ["番号が違いました", "この依頼は、もう使えません", "PC で新しい番号を出して、やり直してください"]) expect(pageText()).toContain(text);
    expect(all(".nd-phone-digits, .nd-phone-pad")).toEqual([]);
  });

  it("期限を過ぎて断られたら、番号が違ったとは言わず、終わっていることを出す", async () => {
    const world = worldOf([{ ...REQUEST, expires_at: "2020-01-01T00:00:00.000Z" }]);
    world.replies[ANSWER] = INVALID;
    await openWorld("/", world);
    await shows("enter");
    await press("4");
    await press("7");
    await shows("ended");
  });

  it("指紋も顔も求めずに、1 回で断れる", async () => {
    const world = worldOf([REQUEST]);
    await openWorld("/", world);
    await shows("enter");
    await press("身に覚えがない（断る）");
    await shows("refused");
    expect(getPasskey).not.toHaveBeenCalled();
    expect(callsOf(world, ANSWER).map(({ item }) => item)).toEqual([{ kind: "refuse", request_id: ID, idempotency_key: expect.any(String) }]);
  });

  it("答えが届いたか分からなければ、読み直して、まだ答えられる依頼なら番号を入れ直させる", async () => {
    const world = worldOf([REQUEST]);
    world.replies[ANSWER] = BROKEN;
    await openWorld("/", world);
    await shows("enter");
    await press("4");
    await press("7");
    await settle(() => expect(pageText()).toContain("回答を送れませんでした"));
    expect(view()).toBe("enter");
    expect(callsOf(world, ANSWER)).toHaveLength(1);
  });

  it("指紋か顔を待つ間に閉じると、後から答えても送らない", async () => {
    let sign: (value: unknown) => void = () => {};
    getPasskey.mockReturnValue(new Promise((resolve) => (sign = resolve)));
    const world = worldOf([REQUEST]);
    await openWorld("/", world);
    await shows("enter");
    await press("4");
    await press("7");
    await shows("checking");
    await press("閉じる");
    await act(async () => sign(SIGNED));
    expect(view()).toBeNull();
    expect(callsOf(world, ANSWER)).toEqual([]);
  });
});

describe("閉じる・つながらない・読めない", () => {
  it("閉じると、下にあったページの書きかけの入力が残っている。通知を押しても、ページは移らない", async () => {
    const world = worldOf([]);
    await openWorld("/me?item=profile", world);
    const name = () => field("表示名") as HTMLInputElement;
    await on(name).fill("書きかけの名前");
    world.replies[LIST] = listOf([REQUEST]);
    await pressNotice();
    await shows("enter");
    await press("閉じる");
    expect(view()).toBeNull();
    expect(window.location.pathname).toBe("/me");
    expect(name().value).toBe("書きかけの名前");
  });

  it("つながらないときは答えられないことが出て、番号も断る答えも送らず、つながった後にひとりでに送らない", async () => {
    let sign: (value: unknown) => void = () => {};
    getPasskey.mockReturnValue(new Promise((resolve) => (sign = resolve)));
    const world = worldOf([REQUEST]);
    await openWorld("/", world);
    await shows("enter");
    await press("4");
    await press("7");
    await shows("checking");
    await goOnline(false);
    await shows("offline");
    expect(pageText()).toContain("オフラインです");
    expect(all("button", one(PAGE))).toEqual([]);
    await act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "1" })));
    await act(async () => sign(SIGNED));
    const reads = callsOf(world, LIST).length;
    await goOnline(true);
    await settle(() => expect(callsOf(world, LIST).length).toBeGreaterThan(reads));
    await shows("again");
    expect(callsOf(world, ANSWER)).toEqual([]);
  });

  it("依頼を読めなければ、読めなかったことと「読み直す」が出て、押すと読み直す", async () => {
    const world = worldOf([]);
    world.replies[LIST] = BROKEN;
    await openWorld(PRESSED, world);
    await shows("error");
    expect(pageText()).toContain("依頼を読めませんでした");
    world.replies[LIST] = listOf([REQUEST]);
    await press("読み直す");
    await shows("enter");
  });

  it("届いた通知の依頼を読めないときも、読めなかったことが出る", async () => {
    const world = worldOf([]);
    await openWorld("/", world);
    await settle(() => expect(callsOf(world, LIST)).not.toEqual([]));
    world.replies[LIST] = BROKEN;
    await noticeArrives();
    await shows("error");
  });
});

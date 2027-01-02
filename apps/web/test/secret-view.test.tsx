import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { type StepUp, StepUpContext } from "../src/app/step-up.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { SecretList } from "../src/screens/secrets.tsx";
import { SECRET_SHOWN_MS } from "../src/screens/shared/secret-reader.ts";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// 登録済みの値を伏せて出し、見せる・写す・直す（#4176。docs/nd-factory/secret-view.md）。値は作り物だけを使う

type Row = Record<string, unknown>;
type Holder = Parameters<typeof SecretList>[0]["holder"];
type Answer = { status: number; result: unknown };

const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const USER: Holder = { holder: "user" };
const TEAM: Holder = { holder: "team", team_id: TEAM_A };
const PROJECT: Holder = { holder: "project", project_id: PROJECT_A };
const NPM = "sec_01935b4e-7c2a-7d10-8f3e-00000000f401";
const API = "sec_01935b4e-7c2a-7d10-8f3e-00000000f402";
const VALUE = "example-secret-value";
const OTHER = "example-other-value";
const FILE = "first = 1\nsecond = 2\n\nthird = 3";
const START_URL = "https://example.com/start";
const ENDED_AT = "2026-01-02T00:00:00.000Z";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const FRAME: FrameState = { projectNames: new Map([[PROJECT_A, "acme-web"]]), projectTeams: new Map([[PROJECT_A, TEAM_A]]), teams: null, role: () => "unknown" };

const row = (over: Row = {}): Row => ({
  secret_id: NPM,
  holder_id: TEAM_A,
  name: "NPM_TOKEN",
  kind: "env",
  delivery: "always",
  description: "見本の用途",
  project_ids: [PROJECT_A],
  has_value: true,
  tool: null,
  value_updated_at: ENDED_AT,
  sso_region: null,
  updated_by: "usr_01935b4e-7c2a-7d10-8f3e-000000000001",
  updated_at: ENDED_AT,
  version: 3,
  ...over,
});
const API_ROW = row({ secret_id: API, name: "API_KEY" });

const item = (result: unknown): Answer => ({ status: 200, result: { ok: true, results: [result] } });
const valueOf = (value: string, version = 3) => item({ ok: true, item: { secret_id: NPM, value, version } });
const refusal = (status: number, reason: string, more: Row = {}) => item({ ok: false, status, reason, ...more });
// 追加認証は要素より先に判定するので、要求の全体を断る
const STEP_UP: Answer = { status: 403, result: { ok: false, status: 403, reason: "step_up_required" } };

type Group = NonNullable<Parameters<typeof SecretList>[0]["group"]>;
const GROUP_A: Group = { selected: "acg_01935b4e-7c2a-7d10-8f3e-00000000b001", name: "会社", places: [] };
const GROUP_B: Group = { selected: "acg_01935b4e-7c2a-7d10-8f3e-00000000b002", name: "個人", places: [] };
type Options = { holder?: Holder; rows?: Row[]; editable?: boolean; mfa?: boolean; stepUp?: StepUp | null; values?: (secretId: string, nth: number) => Answer | Promise<Answer>; update?: (sent: Row) => Answer; auth?: Partial<ScreenIo["auth"]> };

let now = NOW;
let online = true;
const written = vi.fn(async (_text: string) => {});

/** 操作の結果と描き直しを進める。偽の時計の間も使えるよう、setTimeout を使わない */
const settle = async () => {
  for (let turn = 0; turn < 8; turn += 1) await act(async () => new Promise((resolve) => void setImmediate(resolve)));
};

/** 入れ替えを押し、送って結果が出るまで待つ。送る前の計算（crypto.subtle）の長さは決まらない */
async function swapOnce(host: HTMLElement, sent: (name: string) => Row[]) {
  const count = sent("secrets.update").length;
  click(swap(host));
  const deadline = performance.now() + 2_000;
  while (sent("secrets.update").length === count && performance.now() < deadline) await settle();
  await settle();
}

async function screen({ holder = USER, rows = [row(), API_ROW], editable = true, mfa = true, stepUp = null, values = () => valueOf(VALUE), update = () => item({ ok: true, item: row({ version: 4 }) }), auth = {} }: Options = {}) {
  const calls: { name: string; item: Row }[] = [];
  const sent = (name: string) => calls.filter((call) => call.name === name).map((call) => call.item);
  const answer = (name: string, asked: Row): Answer | Promise<Answer> => {
    if (name === "secrets.list") return item({ ok: true, items: [...rows], next_cursor: null });
    return name === "secret_values.get" ? values(asked["secret_id"] as string, sent(name).length) : update(asked);
  };
  const client = {
    call: async (name: string, [asked]: readonly [Row]): Promise<ApiReply> => {
      calls.push({ name, item: asked });
      return { kind: "response", ...(await answer(name, asked)), retryAfter: null, date: null, owner: SESSION } as ApiReply;
    },
  } as unknown as RouteClient<"R9">;
  const io: ScreenIo = {
    online: () => online,
    readTime: async () => null,
    device: null,
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {}, ...auth },
    clock: { epochMs: () => now } as ScreenIo["clock"],
  };
  const drawn = (group?: Group) => (
    <FeatureFlagsContext value={new Map([["mfa", mfa]])}>
      <StepUpContext value={stepUp}>
        <SecretList client={client} io={io} frame={FRAME} holder={holder} editable={editable} returnTo="/me" {...(group === undefined ? {} : { group })} />
      </StepUpContext>
    </FeatureFlagsContext>
  );
  const { host, rerender } = render(drawn());
  await settle();
  return { host, sent, redraw: (group?: Group) => rerender(drawn(group)) };
}

const open = async (host: HTMLElement, id = NPM) => {
  click(host.querySelector(`[data-open="${id}"]`));
  await settle();
};
const part = (host: HTMLElement, name: string) => host.querySelector<HTMLButtonElement>(`[data-part="${name}"]`);
const press = async (host: HTMLElement, name: string) => {
  click(part(host, name));
  await settle();
};
const field = (host: HTMLElement) => host.querySelector<HTMLInputElement | HTMLTextAreaElement>("[data-save-field] .nd-field input, [data-save-field] textarea");
const swap = (host: HTMLElement) => [...host.querySelectorAll("button")].find((button) => button.textContent === "入れ替える")!;
const html = () => document.documentElement.outerHTML;
const openEdit = async (host: HTMLElement) => {
  await open(host);
  click(host.querySelector('[data-edit="value"]'));
  await settle();
};
const pass = (ms: number) => {
  now += ms;
  act(() => void vi.advanceTimersByTime(ms));
};

beforeEach(() => {
  now = NOW;
  online = true;
  window.localStorage.clear();
  window.sessionStorage.clear();
  written.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText: written }, configurable: true });
  Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) }, configurable: true });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("値を見る", () => {
  it("初めは伏せて出し、本人の確認を通すと見え、もう一度押すと伏せる", async () => {
    const stepUp = vi.fn(async () => true);
    const { host, sent } = await screen({ stepUp, values: (_id, nth) => (nth === 1 ? STEP_UP : valueOf(VALUE)) });
    await open(host);
    expect(host.textContent).toContain("値は隠しています");
    expect(sent("secret_values.get")).toEqual([]);
    expect(part(host, "value-eye")!.getAttribute("aria-label")).toBe("NPM_TOKEN の値を表示");
    await press(host, "value-eye");
    expect(stepUp).toHaveBeenCalledExactlyOnceWith({ operation: "secret_values.get", reason: "step_up_required" });
    expect(sent("secret_values.get")).toEqual([{ holder: "user", secret_id: NPM }, { holder: "user", secret_id: NPM }]);
    expect(host.querySelector("pre")!.textContent).toBe(VALUE);
    expect(part(host, "value-eye")!.getAttribute("aria-label")).toBe("NPM_TOKEN の値を隠す");
    await press(host, "value-eye");
    expect(html()).not.toContain(VALUE);
  });

  it("本人の確認をやめると、送り直さず、伏せたまま何も出さない", async () => {
    const { host, sent } = await screen({ stepUp: async () => false, values: () => STEP_UP });
    await open(host);
    await press(host, "value-eye");
    expect(sent("secret_values.get")).toHaveLength(1);
    expect(part(host, "value-note")).toBeNull();
    expect(part(host, "value-eye")!.getAttribute("aria-disabled")).toBeNull();
  });

  it("確認のダイアログが無い間は、断られた理由を出す", async () => {
    const { host } = await screen({ values: () => STEP_UP });
    await open(host);
    await press(host, "value-eye");
    expect(part(host, "value-note")!.textContent).toBe("この操作の前に、本人の確認が必要です");
  });

  it("確認を保つ間は、別のシークレットの値も認証なしに見え、前の値は伏せる", async () => {
    const stepUp = vi.fn(async () => true);
    const { host } = await screen({ stepUp, values: (id, nth) => (nth === 1 ? STEP_UP : valueOf(id === NPM ? VALUE : OTHER)) });
    await open(host);
    await press(host, "value-eye");
    await open(host, API);
    expect(html()).not.toContain(VALUE);
    await press(host, "value-eye");
    expect(host.querySelector("pre")!.textContent).toBe(OTHER);
    expect(stepUp).toHaveBeenCalledOnce();
    await open(host);
    expect(html()).not.toContain(OTHER);
    expect(host.querySelector("pre")).toBeNull();
  });

  it("伏せた表示は、値の長さと行数が違っても同じ", async () => {
    const masked: string[] = [];
    for (const value of ["a", "x".repeat(4000), FILE]) {
      const { host } = await screen({ values: () => valueOf(value) });
      await open(host);
      const before = host.querySelector(".nd-secret-shown")!.innerHTML;
      await press(host, "value-eye");
      expect(host.querySelector("pre")!.textContent).toBe(value);
      await press(host, "value-eye");
      const after = host.querySelector(".nd-secret-shown")!.innerHTML;
      expect(after).toBe(before);
      masked.push(after);
      unmountAll();
    }
    expect(new Set(masked).size).toBe(1);
  });

  it("値は、見た後も失敗した後も、端末のデータとエラーの文に残らない", async () => {
    const { host } = await screen({ values: (_id, nth) => (nth === 1 ? valueOf(VALUE) : refusal(503, "store_unavailable")) });
    await open(host);
    await press(host, "value-eye");
    await press(host, "value-eye");
    await press(host, "value-eye");
    expect(part(host, "value-note")!.textContent).toBe("値を読めませんでした。もう一度押してください。");
    expect(html()).not.toContain(VALUE);
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain(VALUE);
  });

  it("AWS を 2 つの値で登録したものは、開始 URL を伏せて同じ確認の後に見せ、リージョンはそのまま出す", async () => {
    const stepUp = vi.fn(async () => true);
    const rows = [row({ name: "AWS_CONFIG_FILE", kind: "file", sso_region: "us-west-2" })];
    const { host } = await screen({ rows, stepUp, values: (_id, nth) => (nth === 1 ? STEP_UP : valueOf(START_URL)) });
    await open(host);
    expect(host.querySelector('[data-save-part="start_url"]')!.textContent).toContain("値は隠しています");
    expect(host.querySelector('[data-save-part="region"]')!.textContent).toContain("us-west-2");
    await press(host, "value-eye");
    expect(stepUp).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-save-part="start_url"] pre')!.textContent).toBe(START_URL);
  });
});

describe("伏せ直す", () => {
  const show = async () => {
    const shown = await screen();
    await open(shown.host);
    await press(shown.host, "value-eye");
    expect(shown.host.querySelector("pre")!.textContent).toBe(VALUE);
    return shown;
  };

  it("見せてから 1 分で伏せる", async () => {
    const { host } = await show();
    pass(SECRET_SHOWN_MS - 1);
    expect(host.querySelector("pre")).not.toBeNull();
    pass(1);
    expect(html()).not.toContain(VALUE);
  });

  it("別のタブへ切り替えただけでは伏せず、戻った時に 1 分を過ぎていれば伏せる", async () => {
    const { host } = await show();
    const back = () => act(() => void document.dispatchEvent(new Event("visibilitychange")));
    back();
    expect(host.querySelector("pre")).not.toBeNull();
    // 端末が眠っていて、タイマーが進まなかった
    now += SECRET_SHOWN_MS;
    back();
    expect(host.querySelector("pre")).toBeNull();
  });

  it("詳細を閉じて開き直しても、伏せたまま出る", async () => {
    const { host, sent } = await show();
    await open(host);
    await open(host);
    expect(host.textContent).toContain("値は隠しています");
    expect(html()).not.toContain(VALUE);
    expect(sent("secret_values.get")).toHaveLength(1);
  });

  it("ページを離れるときに DOM から消し、「戻る」で復元されても出ない", async () => {
    await show();
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(html()).not.toContain(VALUE);
  });

  it("読んでいる途中に詳細を閉じたら、後から届いた値を出さず、写しもしない", async () => {
    let answer: (value: Answer) => void = () => {};
    const { host } = await screen({ values: () => new Promise<Answer>((resolve) => (answer = resolve)) });
    await open(host);
    await press(host, "value-copy");
    expect(host.textContent).toContain("値を読み込んでいます…");
    await open(host);
    answer(valueOf(VALUE));
    await settle();
    await open(host);
    expect(html()).not.toContain(VALUE);
    expect(written).not.toHaveBeenCalled();
  });
});

describe("コピー", () => {
  it("同じ本人の確認の後に、値をページに出さずにクリップボードへ写す", async () => {
    const stepUp = vi.fn(async () => true);
    const { host, sent } = await screen({ stepUp, values: (_id, nth) => (nth === 1 ? STEP_UP : valueOf(VALUE)) });
    await open(host);
    await press(host, "value-copy");
    expect(stepUp).toHaveBeenCalledOnce();
    // 回数の上限と操作の記録は、見るときと同じ操作がサーバーで扱う
    expect(sent("secret_values.get")).toHaveLength(2);
    expect(written).toHaveBeenCalledExactlyOnceWith(VALUE);
    expect(host.textContent).toContain("コピーしました");
    expect(html()).not.toContain(VALUE);
  });

  it("写せなかったら、もう一度押すよう案内し、押すと写せる", async () => {
    written.mockRejectedValueOnce(new Error("NotAllowedError"));
    const { host } = await screen();
    await open(host);
    await press(host, "value-copy");
    expect(part(host, "value-note")!.textContent).toBe("コピーできませんでした。もう一度押してください");
    await press(host, "value-copy");
    expect(part(host, "value-note")).toBeNull();
    expect(host.textContent).toContain("コピーしました");
  });
});

describe("値を出せないとき", () => {
  it.each(["value-eye", "value-copy"])("回数の上限では、また表示できる時刻を分の単位で切り上げて出す（%s）", async (name) => {
    const { host } = await screen({ values: () => refusal(429, "too_many_requests", { retry_at: "2026-01-03T00:08:20.000Z" }) });
    await open(host);
    await press(host, name);
    expect(part(host, "value-note")!.textContent).toBe("続けて表示できる回数に達しました。00:09 から、また表示できます。");
    expect(written).not.toHaveBeenCalled();
  });

  it("消えたか書き換えられる人でなくなっていたら、一覧を読み直して理由を出す", async () => {
    const { host, sent } = await screen({ values: () => refusal(404, "not_found") });
    await open(host);
    const before = sent("secrets.list").length;
    await press(host, "value-eye");
    expect(sent("secrets.list").length).toBe(before + 1);
    expect(part(host, "value-note")!.textContent).toContain("今の一覧を確認してください");
  });

  it("オフラインでは、伏せた欄のすぐ下に理由を出し、押せない", async () => {
    const { host, redraw } = await screen();
    await open(host);
    online = false;
    redraw();
    expect(host.querySelector(".nd-secret-shown + [data-part='value-offline']")!.textContent).toBe("オフラインです。値は、オンラインになると表示できます。");
    expect([part(host, "value-eye")!.disabled, part(host, "value-copy")!.disabled]).toEqual([true, true]);
  });

  it.each([
    ["書き換えられない人", { holder: TEAM, editable: false }],
    ["値が未登録", { rows: [row({ has_value: false, value_updated_at: null })] }],
    ["別のプロジェクトから渡されたもの", { holder: PROJECT, rows: [row({ received: true, project_ids: null })] }],
    ["トグル mfa が Off", { mfa: false }],
  ] satisfies [string, Options][])("%sには、目のアイコンと「コピー」を出さない", async (_label, options) => {
    const { host } = await screen(options);
    await open(host);
    expect(host.querySelector('[data-part="secret-detail"]')).not.toBeNull();
    expect([part(host, "value-eye"), part(host, "value-copy")]).toEqual([null, null]);
  });
});

// NOTE: 現状固定（#4277 のリファクタリングの前に、読む口が断られ方ごとに何を返し、何回送るかを固定する）。根拠は仕様でなく今の出力
describe("値を読む口の断られ方（現状固定）", () => {
  const EXPIRED: Answer = { status: 401, result: { ok: false, status: 401, reason: "signin_required" } };
  const FAILED = "値を読めませんでした。もう一度押してください。";
  const look = async (options: Options) => {
    const { host, sent } = await screen(options);
    await open(host);
    const lists = sent("secrets.list").length;
    await press(host, "value-eye");
    return { value: host.querySelector("pre")?.textContent ?? null, note: part(host, "value-note")?.textContent ?? null, reads: sent("secret_values.get").length, reloads: sent("secrets.list").length - lists };
  };

  it("サインインを取り直せたら、1 回だけ送り直す", async () => {
    const refresh = vi.fn(async () => true);
    expect(await look({ auth: { refresh }, values: (_id, nth) => (nth === 1 ? EXPIRED : valueOf(VALUE)) })).toEqual({ value: VALUE, note: null, reads: 2, reloads: 0 });
    unmountAll();
    expect(await look({ auth: { refresh }, values: () => EXPIRED })).toEqual({ value: null, note: FAILED, reads: 2, reloads: 0 });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("サインインへ移るなら何も出さず、前のセッションへの 401 なら読めなかったと出す", async () => {
    expect(await look({ values: () => EXPIRED })).toEqual({ value: null, note: null, reads: 1, reloads: 0 });
    unmountAll();
    // 一覧は今のセッションで読み、値を読む間に切り替わる
    let isCurrent = true;
    expect(await look({ auth: { isCurrent: async () => isCurrent }, values: () => ((isCurrent = false), EXPIRED) })).toEqual({ value: null, note: FAILED, reads: 1, reloads: 0 });
  });

  it("本人を確かめた後も同じ理由で断られたら、確かめ直さずに理由を出す", async () => {
    const stepUp = vi.fn(async () => true);
    expect(await look({ stepUp, values: () => STEP_UP })).toEqual({ value: null, note: "この操作の前に、本人の確認が必要です", reads: 2, reloads: 0 });
    expect(stepUp).toHaveBeenCalledOnce();
  });

  it.each<[string, () => Answer, string, number]>([
    ["時刻の無い回数の上限", () => refusal(429, "too_many_requests"), "しばらく待ってからやり直してください", 0],
    ["書き換えられる人でなくなった", () => refusal(403, "forbidden"), "値を読めませんでした。シークレットが変わったか、権限が無くなっています。今の一覧を確認してください。", 1],
    ["サーバーの失敗", () => refusal(500, "internal"), FAILED, 0],
    ["結果が無い", () => ({ status: 200, result: { ok: true, results: [] } }), FAILED, 0],
    [
      "送れない",
      () => {
        throw new Error("作り物の失敗");
      },
      FAILED,
      0,
    ],
  ])("%s", async (_label, values, note, reloads) => {
    expect(await look({ values })).toEqual({ value: null, note, reads: 1, reloads });
  });
});

describe("今の値を入れて直す", () => {
  it("「値を入れ替える」は値を読まずに空の欄で開き、選ぶと今の値が入って、直すと読んだ版で入れ替える", async () => {
    const stepUp = vi.fn(async () => true);
    const { host, sent } = await screen({ rows: [row({ kind: "file" })], stepUp, values: (_id, nth) => (nth === 1 ? STEP_UP : valueOf(FILE)) });
    await openEdit(host);
    expect(field(host)!.value).toBe("");
    expect(sent("secret_values.get")).toEqual([]);
    await press(host, "value-fill");
    expect(stepUp).toHaveBeenCalledOnce();
    expect(field(host)!.value).toBe(FILE);
    expect(document.activeElement).toBe(field(host));
    expect(swap(host).disabled).toBe(true);
    typeInto(field(host), FILE.replace("2", "20"));
    await swapOnce(host, sent);
    expect(sent("secrets.update")).toEqual([expect.objectContaining({ secret_id: NPM, value: FILE.replace("2", "20"), version: 3 })]);
    expect(host.textContent).toContain("値を入れ替えました");
    expect(html()).not.toContain("second = 20");
  });

  it("環境変数の欄に入れた今の値は、見える形で出す", async () => {
    const { host } = await screen();
    await openEdit(host);
    await press(host, "value-fill");
    expect([field(host)!.value, (field(host) as HTMLInputElement).type]).toEqual([VALUE, "text"]);
  });

  it("元の改行が CRLF なら、直した後も CRLF で送る", async () => {
    const { host, sent } = await screen({ rows: [row({ kind: "file" })], values: () => valueOf("a = 1\r\nb = 2\r\n") });
    await openEdit(host);
    await press(host, "value-fill");
    expect(swap(host).disabled).toBe(true);
    typeInto(field(host), "a = 1\nb = 3\n");
    await swapOnce(host, sent);
    expect(sent("secrets.update")[0]!["value"]).toBe("a = 1\r\nb = 3\r\n");
  });

  it("その間にほかの人が値を替えていれば、読み直した一覧の版でなく読んだ版で送り、上書きしない", async () => {
    const rows = [row()];
    const { host, sent } = await screen({ rows, update: () => refusal(409, "version_mismatch") });
    await openEdit(host);
    await press(host, "value-fill");
    typeInto(field(host), `${VALUE}-2`);
    rows[0] = row({ version: 4, value_updated_at: "2026-01-02T12:00:00.000Z", updated_at: "2026-01-02T12:00:00.000Z" });
    await swapOnce(host, sent);
    await swapOnce(host, sent);
    expect(sent("secrets.update").map(({ version }) => version)).toEqual([3, 3]);
    expect(host.textContent).toContain("入れ替えていません");
    expect(field(host)!.value).toBe(`${VALUE}-2`);
  });

  it("値のほかだけが変わっていれば、もう一度押すと今の版で入れ替える", async () => {
    const rows = [row()];
    const { host, sent } = await screen({ rows, update: ({ version }) => (version === 4 ? item({ ok: true, item: row({ version: 5 }) }) : refusal(409, "version_mismatch")) });
    await openEdit(host);
    await press(host, "value-fill");
    typeInto(field(host), `${VALUE}-2`);
    rows[0] = row({ version: 4, delivery: "ask", updated_at: "2026-01-02T12:00:00.000Z" });
    await swapOnce(host, sent);
    await swapOnce(host, sent);
    expect(sent("secrets.update").map(({ version }) => version)).toEqual([3, 4]);
  });

  it("1 分のあいだ入力が無ければ、直した内容を残したまま伏せ、「編集を続ける」で戻る", async () => {
    const { host } = await screen({ rows: [row({ kind: "file" })], values: () => valueOf(FILE) });
    await openEdit(host);
    await press(host, "value-fill");
    pass(SECRET_SHOWN_MS - 1);
    typeInto(field(host), `${FILE}4`);
    // 入力があれば、数え直す
    pass(SECRET_SHOWN_MS - 1);
    expect(field(host)).not.toBeNull();
    pass(1);
    expect(field(host)).toBeNull();
    expect(host.textContent).toContain("入力した内容は残っています");
    expect(swap(host).disabled).toBe(true);
    await press(host, "value-uncover");
    expect(field(host)!.value).toBe(`${FILE}4`);
  });

  it("「キャンセル」で閉じると内容を捨て、開き直しても今の値が出ない", async () => {
    const { host } = await screen();
    await openEdit(host);
    await press(host, "value-fill");
    typeInto(field(host), `${VALUE}-2`);
    click(buttonNamed(host, "キャンセル"));
    await settle();
    expect(buttonNamed(host, "入力に戻る")).toBeUndefined();
    click(host.querySelector('[data-edit="value"]'));
    await settle();
    expect(field(host)!.value).toBe("");
  });

  it.each([
    ["見えている", 0],
    ["1 分で伏せた", SECRET_SHOWN_MS],
  ])("%s欄を開いたままアカウントグループを替えて戻すと、内容を捨てていて、今の値が出ない", async (_name, waited) => {
    const { host, sent, redraw } = await screen({ rows: [row({ account_group: GROUP_A.selected }), API_ROW] });
    redraw(GROUP_A);
    await openEdit(host);
    await press(host, "value-fill");
    expect(field(host)?.value).toBe(VALUE);
    pass(waited);
    redraw(GROUP_B);
    await settle();
    expect(host.querySelector(`[data-open="${NPM}"]`)).toBeNull();
    redraw(GROUP_A);
    await settle();
    expect(host.querySelector(`[data-open="${NPM}"]`)).not.toBeNull();
    expect(field(host)).toBeNull();
    expect(part(host, "value-uncover")).toBeNull();
    expect(html()).not.toContain(VALUE);
    click(host.querySelector('[data-edit="value"]'));
    await settle();
    expect(field(host)?.value).toBe("");
    expect(sent("secret_values.get")).toHaveLength(1);
  });

  it("読めなかったら、空の欄のまま理由を出す", async () => {
    const { host } = await screen({ values: () => refusal(503, "store_unavailable") });
    await openEdit(host);
    await press(host, "value-fill");
    expect(field(host)!.value).toBe("");
    expect(part(host, "value-note")!.textContent).toBe("値を読めませんでした。もう一度押してください。");
  });
});

describe("値を見られる人の文", () => {
  const OWNER = "このチームのオーナーは、登録済みの値を、本人の確認の後に表示できます。以前に登録した値も対象です。表示したことは「監査ログ」に残ります。";
  const MEMBER = "値の表示と変更ができるのは、チームのオーナーだけです";
  const RISK = "登録した値は、フロントでは表示できません。";
  const PASSED = "渡した値は、セッションの中の AI とコードがすべて読めます。";

  it.each([TEAM, PROJECT])("オーナーには以前の値も見られることを、メンバーにはオーナーだけが見られることを出す（$holder）", async (holder) => {
    const owner = await screen({ holder });
    expect(owner.host.textContent).toContain(OWNER);
    expect(owner.host.textContent).not.toContain(RISK);
    unmountAll();
    const member = await screen({ holder, editable: false });
    expect(member.host.textContent).toContain(MEMBER);
    expect(member.host.textContent).not.toContain(OWNER);
    await open(member.host);
    expect(member.host.querySelector('[data-save-part="value"]')!.textContent).toMatch(/^値登録済み最後に/);
  });

  it.each([
    [USER, "登録した値は、本人の確認の後に、あなただけが表示できます。"],
    [TEAM, "登録した値は、本人の確認の後に、このチームのオーナー全員が表示できます。"],
    [PROJECT, "登録した値は、本人の確認の後に、このチームのオーナー全員が表示できます。"],
  ] as const)("登録の直前の注意に、置き場ごとの見られる人と、AI とコードが読めることを出す（$0.holder）", async (holder, viewers) => {
    const { host } = await screen({ holder });
    click(buttonNamed(host, "シークレットを登録"));
    await settle();
    click(host.querySelector('[data-tool="other"]'));
    await settle();
    expect(host.textContent).toContain(viewers);
    expect(host.textContent).toContain(PASSED);
  });

  it("トグル mfa が Off の間は、文も、値の表示も、「値を入れ替える」の空の欄も今のまま出す", async () => {
    const { host, sent } = await screen({ holder: TEAM, mfa: false });
    expect(host.textContent).toContain(`${RISK}${PASSED}`);
    expect(host.textContent).not.toContain(OWNER);
    await openEdit(host);
    expect(part(host, "value-fill")).toBeNull();
    expect(field(host)!.value).toBe("");
    expect(host.textContent).not.toContain("オフラインです");
    click(buttonNamed(host, "キャンセル"));
    await settle();
    expect(host.querySelector('[data-save-part="value"]')!.textContent).toContain("登録済み（表示できません）");
    expect(host.textContent).not.toContain("値は隠しています");
    unmountAll();
    const member = await screen({ holder: TEAM, mfa: false, editable: false });
    expect(member.host.textContent).toContain("変更できるのはチームのオーナーだけです");
    expect(sent("secret_values.get")).toEqual([]);
  });
});

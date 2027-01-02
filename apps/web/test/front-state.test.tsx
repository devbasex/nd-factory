// @vitest-environment jsdom
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signoutPortOf, type SignoutPortDeps, watchSignedOut } from "../src/app/compose.ts";
import { frontStateOf } from "../src/app/front-state.ts";
import { rememberServiceVersion } from "../src/app/service-version.ts";
import { FrameFailed } from "../src/app/guarded-screen.tsx";
import { createI18n, I18nContext } from "../src/i18n/context.ts";
import { type ApiSession, createGuardedSender } from "../src/offline/api-transport.ts";
import { apiFailureRecorder, forgetFrontFailures, rememberNoticePresses, rememberShownError } from "../src/offline/front-failures.ts";
import { ErrorBoundary } from "../src/screens/shared/error-boundary.tsx";
import { ErrorNotice } from "../src/ui/error-notice.tsx";
import type { SystemMessage } from "../src/ui/system-messages.ts";
import { render, unmountAll } from "./support/render.tsx";

const SESSION: ApiSession = { accessToken: "token-example", userId: "example-user-sub", fingerprint: "fp-example" };
const START = Date.parse("2026-12-27T03:00:00Z");
const MINUTE = 60_000;
const i18n = createI18n("ja", "UTC", () => START);
const SESSION_PAGE = "/m/mch_example/c/ctr_example/sessions/ses_example";

// 応答の本文・送った値・入力欄に入れる目印
const MARK = "目印の文 MARK";

const stateOf = (over: Partial<Parameters<typeof frontStateOf>[0]> = {}) => frontStateOf({ pathname: "/me", machines: [], messages: [], t: i18n.t, now: Date.now(), ...over });

const sendWith = (fetch: typeof globalThis.fetch) =>
  createGuardedSender({ baseUrl: "https://api.example.invalid", fetch, session: async () => SESSION, check: async () => null });
const problem = (status: number, reason: string, extra: object = {}) => async () => Response.json({ type: "about:blank", status, reason, ...extra }, { status });
const COUNTS = { name: "waiting_counts.get", items: [{}] };

const message = (over: Partial<SystemMessage>): SystemMessage => ({
  scope: "mch_example",
  kind: "outdated",
  mark: "1",
  style: "action",
  title: MARK,
  text: MARK,
  record: { lines: [{ key: "local.notices.outdated", values: { version: MARK } }], targets: [{ machine_id: "mch_example" }] },
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  // jsdom は Web Locks を持たない。錠を取らずに中身を呼ぶ
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { locks: { request: (_name: string, ...rest: unknown[]) => (rest.at(-1) as () => Promise<unknown>)() } }));
  // 描画の失敗のテストで React が出す記録を止める
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  unmountAll();
  forgetFrontFailures();
  rememberServiceVersion(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("フロントの状態を取り出す", () => {
  it("開いているページ・出ているエラー・直前の API の失敗・フロントと nd ランタイムのバージョンが、決めた項目だけの形でそろう", async () => {
    rememberServiceVersion("2026.12.27-0110+0123456789ab");
    render(<ErrorNotice code="unavailable" />);
    const send = sendWith(problem(503, "unavailable"));
    await send(COUNTS);
    vi.setSystemTime(START + 2 * MINUTE);
    await send(COUNTS);

    const machines = [
      { machine_id: "mch_other", runtime_version: "2026.1201.0000" },
      { machine_id: "mch_example", runtime_version: "2026.1226.2230" },
    ];
    expect(stateOf({ pathname: SESSION_PAGE, machines, messages: [message({})] })).toEqual({
      at: "2026-12-27T03:02:00Z",
      page: { route: "/m/:machineId/c/:containerId/sessions/:sessionId", name: i18n.t("routes.localSession.title") },
      errors: [
        { code: "unavailable", text: i18n.t("errors.reason.unavailable") },
        // 名前を埋める前の文
        { code: "outdated", text: i18n.t("local.notices.outdated") },
      ],
      api_failures: [{ operation: "waiting_counts.get", status: 503, reason: "unavailable", count: 2, first: "2026-12-27T03:00:00Z", last: "2026-12-27T03:02:00Z" }],
      notice_presses: [],
      versions: { web: "2026.12.27-0110+0123456789ab", runtime: "2026.1226.2230" },
    });
    expect(i18n.t("local.notices.outdated")).toContain("{{version}}");
  });

  it("通信の失敗・形に合わない応答・アイテムごとの失敗も数え、成功と送らなかった呼び出しは数えない", async () => {
    await sendWith(async () => Promise.reject(new TypeError(MARK)))(COUNTS);
    await sendWith(async () => new Response(MARK, { status: 502 }))(COUNTS);
    await sendWith(async () => Response.json([{ ok: false, status: 404, reason: "not_found" }]))(COUNTS);
    await sendWith(async () => Response.json([{ ok: true, item: { waiting: 1, stopped: 0 } }]))(COUNTS);
    await createGuardedSender({ baseUrl: "", fetch: vi.fn(), session: async () => null, check: async () => null })(COUNTS);
    expect(stateOf().api_failures.map(({ status, reason, count }) => [status, reason, count])).toEqual([
      [404, "not_found", 1],
      [502, "response_invalid", 1],
      [0, "network", 1],
    ]);
  });

  it("通知を押した後の段階を新しい順に出し、前に出した結果は数にまとめる（#4121）", () => {
    rememberNoticePresses([
      { at: START, windows: 3, focus: ["NotAllowedError", "NotAllowedError", "focused"], opened: null },
      { at: START + MINUTE, windows: 0, focus: [], opened: "InvalidAccessError" },
    ]);
    expect(stateOf().notice_presses).toEqual([
      { at: "2026-12-27T03:01:00Z", windows: 0, focus: {}, opened: "InvalidAccessError" },
      { at: "2026-12-27T03:00:00Z", windows: 3, focus: { NotAllowedError: 2, focused: 1 }, opened: null },
    ]);
  });

  it("API の失敗は、30 分以内の新しい 10 件だけを新しい順に出す", () => {
    apiFailureRecorder("old.get")({ status: 503, reason: "unavailable" });
    vi.setSystemTime(START + 31 * MINUTE);
    expect(stateOf().api_failures).toEqual([]);
    for (let status = 500; status < 512; status += 1) apiFailureRecorder("projects.get")({ status, reason: "unavailable" });
    expect(stateOf().api_failures.map(({ status }) => status)).toEqual([511, 510, 509, 508, 507, 506, 505, 504, 503, 502]);
  });

  it("エラーは、消えると外れ、同じものをまとめて 5 件までにする", () => {
    render(
      <>
        <ErrorNotice code="unavailable" />
        <ErrorNotice code="unavailable" />
      </>,
    );
    expect(stateOf().errors).toHaveLength(1);
    unmountAll();
    expect(stateOf().errors).toEqual([]);
    for (const code of ["a", "b", "c", "d", "e", "f"]) rememberShownError({ code, key: null });
    expect(stateOf().errors.map(({ code }) => code)).toEqual(["f", "e", "d", "c", "b"]);
  });

  it("対処の要らない知らせと期限のある問いは、エラーに数えない", () => {
    expect(stateOf({ messages: [message({ style: "notice" }), message({ style: "progress" }), message({ first: true })] }).errors).toEqual([]);
  });

  it("描画の失敗は、例外の種類の名前だけを覚え、描き直すと外れる", () => {
    const Broken = (): never => {
      throw new RangeError(MARK);
    };
    const boundary = (key: string, child: ReactNode) => (
      <ErrorBoundary resetKeys={[key]} fallback={() => null}>
        {child}
      </ErrorBoundary>
    );
    const view = render(boundary("a", <Broken />));
    expect(stateOf().errors).toEqual([{ code: "RangeError" }]);
    view.rerender(boundary("b", null));
    expect(stateOf().errors).toEqual([]);

    const router = createMemoryRouter([{ path: "/", element: <Broken />, errorElement: <FrameFailed reload={() => {}} /> }]);
    const root = createRoot(document.createElement("div"));
    act(() =>
      root.render(
        <I18nContext value={i18n}>
          <RouterProvider router={router} />
        </I18nContext>,
      ),
    );
    expect(stateOf().errors).toContainEqual({ code: "RangeError" });
    act(() => root.unmount());
    expect(JSON.stringify(stateOf())).not.toContain("MARK");
  });
});

describe("覚えないもの", () => {
  it("応答の本文・送った値・入力欄の中身が、取り出した状態のどこにも無い", async () => {
    render(
      <>
        <input defaultValue={MARK} />
        <ErrorNotice code="unavailable" />
      </>,
    );
    const items = [{ text: MARK }];
    await sendWith(problem(503, "unavailable", { detail: MARK }))({ name: "waiting_counts.get", items });
    await sendWith(async () => Response.json([{ ok: false, status: 404, reason: "not_found", detail: MARK }]))({ name: "waiting_counts.get", items });
    const state = stateOf({ pathname: "/p/MARK/settings", messages: [message({ kind: `outdated:${MARK}` })] });
    expect(state.api_failures).toHaveLength(2);
    expect(state.errors).toHaveLength(2);
    expect(state.page?.route).toBe("/p/:projectId/settings");
    expect(JSON.stringify(state)).not.toContain("MARK");
  });

  it("余分な項目と文を渡しても、決めた項目の形に写すので残らない", () => {
    apiFailureRecorder("projects.get")({ status: 503, reason: "unavailable", body: MARK, items: [MARK] } as never);
    apiFailureRecorder(MARK)({ status: MARK as never, reason: MARK });
    rememberShownError({ code: MARK, key: MARK as never });
    const state = stateOf();
    expect(state.api_failures.map(({ operation, status, reason }) => [operation, status, reason])).toEqual([
      ["unknown", 0, "unknown"],
      ["projects.get", 503, "unavailable"],
    ]);
    expect(state.errors).toEqual([{ code: "unknown" }]);
    expect(JSON.stringify(state)).not.toContain("MARK");
  });

  it("本文が増えない記録の値は、決めた 2 つだけを渡し、決めた形でなければ持たない", () => {
    apiFailureRecorder("local_messages.body")({ status: 0, reason: "not_growing", body: { newer_trimmed: true, read: 3, text: MARK } as never });
    expect(stateOf().api_failures[0]?.body).toEqual({ newer_trimmed: true, read: 3 });
    apiFailureRecorder("local_messages.body")({ status: 0, reason: "not_growing", body: MARK as never });
    expect(stateOf().api_failures[0]?.body).toBeUndefined();
  });

  it("操作の表の名前は、どれもそのまま覚える", () => {
    for (const { name } of OPERATIONS) {
      forgetFrontFailures();
      apiFailureRecorder(name)({ status: 503, reason: "unavailable" });
      expect(stateOf().api_failures[0]?.operation).toBe(name);
    }
  });
});

describe("サインアウト", () => {
  const remember = () => {
    apiFailureRecorder("projects.get")({ status: 503, reason: "unavailable" });
    rememberShownError({ code: "unavailable", key: null });
    rememberNoticePresses([{ at: START, windows: 1, focus: ["focused"], opened: null }]);
    expect(stateOf()).toMatchObject({ errors: [{}], api_failures: [{}], notice_presses: [{}] });
  };
  const channel = Object.assign(new EventTarget(), { postMessage: () => {} }) as unknown as BroadcastChannel;

  it.each([
    [
      "このタブ",
      () => signoutPortOf({ win: window, config: {}, auth: {}, apiFetch: vi.fn(), loginStore: {}, connectivity: {}, channel, log: {} } as unknown as SignoutPortDeps).forgetMemory(),
    ],
    [
      "ほかのタブ",
      () => {
        const stop = watchSignedOut(window, channel, () => {});
        channel.dispatchEvent(Object.assign(new Event("message"), { data: "signout" }));
        stop();
      },
    ],
  ])("%sでサインアウトすると、覚えた失敗が消え、前に送った呼び出しの失敗も後から覚えない", (_where, signout) => {
    remember();
    const late = apiFailureRecorder("projects.get");
    signout();
    late({ status: 401, reason: "unauthorized" });
    expect(stateOf()).toMatchObject({ errors: [], api_failures: [], notice_presses: [] });
  });
});

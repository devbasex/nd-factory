// @vitest-environment jsdom
import { splitReport } from "@nd-factory/contracts/problem-report";
import { parseBuiltinCommand } from "@nd-factory/contracts/session-commands";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps, ReadyState } from "../src/app/app-deps.ts";
import { signoutPortOf, type SignoutPortDeps } from "../src/app/compose.ts";
import { DeviceContext } from "../src/app/device-context.ts";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { FrameFailed } from "../src/app/guarded-screen.tsx";
import { ProblemReport } from "../src/app/problem-report.tsx";
import { rememberServiceVersion } from "../src/app/service-version.ts";
import { createI18n, I18nContext } from "../src/i18n/context.ts";
import { type ApiSession, createGuardedSender } from "../src/offline/api-transport.ts";
import { apiFailureRecorder, forgetFrontFailures, rememberNoticePresses } from "../src/offline/front-failures.ts";
import { AccountMenu } from "../src/screens/frame/account-menu.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { listSessions } from "../src/screens/local/session-list.ts";
import { ErrorNotice } from "../src/ui/error-notice.tsx";
import { createSystemMessages, SystemMessagesContext } from "../src/ui/system-messages.ts";
import { buttonNamed, click, NOW, typeInto, until } from "./support/render.tsx";
import { io } from "./support/screen-io.ts";

// 「問題を伝える」（docs/nd-factory/problem-report.md の「作るときの受け入れ条件」）

const SESSION: ApiSession = { accessToken: "token-example", userId: "example-user-sub", fingerprint: "fp-example" };
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const WEB = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const FACTORY = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
const id = (n: number) => `ses_01935b4e-7c2a-7d10-8f3e-00000000000${n}`;
const LEAD = "（フロントの「問題を伝える」から）";
// 応答の本文・ほかの入力欄に入れる目印
const MARK = "目印の文 MARK";
const DEVICE = { screen: io.device } as never;
const i18n = createI18n("ja", "UTC", () => NOW);
const AT = new Date(NOW).toISOString();

const machine = { machine_id: MACHINE, name: "acme-pc", state: "online", paused: false, places: [], runtime_version: "2026.1226.2230", dev_container_input: true };
type Made = { n: number; project: string; name: string; state?: string; role?: string };
const containerOf = ({ n, project, name, state = "running" }: Made) => ({ machine_id: MACHINE, session_id: id(n), project_id: project, repository: project === WEB ? "acme/web" : "acme/factory", name, short_id: n, state, problem: null });
const rowOf = ({ n, role = "organizer" }: Made) => ({ machine_id: MACHINE, container_id: id(n), session_id: `talk-${n}`, agent_id: null, role, started_at: AT, last_chunk_at: AT, state: { kind: "waiting", at: AT }, continues: null, status: null, open_questions: [] });

const S4 = { n: 4, project: WEB, name: "ログインの改善" };
const S8 = { n: 8, project: FACTORY, name: "直し" };

function feedOf(sessions: readonly Made[], over: object = {}): SessionFeed {
  const containers = sessions.map(containerOf);
  const rows = listSessions({ machines: [machine], sessions: sessions.map((one) => ({ ...rowOf(one), given_name: one.name })), containers, now: NOW } as never);
  return {
    ...NO_FEED, kind: "ready", projectsRead: "read", machines: [machine], containers, rows,
    projects: [{ project_id: WEB, team_id: "team_a", name: "acme-web" }, { project_id: FACTORY, team_id: "team_a", name: "acme-factory" }],
    repositories: [{ project_id: WEB, github_repo: "acme/web", primary: true }],
    ...over,
  } as unknown as SessionFeed;
}

type Reply = (items: readonly Record<string, unknown>[]) => Response;
const sentOk: Reply = () => Response.json([{ ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } }]);
let root: Root | null = null;
let host: HTMLElement;

type Setup = { feed?: SessionFeed; path?: string; online?: boolean; flag?: boolean; reply?: Reply; failing?: boolean; broken?: boolean };

function Broken(): never {
  throw new RangeError(MARK);
}

/** エラーの表示と、ほかの入力欄のあるページを開く */
function open({ feed = feedOf([S4]), path = `/p/${WEB}/settings`, online = true, flag = true, reply = sentOk, failing = true, broken = false }: Setup = {}) {
  const calls: { name: string; items: Record<string, unknown>[] }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const items = JSON.parse(String(init?.body)) as Record<string, unknown>[];
    const name = String(url).split("/v1/")[1]!.replace("/", ".");
    calls.push({ name, items });
    // 送る前に、時刻を合わせるために読む一覧
    if (name !== "local_inputs.create") return Response.json(items.map(() => ({ ok: true, items: [], next_cursor: null })), { headers: { date: new Date(NOW).toUTCString() } });
    return reply(items);
  });
  const sender = createGuardedSender({ baseUrl: "https://api.example.invalid", fetch: fetch as never, session: async () => SESSION, check: async () => null });
  const deps = { sender: () => sender, connectivity: { online: () => online, subscribe: () => () => {} }, clock: { epochMs: () => NOW } } as unknown as AppDeps;
  const state = { kind: "ready", api: { opened: SESSION, session: async () => SESSION, refresh: async () => false }, relogin: async () => {}, self: { kind: "ok", user: { id: "usr_a", display_name: "acme" } } } as unknown as ReadyState;
  const messages = createSystemMessages(() => window.localStorage);
  const page = (
    <>
      <AccountMenu name="acme" teams={[]} attention={[]} signout={null} />
      <input aria-label="ほかの欄" defaultValue={MARK} />
      {failing ? <ErrorNotice code="unavailable" /> : null}
    </>
  );
  const router = createMemoryRouter([{ element: <ProblemReport deps={deps} state={state} />, children: [{ path: "*", element: broken ? <Broken /> : page, errorElement: <FrameFailed reload={() => {}} /> }] }], { initialEntries: [path] });
  const draw = (next: SessionFeed) =>
    act(() =>
      root!.render(
        <I18nContext value={i18n}>
          <FeatureFlagsContext value={new Map([["problem_report", flag]])}>
            <SystemMessagesContext value={messages}>
              <SessionFeedContext value={next}>
                <DeviceContext value={DEVICE}>
                  <RouterProvider router={router} />
                </DeviceContext>
              </SessionFeedContext>
            </SystemMessagesContext>
          </FeatureFlagsContext>
        </I18nContext>,
      ),
    );
  root = createRoot(host);
  draw(feed);
  return { calls, messages, draw };
}

const dialog = () => host.querySelector("dialog");
const openFromError = () => click(host.querySelector('[data-state="error"] button'));
const field = () => dialog()!.querySelector("textarea");
const sendButton = () => buttonNamed(dialog()!, "伝える")!;
const part = (name: string) => dialog()!.querySelector(`[data-part="${name}"]`)?.textContent;
const box = (item: string) => dialog()!.querySelector<HTMLInputElement>(`[data-item="${item}"] input`)!;
const raw = () => part("report-raw")!;
const stateIn = (message: string) => JSON.parse(splitReport(message)!.state.split("[フロントの状態] ")[1]!) as Record<string, unknown>;
const pick = (value: string) =>
  act(() => {
    const select = dialog()!.querySelector("select")!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
const sentText = (calls: { name: string; items: Record<string, unknown>[] }[]) => {
  const call = calls.find(({ name }) => name === "local_inputs.create");
  return call === undefined ? undefined : (call.items[0]!["answers"] as string[])[0]!;
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  rememberServiceVersion("2026.12.27-0110+0123456789ab");
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { locks: { request: (_name: string, ...rest: unknown[]) => (rest.at(-1) as (lock: object) => Promise<unknown>)({}) } }));
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  forgetFrontFailures();
  rememberServiceVersion(undefined);
  localStorage.clear();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("送る", () => {
  it("どれも外さずに送ると、見せたとおりの文が、4 つの種類の全部とプロジェクトの名前を添えて、選んだセッションに届く", async () => {
    apiFailureRecorder("projects.get")({ status: 503, reason: "unavailable" });
    const { calls, messages } = open();
    openFromError();
    const shown = raw();
    click(sendButton());
    await until(() => expect(messages.snapshot()).toHaveLength(1));
    // 読む操作のほかに呼ぶのは、会話の文を送る操作だけ
    const written = calls.filter(({ name }) => !/\.(list|get)$/.test(name));
    expect(written.map(({ name }) => name)).toEqual(["local_inputs.create"]);
    expect(written[0]!.items[0]).toMatchObject({ machine_id: MACHINE, container_id: id(4), session_id: "talk-4", question_id: null, feature: "problem_report" });
    expect(sentText(calls)).toBe(shown);
    expect(splitReport(shown)!.said).toBe(`${LEAD}\nこのエラーを調べてください`);
    expect(stateIn(shown)).toEqual({
      at: AT.replace(".000", ""),
      page: { route: "/p/:projectId/settings", name: i18n.t("routes.projectSettings.title") },
      place: { project: "acme-web", repository: "acme/web" },
      errors: [{ code: "unavailable", text: i18n.t("errors.reason.unavailable") }],
      api_failures: [{ operation: "projects.get", status: 503, reason: "unavailable", count: 1, first: AT.replace(".000", ""), last: AT.replace(".000", "") }],
      versions: { web: "2026.12.27-0110+0123456789ab", runtime: "2026.1226.2230" },
    });
    expect(dialog()).toBeNull();
    expect(messages.snapshot()[0]).toMatchObject({ title: "S4 ログインの改善 に伝えました", record: { targets: [{ machine_id: MACHINE, session_id: id(4) }] } });
  });

  it.each(["page", "place", "errors", "api_failures", "notice_presses", "versions"])("%s を外すと、送る文から消え、ほかは残る", async (item) => {
    rememberNoticePresses([{ at: NOW, windows: 2, focus: ["NotAllowedError"], opened: "opened" }]);
    apiFailureRecorder("projects.get")({ status: 503, reason: "unavailable" });
    const { calls } = open();
    openFromError();
    const before = Object.keys(stateIn(raw()));
    click(box(item));
    click(sendButton());
    await until(() => expect(sentText(calls)).toBeDefined());
    expect(Object.keys(stateIn(sentText(calls)!))).toEqual(before.filter((key) => key !== item));
  });

  it("応答の本文・ほかの入力欄の文・ページの ID は、送る文のどこにも無い", async () => {
    const send = createGuardedSender({ baseUrl: "https://api.example.invalid", fetch: async () => Response.json({ type: "about:blank", status: 503, reason: MARK, detail: MARK }, { status: 503 }), session: async () => SESSION, check: async () => null });
    await send({ name: "waiting_counts.get", items: [{ text: MARK }] });
    // 拾う所が応答の中身を渡してしまっても、写す形が落とす
    apiFailureRecorder("projects.get")({ status: 503, reason: MARK, detail: MARK, items: [MARK] } as never);
    open();
    openFromError();
    expect(stateIn(raw())["api_failures"]).toHaveLength(2);
    expect(raw()).not.toContain("MARK");
    expect(raw()).not.toContain(WEB);
  });

  it.each(["/clear", "!ls", "/compact 残す"])("%s と書いても、送る文は決まった 1 行目で始まり、許す命令にならない", async (text) => {
    expect([null, "clear", "compact"]).toContain(parseBuiltinCommand(text)?.command ?? null);
    const { calls } = open();
    openFromError();
    typeInto(field(), text);
    click(sendButton());
    await until(() => expect(sentText(calls)).toBeDefined());
    expect(sentText(calls)!.split("\n").slice(0, 2)).toEqual([LEAD, text]);
    expect(parseBuiltinCommand(sentText(calls)!)).toBeNull();
  });

  it("送れなかったら、文と外したものを残して理由を出し、もう一度送れる", async () => {
    let fails = true;
    const { calls, messages } = open({ reply: (items) => (fails ? Response.json([{ ok: false, status: 409, reason: "local_machine_read_only" }]) : sentOk(items)) });
    openFromError();
    typeInto(field(), "直りません");
    click(box("versions"));
    click(sendButton());
    await until(() => expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain("送れませんでした"));
    expect([field()!.value, box("versions").checked]).toEqual(["直りません", false]);
    fails = false;
    click(sendButton());
    await until(() => expect(messages.snapshot()).toHaveLength(1));
    expect(calls.filter(({ name }) => name === "local_inputs.create")).toHaveLength(2);
  });
});

describe("送れない間", () => {
  it("エラーも API の失敗も添えないなら、書くまで送れない", () => {
    open();
    openFromError();
    expect(sendButton().disabled).toBe(false);
    click(box("errors"));
    expect([sendButton().disabled, part("report-reason")]).toEqual([true, "何が起きたかを書くと送れます。"]);
    typeInto(field(), "一覧に出ない");
    expect(sendButton().disabled).toBe(false);
  });

  it("書ける長さは、添えるものを引いた残りで、超えると送れない", () => {
    open();
    openFromError();
    const left = Number(/\d+/.exec(part("report-left")!)![0]);
    typeInto(field(), "あ".repeat(left));
    expect([raw().length, sendButton().disabled]).toEqual([4000, false]);
    typeInto(field(), "あ".repeat(left + 1));
    expect([sendButton().disabled, part("report-reason")?.startsWith("長すぎます")]).toEqual([true, true]);
  });

  it.each([
    ["読み込み中", { feed: NO_FEED }, "セッションを読み込んでいます…", ""],
    ["動いているセッションが無い", { feed: feedOf([{ ...S4, state: "stopped" }, { ...S8, role: "conductor" }]) }, "動いているセッションがありません", "セッションを始める"],
    ["つながらない", { online: false }, "オフラインです", ""],
  ] as const)("%sときは、理由を出し、文は書ける", (_name, setup, reason, button) => {
    open(setup);
    openFromError();
    expect(dialog()!.textContent).toContain(reason);
    expect(sendButton().disabled).toBe(true);
    if (button !== "") expect(buttonNamed(dialog()!, button)).toBeDefined();
    typeInto(field(), "書けます");
    expect(field()!.value).toBe("書けます");
  });
});

describe("伝えるセッション", () => {
  it("違うプロジェクトのセッションを選ぶと、名前が初めから外れて文にも出ず、入れ直せば載る。戻すと入る", () => {
    open({ feed: feedOf([S4, S8]) });
    openFromError();
    expect(box("place").checked).toBe(true);
    pick(`${MACHINE}/${id(8)}`);
    expect(box("place").checked).toBe(false);
    expect(raw()).not.toMatch(/acme-web|acme\/web|place/);
    expect(part("report-elsewhere")).toContain("初めから除外しています");
    click(box("place"));
    expect(stateIn(raw())["place"]).toEqual({ project: "acme-web", repository: "acme/web" });
    pick(`${MACHINE}/${id(4)}`);
    expect([box("place").checked, part("report-elsewhere")]).toEqual([true, undefined]);
  });

  const S5 = { ...S4, n: 5 };
  it.each([
    ["前に伝えたセッションを先に選ぶ", [S4, S8], 8, `/m/${MACHINE}/c/${id(4)}/sessions/talk-4`, `${MACHINE}/${id(8)}`],
    ["無ければ、今見ている会話を選ぶ", [S4, S5], 9, `/m/${MACHINE}/c/${id(5)}/sessions/talk-5`, `${MACHINE}/${id(5)}`],
    ["どちらも無ければ、同じプロジェクトのただ 1 つのものを選ぶ", [S4, S8], null, `/p/${WEB}/settings`, `${MACHINE}/${id(4)}`],
    ["同じプロジェクトに 2 つあれば、本人に選ばせる", [S4, S5], null, `/p/${WEB}/settings`, ""],
  ] as const)("%s", (_name, sessions, told, path, chosen) => {
    if (told !== null) localStorage.setItem("nd.report-told", `${MACHINE}/${id(told)}`);
    open({ feed: feedOf(sessions), path });
    openFromError();
    expect(dialog()!.querySelector("select")!.value).toBe(chosen);
    expect(sendButton().disabled).toBe(chosen === "");
  });

  it("選んだセッションが止まると、ほかのセッションへ替えずに選び直させる", () => {
    const { draw } = open({ feed: feedOf([S4, S8]) });
    openFromError();
    draw(feedOf([S8]));
    expect([dialog()!.querySelector("select")!.value, sendButton().disabled]).toEqual(["", true]);
  });
});

describe("入口と片付け", () => {
  it("開いている間に起きた失敗で、見ている中身を変えない", () => {
    const { draw } = open();
    openFromError();
    const before = raw();
    apiFailureRecorder("teams.list")({ status: 500, reason: "internal" });
    draw(feedOf([S4], { machines: [{ ...machine, runtime_version: "9.9.9" }] }));
    expect(raw()).toBe(before);
  });

  it("メニューからも同じダイアログが開き、トグルが Off なら、どこにも入口を出さない", () => {
    open({ failing: false });
    click(host.querySelector('button[data-nav="account"]'));
    click(buttonNamed(host, "問題を伝える"));
    expect(dialog()!.textContent).toContain("出ているエラー: ありません");
    act(() => root!.unmount());
    open({ flag: false });
    click(host.querySelector('button[data-nav="account"]'));
    expect(host.textContent).not.toContain("問題を伝える");
  });

  it("枠まで描けなかったときの表示からも開き、送ったことを出す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { calls } = open({ broken: true });
    const button = buttonNamed(host, "問題を伝える");
    click(button);
    expect(stateIn(raw())["errors"]).toContainEqual({ code: "RangeError" });
    click(sendButton());
    await until(() => expect(sentText(calls)).toBeDefined());
    await until(() => expect(host.querySelector(".nd-toasts")?.textContent).toContain("S4 ログインの改善 に伝えました"));
    vi.restoreAllMocks();
  });

  it("閉じても書きかけの文を残し、サインアウトすると、文と前に伝えた先が消える", async () => {
    const { messages } = open();
    openFromError();
    click(sendButton());
    await until(() => expect(messages.snapshot()).toHaveLength(1));
    openFromError();
    typeInto(field(), "書きかけ");
    click(buttonNamed(dialog()!, "やめる"));
    openFromError();
    expect(field()!.value).toBe("書きかけ");
    const kept = () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]);
    expect(kept()).toContain("書きかけ");
    expect(kept()).toContain("nd.report-told");
    signoutPortOf({ win: window, config: {}, auth: {}, apiFetch: vi.fn(), loginStore: {}, connectivity: {}, channel: null, log: {} } as unknown as SignoutPortDeps).forgetMemory();
    expect(kept()).not.toContain("書きかけ");
    expect(kept()).not.toContain("nd.report-told");
  });
});

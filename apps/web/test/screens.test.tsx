import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import noticesListDoc from "@nd-factory/contracts/generated/dummy/notices.list.json";
import stoppedIssuesListDoc from "@nd-factory/contracts/generated/dummy/stopped_issues.list.json";
import sprintsListDoc from "@nd-factory/contracts/generated/dummy/sprints.list.json";
import organizersListDoc from "@nd-factory/contracts/generated/dummy/organizers.list.json";
import projectsListDoc from "@nd-factory/contracts/generated/dummy/projects.list.json";
import { SAMPLE_SELF_ID } from "@nd-factory/contracts/operations";
import { act } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, type AppDeps, type FrameSource, frameStateOf, SCREENS, teamLinksOf, useFrameData } from "../src/app/App.tsx";
import type { FrameState } from "../src/app/operations.ts";
import { frameClientOf, type RouteClient, type RouteParams, type ScreenIo } from "../src/app/operations.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { ApprovalsScreen } from "../src/screens/approvals.tsx";
import type { RouteId } from "../src/routes/route-table.ts";
import type { BootState } from "../src/app/boot.ts";
import { createI18n } from "../src/i18n/context.ts";
import { ROUTES } from "../src/routes/route-table.ts";
import { createAppRouter } from "../src/routes/router.tsx";
import { BootIdentity } from "../src/screens/me.tsx";
import { SigninScreen } from "../src/screens/signin.tsx";
import { DEVICE_PARTS } from "../src/app/device.ts";
import type { ApiReply, ApiSender } from "../src/offline/api-transport.ts";
import { CATALOG } from "../src/ui/catalog.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// 起動が返す API の出所の作り物。送信の口は組み立ての作り物が持つので、ここは読まれない
const API = { baseUrl: "https://api.example.com", session: async () => null, opened: { userId: "u", fingerprint: "f" }, refresh: async () => false };

const ROW = { id: "sub-1", created_at: "2026-01-02T23:30:00.000Z" };

afterEach(unmountAll);

const settle = () => act(async () => {});

function deps(over: Partial<AppDeps> = {}): AppDeps {
  return {
    i18n: createI18n("ja", "UTC", () => Date.parse("2026-01-03T00:00:00.000Z")),
    connectivity: { online: () => true, subscribe: () => () => {} },
    sender: () => async () => ({ kind: "aborted", reason: "session" }),
    reload: vi.fn(),
    components: CATALOG,
    device: DEVICE_PARTS,
    ...over,
  };
}

describe("機能の画面の表", () => {
  // 仮の画面（placeholder.tsx）を消し、R1 のほかのルートがすべて機能の画面を持つ（#28 の受け入れ条件 27）
  it("R1 のほかのルートはすべて、表に機能の画面を持つ", () => {
    const missing = ROUTES.filter((r) => r.id !== "R1" && SCREENS[r.id as Exclude<RouteId, "R1">] === undefined).map((r) => r.id);
    expect(missing).toEqual([]);
    expect(Object.keys(SCREENS).sort()).toEqual(ROUTES.filter((r) => r.id !== "R1").map((r) => r.id).sort());
  });

  it("画面の置き場に仮の画面のモジュールが無い", () => {
    const modules = Object.keys(import.meta.glob("../src/screens/**/*.tsx"));
    expect(modules.filter((path) => /placeholder/i.test(path))).toEqual([]);
  });
});

describe("サインインの画面と自分の設定", () => {
  // 選択肢は設定の値の idps だけから出す（#4 の受け入れ条件 2・39）
  it("サインインの選択肢は idps の IdP だけで、押した IdP を渡す", () => {
    const onSignin = vi.fn();
    const both = render(<SigninScreen idps={["google", "github"]} onSignin={onSignin} offline={false} />).host;
    expect([...both.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Google でサインイン", "GitHub でサインイン"]);
    click(buttonNamed(both, "GitHub でサインイン"));
    click(buttonNamed(both, "Google でサインイン"));
    expect(onSignin.mock.calls).toEqual([["github"], ["google"]]);

    const googleOnly = render(<SigninScreen idps={["google"]} onSignin={onSignin} offline={false} />).host;
    expect([...googleOnly.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Google でサインイン"]);
    expect(googleOnly.textContent).not.toContain("GitHub");
  });

  it("サインインのボタンは、オフラインでは押せず理由を出す", () => {
    const { host } = render(<SigninScreen idps={["google"]} onSignin={() => {}} offline />);
    expect(buttonNamed(host, "Google でサインイン")?.disabled).toBe(true);
    expect(host.textContent).toContain("つながると使えます");
  });

  it("本番の mode の利用者の表示は、起動が読んだ利用者の ID と、利用者の時刻帯の日時を出す", () => {
    const utc = render(<BootIdentity self={{ kind: "ok", user: ROW }} />, { timeZone: "UTC" });
    const tokyo = render(<BootIdentity self={{ kind: "ok", user: ROW }} />, { timeZone: "Asia/Tokyo" });
    expect(utc.host.textContent).toContain("sub-1");
    expect(utc.host.querySelector("time")?.getAttribute("datetime")).toBe(ROW.created_at);
    expect(utc.host.querySelector("time")?.textContent).toContain("2026/01/02");
    expect(tokyo.host.querySelector("time")?.textContent).toContain("2026/01/03");
  });

  it("読めなければ理由の文を出し、受けた値を HTML として読まない", () => {
    const { host } = render(<BootIdentity self={{ kind: "error", reason: "store_unavailable" }} />);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("保存先を利用できません");
    const injected = render(<BootIdentity self={{ kind: "ok", user: { ...ROW, id: "<img src=x>" } }} />);
    expect(injected.host.querySelector("img")).toBeNull();
  });
});

describe("ルーター", () => {
  const router = (path: string) =>
    createAppRouter(
      (r) => <p data-route={r.id}>{r.id}</p>,
      null,
      (routes) => createMemoryRouter(routes, { initialEntries: [path] }),
    );

  it.each(ROUTES.map((r) => [r.path.replace(/:\w+/g, "x_1"), r.id]))("%s は %s", async (path, id) => {
    const { host } = render(null);
    const target = router(path);
    const host2 = document.createElement("div");
    host.append(host2);
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(host2);
    await act(async () => root.render(<RouterProvider router={target} />));
    expect(host2.querySelector("[data-route]")?.getAttribute("data-route")).toBe(id);
    act(() => root.unmount());
  });

  it("枠まで描けなければ、React Router の既定の英語の文でなく、渡した表示を出す（#584）", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const Broken = (): never => {
      throw new TypeError("e.filter is not a function");
    };
    const target = createAppRouter(
      () => <Broken />,
      <p data-failed="" />,
      (routes) => createMemoryRouter(routes, { initialEntries: ["/approvals"] }),
    );
    const host = document.createElement("div");
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(host);
    await act(async () => root.render(<RouterProvider router={target} />));
    expect(host.querySelector("[data-failed]")).not.toBeNull();
    expect(host.textContent).not.toContain("Unexpected Application Error");
    act(() => root.unmount());
    quiet.mockRestore();
  });

  it("表に無い path は、履歴を置き換えて / へ移る", async () => {
    const target = router("/nowhere");
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<RouterProvider router={target} />));
    expect(target.state.location.pathname).toBe("/");
    expect(target.state.historyAction).toBe("REPLACE");
    act(() => root.unmount());
  });
});

describe("App", () => {
  const draw = async (state: BootState, over: Partial<AppDeps> = {}) => {
    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(host);
    await act(async () => root.render(<App deps={deps(over)} state={state} />));
    await settle();
    return { host, done: () => (act(() => root.unmount()), host.remove()) };
  };
  const noop = async () => {};

  it("起動の途中の状態を描き分け、html の lang を決まった言語にする", async () => {
    const reload = vi.fn();
    const unavailable = await draw({ kind: "config_unavailable" }, { reload });
    expect(unavailable.host.querySelector('[data-reason="config_unavailable"]')).not.toBeNull();
    click(buttonNamed(unavailable.host, "もう一度"));
    expect(reload).toHaveBeenCalledTimes(1);
    expect(document.documentElement.lang).toBe("ja");
    unavailable.done();

    const waiting = await draw({ kind: "login_waiting" });
    expect(waiting.host.textContent).toContain("ログインの設定を待っています");
    waiting.done();

    const signinWith = vi.fn(noop);
    const signin = await draw({ kind: "signin", idps: ["google"], signin: signinWith });
    expect(signin.host.querySelector('[role="alert"]')).toBeNull();
    click(buttonNamed(signin.host, "Google でサインイン"));
    expect(signinWith).toHaveBeenCalledWith("google");
    signin.done();

    // サインインを確定できなかったとき（#4 の受け入れ条件 74）
    const rejected = await draw({ kind: "signin", idps: ["google"], signin: noop, failed: true });
    expect(rejected.host.querySelector('[role="alert"]')?.textContent).toBe("サインインを終えられませんでした。もう一度サインインしてください");
    rejected.done();

    const unrestored = await draw({ kind: "restore_unavailable" }, { reload });
    click(buttonNamed(unrestored.host, "もう一度"));
    expect(reload).toHaveBeenCalledTimes(2);
    unrestored.done();

    const returning = await draw({ kind: "returning", target: "return:link" });
    expect(returning.host.textContent).toContain("戻り先を処理しています");
    returning.done();

    const failed = await draw({ kind: "returning", target: "return:signin", error: "login_failed", retry: noop });
    expect(failed.host.querySelector('[data-reason="login_failed"]')).not.toBeNull();
    failed.done();
  });

  it("ready は枠の中に画面を出し、R1 を開くと idps の選択肢でサインインし直せる", async () => {
    window.history.replaceState(null, "", "/me");
    const ready = await draw({ kind: "ready", self: { kind: "ok", user: ROW }, idps: ["google"], relogin: noop, api: API });
    expect(ready.host.querySelector("main h1")?.textContent).toBe("自分の設定");
    await vi.waitFor(() => expect(ready.host.textContent).toContain("sub-1"));
    ready.done();
    window.history.replaceState(null, "", "/");

    window.history.replaceState(null, "", "/signin");
    const relogin = vi.fn(noop);
    const again = await draw({ kind: "ready", self: { kind: "ok", user: ROW }, idps: ["google"], relogin, api: API });
    click(buttonNamed(again.host, "Google でサインイン"));
    expect(relogin).toHaveBeenCalledWith("google");
    again.done();
    window.history.replaceState(null, "", "/");
  });

  it("枠のバッジは waiting_counts.get の結果から出し、読めなければ出さない", async () => {
    window.history.replaceState(null, "", "/me");
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, idps: ["google" as const], relogin: noop, api: API };
    const counts: ApiSender = async () => ({
      kind: "response",
      status: 200,
      result: { ok: true, results: [{ ok: true, item: { waiting: 3, stopped: 120 } }] as never },
      retryAfter: null,
      date: null,
      owner: { userId: "u", fingerprint: "f" },
    });
    const frameSend = vi.fn(counts);
    const sender = vi.fn(() => frameSend);
    const shown = await draw(ready, { sender });
    await vi.waitFor(() => expect(shown.host.querySelector('[data-nav="approvals"] [data-count]')?.textContent).toBe("3"));
    expect(frameSend.mock.calls.filter(([call]) => call.name === "waiting_counts.get").map(([call]) => call.items)).toEqual([[{}]]);
    // 送信の口は、起動が返した API の出所から作る
    expect(sender).toHaveBeenCalledWith(API);
    shown.done();

    const hidden = await draw(ready);
    expect(hidden.host.querySelector("[data-count]")).toBeNull();
    hidden.done();
    window.history.replaceState(null, "", "/");
  });

  it("枠のバッジは、つながっていないあいだは読まず、つながりが戻ったら読み直す", async () => {
    window.history.replaceState(null, "", "/me");
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, idps: ["google" as const], relogin: noop, api: API };
    let online = false;
    const listeners = new Set<() => void>();
    const connectivity = {
      online: () => online,
      subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
    };
    const frameSend = vi.fn<ApiSender>(async () => ({
      kind: "response",
      status: 200,
      result: { ok: true, results: [{ ok: true, item: { waiting: 2, stopped: 1 } }] as never },
      retryAfter: null,
      date: null,
      owner: { userId: "u", fingerprint: "f" },
    }));
    const view = await draw(ready, { connectivity, sender: () => frameSend });
    expect(frameSend).not.toHaveBeenCalled();
    expect(view.host.querySelector("[data-count]")).toBeNull();
    await act(async () => {
      online = true;
      for (const l of listeners) l();
    });
    await vi.waitFor(() => expect(view.host.querySelector('[data-nav="approvals"] [data-count]')?.textContent).toBe("2"));
    expect(frameSend.mock.calls.filter(([call]) => call.name === "waiting_counts.get")).toHaveLength(1);
    view.done();
    window.history.replaceState(null, "", "/");
  });

  it("言語を替えると、画面の文言が翻訳のファイルの文に変わる", async () => {
    const view = await draw({ kind: "login_waiting" }, { i18n: createI18n("en", "UTC", () => 0) });
    expect(view.host.textContent).toContain("Waiting for sign-in");
    expect(document.documentElement.lang).toBe("en");
    view.done();
  });
});

describe("useFrameData", () => {
  const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000000a";
  const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000000b";
  const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-0000000000a1";
  const OWNER = { userId: "u", fingerprint: "f" };
  const reply = (results: unknown[]) => ({
    kind: "response" as const,
    status: 200,
    result: { ok: true as const, results: results as never },
    retryAfter: null,
    date: null,
    owner: OWNER,
  });
  const listPage = (items: unknown[], next: string | null = null) => reply([{ ok: true, items, next_cursor: next }]);

  // 枠の 3 つの操作に答える送信の口。teams.list は 2 ページに分け、対象のチームの行を 2 ページ目に置く
  const sender = (over: Partial<Record<string, ApiSender>> = {}) =>
    vi.fn<ApiSender>(async (call) => {
      const own = over[call.name];
      if (own !== undefined) return own(call);
      const cursor = (call.items[0] as { cursor?: string }).cursor;
      switch (call.name) {
        case "waiting_counts.get":
          return reply([{ ok: true, item: { waiting: 2, stopped: 1 } }]);
        case "teams.list":
          return cursor === undefined
            ? listPage([{ team_id: TEAM_A, name: "acme", my_role: "owner" }], "c-1")
            : listPage([{ team_id: TEAM_B, name: "acme-lab", my_role: "member" }]);
        case "projects.list":
          return listPage([{ project_id: PROJECT, team_id: TEAM_A, name: "acme-web" }]);
        default:
          return { kind: "aborted", reason: "session" };
      }
    });

  // 描いた枠の状態を外へ渡す。Ready と同じく、読み出しはルートを替えても残る 1 つの部品が持ち、ルートの値は描き直しで替える
  function probe(send: ApiSender, route: RouteId, params: RouteParams) {
    const client = frameClientOf(send);
    const seen: { frame: FrameState | null } = { frame: null };
    function Probe({ route: r, params: p }: { route: RouteId; params: RouteParams }) {
      seen.frame = frameStateOf(useFrameData(client, r === "R1", true), r, p);
      return null;
    }
    const view = render(<Probe route={route} params={params} />);
    return { seen, move: (r: RouteId, p: RouteParams) => view.rerender(<Probe route={r} params={p} />) };
  }

  it("場所の一覧を枠の操作の結果から作る", async () => {
    const { seen } = probe(sender(), "R3", { projectId: PROJECT });
    await vi.waitFor(() => expect(seen.frame?.places).toHaveLength(3));
    expect(seen.frame?.places).toEqual([
      { to: `/t/${TEAM_A}`, name: "acme" },
      { to: `/p/${PROJECT}`, name: "acme-web", nested: true },
      { to: `/t/${TEAM_B}`, name: "acme-lab" },
    ]);
  });

  it("前に開いたチームと役割が違っても、対象のチームの役割を渡す。対象の行が 2 ページ目にあっても読んでから決める", async () => {
    const { seen, move } = probe(sender(), "R9", { teamId: TEAM_A });
    await vi.waitFor(() => expect(seen.frame?.role(null)).toBe("owner"));
    move("R11", { teamId: TEAM_B });
    expect(seen.frame?.role(null)).toBe("member");
    // R8 は、前に開いた R9・R11 のチームでなく、プロジェクトの割り当て先のチームで決める
    move("R8", { projectId: PROJECT });
    expect(seen.frame?.role({ team_id: TEAM_B })).toBe("member");
    expect(seen.frame?.role({ team_id: TEAM_A })).toBe("owner");
    expect(seen.frame?.role(null)).toBe("unknown");
  });

  it("一覧はチームを名前順、その下にプロジェクトを名前順に並べ、チームの見えないプロジェクトを最後に置く", () => {
    const team = (team_id: string, name: string) => ({ team_id, name, my_role: "owner" });
    const project = (project_id: string, team_id: string, name: string) => ({ project_id, team_id, name });
    const source = {
      counts: null,
      teams: [team("t-b", "beta"), team("t-a", "acme")],
      projects: [project("p-x", "t-x", "alone"), project("p-2", "t-a", "web"), project("p-1", "t-a", "api"), project("p-3", "t-b", "lab")],
    } as unknown as FrameSource;
    expect(frameStateOf(source, "R2", {}).places?.map((p) => `${p.nested ? "- " : ""}${p.name}`)).toEqual(["acme", "- api", "- web", "beta", "- lab", "alone"]);
  });

  it("管理の画面の行き先は、開いているチームの持ち主にだけ出す", () => {
    const teams = [{ team_id: TEAM_A, name: "acme", my_role: "owner" }, { team_id: TEAM_B, name: "acme-lab", my_role: "member" }] as unknown as FrameSource["teams"];
    const links = teamLinksOf({ teams }, "R12", { teamId: TEAM_A });
    expect(links?.name).toBe("acme");
    expect(links?.links.map((l) => [l.to, l.current])).toEqual([
      [`/t/${TEAM_A}`, false],
      [`/t/${TEAM_A}/execution`, false],
      [`/t/${TEAM_A}/usage`, true],
      [`/t/${TEAM_A}/audit`, false],
    ]);
    expect(teamLinksOf({ teams }, "R9", { teamId: TEAM_B })).toBeNull();
    expect(teamLinksOf({ teams }, "R16", {})).toBeNull();
    expect(teamLinksOf({ teams: null }, "R9", { teamId: TEAM_A })).toBeNull();
  });

  it("teams.list の全ページを読むまでは役割を unknown にする", async () => {
    let release: (() => void) | undefined;
    const second = new Promise<void>((resolve) => (release = resolve));
    const send = sender({
      "teams.list": async (call) => {
        if ((call.items[0] as { cursor?: string }).cursor === undefined) {
          return listPage([{ team_id: TEAM_A, name: "acme", my_role: "owner" }], "c-1");
        }
        await second;
        return listPage([{ team_id: TEAM_B, name: "acme-lab", my_role: "member" }]);
      },
    });
    const { seen } = probe(send, "R9", { teamId: TEAM_A });
    await vi.waitFor(() => expect(seen.frame?.places).toEqual([{ to: `/p/${PROJECT}`, name: "acme-web" }]));
    expect(seen.frame?.role(null)).toBe("unknown");
    await act(async () => release?.());
    await vi.waitFor(() => expect(seen.frame?.role(null)).toBe("owner"));
  });

  it("読めないときは場所の一覧と役割を出さない", async () => {
    const down: ApiSender = async () => ({ kind: "network", owner: OWNER });
    const { seen } = probe(sender({ "teams.list": down, "projects.list": down, "waiting_counts.get": down }), "R9", { teamId: TEAM_A });
    await settle();
    expect(seen.frame?.places).toBeNull();
    expect(seen.frame?.role(null)).toBe("unknown");
  });

  it("画面を移ってもチームを読み直さずに残し、つながっていなくてもアカウント欄とチームの切り替えに出す", async () => {
    window.history.replaceState(null, "", `/t/${TEAM_A}`);
    let online = true;
    const listeners = new Set<() => void>();
    const connectivity = {
      online: () => online,
      subscribe: (l: () => void) => (listeners.add(l), () => void listeners.delete(l)),
    };
    const send = sender();
    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(host);
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, idps: ["google" as const], relogin: async () => {}, api: API };
    await act(async () => root.render(<App deps={deps({ connectivity, sender: () => send })} state={ready} />));
    const open = (menu: string) => click(host.querySelector(`.${menu} > button`));
    const teamLink = (name: string) => [...host.querySelectorAll(".nd-account a")].find((a) => a.textContent === name);
    open("nd-account");
    await vi.waitFor(() => expect(teamLink("acme-lab")).toBeDefined());
    const reads = (name: string) => send.mock.calls.filter(([call]) => call.name === name).length;
    const before = { teams: reads("teams.list"), projects: reads("projects.list") };

    // つながりが切れた後に、アカウント欄から別の画面へ移る
    await act(async () => {
      online = false;
      for (const l of listeners) l();
    });
    click(teamLink("acme-lab"));
    await settle();
    expect(window.location.pathname).toBe(`/t/${TEAM_B}`);
    open("nd-account");
    expect(teamLink("acme")).toBeDefined();
    open("nd-teams");
    expect([...host.querySelectorAll(".nd-teams li button")].map((e) => e.textContent)).toEqual(["すべてのチーム", "acme", "acme-lab"]);
    expect({ teams: reads("teams.list"), projects: reads("projects.list") }).toEqual(before);

    act(() => root.unmount());
    host.remove();
    window.history.replaceState(null, "", "/");
  });

  it("サインインの画面では枠の操作を読まない", async () => {
    const send = sender();
    probe(send, "R1", {});
    await settle();
    expect(send).not.toHaveBeenCalled();
  });
});

// ---- 画面のテストの共通の作り物 ----

const OWNER_SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const replyOf = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: OWNER_SESSION,
});

// Web Locks の作り物。書き込みの送信中の記録のロックに使う
function installLocks() {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
}

function chatIo(device: ScreenDevice | null = null, now = NOW): ScreenIo {
  return {
    online: () => true,
    readTime: async () => null,
    device,
    auth: {
      current: () => OWNER_SESSION,
      isCurrent: async () => true,
      refresh: async () => false,
      signin: async () => {},
      sessionEnded: async () => {},
    },
    clock: { epochMs: () => now } as ScreenIo["clock"],
  };
}

const ORGANIZERS = (organizersListDoc as unknown as { normal: [{ items: { organizer_id: string; state: string; created_by: string }[] }] }).normal[0].items;
const listReply = (items: unknown[]) => [{ ok: true, items, next_cursor: null }];
const FRAME = { places: null, projectTeams: null, teams: null, role: () => "unknown" as const };
// 非同期の段（Web Crypto の要約など）を挟む処理が終わるまで、描き直しを流しながら待つ
async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    try {
      check();
      return;
    } catch {
      // まだ終わっていない
    }
  }
  check();
}

// ---- R16 承認待ちの一覧（#28 の Task 13） ----

type ByProject = { byProject: Record<string, [{ items: Record<string, unknown>[] }]> };
type Item = { project_ids?: string[] };

const rowsByProject = (doc: unknown, item: Item) => (doc as ByProject).byProject[item.project_ids![0]!]![0].items;
const allRows = (doc: unknown) => Object.values((doc as ByProject).byProject).flatMap((v) => v[0].items);
const NOTICES = (noticesListDoc as unknown as { normal: [{ items: Record<string, unknown>[] }] }).normal[0].items;
const PROJECT_ROWS = (projectsListDoc as unknown as { normal: [{ items: unknown[] }] }).normal[0].items as { project_id: string; team_id: string; name: string }[];
const WAITING = allRows(approvalsListDoc).sort(
  (a, b) => Date.parse(a["waiting_since"] as string) - Date.parse(b["waiting_since"] as string),
);
const idOfWaiting = (row: Record<string, unknown>) => row["approval_id"] as string;

type R16Options = { fail?: (name: string, project: string) => boolean; empty?: readonly string[]; device?: ScreenDevice; now?: number; self?: string | null };

function approvalsScreen(options: R16Options = {}) {
  const calls: { name: string; items: readonly Record<string, unknown>[] }[] = [];
  const docs: Record<string, unknown> = {
    "approvals.list": approvalsListDoc,
    "stopped_issues.list": stoppedIssuesListDoc,
    "sprints.list": sprintsListDoc,
    "organizers.list": organizersListDoc,
  };
  const client = {
    call: async (name: string, sent: readonly Record<string, unknown>[]) => {
      calls.push({ name, items: sent });
      if (name === "notices.list") return replyOf(listReply(NOTICES));
      if (name === "notices.mark_read") return replyOf([{ ok: true, item: { notice_id: sent[0]!["notice_id"], read_at: "2026-01-03T00:00:00.000Z" } }]);
      const projects = sent.map((i) => (i as Item).project_ids![0]!);
      if (projects.some((p) => options.fail?.(name, p) === true)) {
        return { kind: "response", status: 503, result: { ok: false, status: 503, reason: "unavailable" }, retryAfter: null, date: null, owner: OWNER_SESSION };
      }
      return replyOf(
        sent.map((i) => ({ ok: true, items: options.empty?.includes(name) === true ? [] : rowsByProject(docs[name], i as Item), next_cursor: null })),
      );
    },
  } as unknown as RouteClient<"R16">;
  const view = render(
    <ApprovalsScreen
      client={client}
      io={chatIo(options.device ?? null, options.now)}
      role="unknown"
      frame={FRAME}
      self={options.self === undefined ? SAMPLE_SELF_ID : options.self}
      params={{}}
      projects={async () => ({ kind: "ok", items: PROJECT_ROWS, date: null })}
    />,
  );
  return { ...view, calls };
}

const sectionsIn = (host: HTMLElement) => [...host.querySelectorAll("[data-section]")].map((e) => e.getAttribute("data-section"));
const rowIdsIn = (host: HTMLElement, section: string) =>
  [...host.querySelectorAll(`[data-section="${section}"] [data-row]`)].map((e) => e.getAttribute("data-row"));

describe("承認待ちの一覧（R16）", () => {
  beforeEach(installLocks);

  it("止まったオーガナイザー・人を待つもの・止まった課題・動いているスプリントの順に節を出し、人を待つものは待ち始めた古い順に並べる", async () => {
    const { host, calls } = approvalsScreen();
    await until(() => expect(sectionsIn(host)).toEqual(["stopped", "waiting", "stopped-issues", "sprints"]));
    expect(rowIdsIn(host, "waiting")).toEqual(WAITING.map(idOfWaiting));
    const stopped = ORGANIZERS.filter((o) => o.state === "stopped" && o.created_by === SAMPLE_SELF_ID);
    expect(rowIdsIn(host, "stopped")).toEqual(stopped.map((o) => o.organizer_id));
    expect(host.querySelector('[data-section="stopped"]')?.textContent).toContain("使える量の上限で止まりました");
    // オーガナイザーの会話の画面は無いので、行からは開かない
    expect(host.querySelector('[data-section="stopped"] a')).toBeNull();
    const sprints = allRows(sprintsListDoc).filter((s) => s["state"] === "running" || s["state"] === "stopped");
    expect(new Set(rowIdsIn(host, "sprints"))).toEqual(new Set(sprints.map((s) => s["sprint_id"])));
    // 節の読み出しは、プロジェクトごとのアイテムで送る
    expect(calls.find((c) => c.name === "approvals.list")?.items).toEqual(
      PROJECT_ROWS.map((p) => ({ state: "waiting", project_ids: [p.project_id] })),
    );
  });

  it("人を待つ行は、種類のバッジ・プロジェクトの名前・リポジトリと課題・題・待ち時間・未読の点・始めたオーガナイザーを出し、行は詳細の画面へのリンクになる", async () => {
    const { host } = approvalsScreen();
    const approval = allRows(approvalsListDoc).find((r) => r["gate"] === "design")!;
    const row = () => host.querySelector(`[data-row="${approval["approval_id"] as string}"]`)!;
    await until(() => expect(row().querySelector("[data-unread]")).not.toBeNull());
    expect(row().textContent).toContain("設計の承認");
    expect(row().textContent).toContain("acme-web");
    expect(row().textContent).toContain("acme/web#12");
    expect(row().textContent).toContain(approval["title"] as string);
    expect(row().textContent).toContain("待って");
    expect(row().textContent).toContain(approval["organizer_title"] as string);
    expect(row().querySelector("a")?.getAttribute("href")).toBe(`/p/${approval["project_id"] as string}/approvals/${approval["approval_id"] as string}`);
  });

  it("止まった課題は、課題・プロジェクト・止まった理由を出し、行はスプリントの詳細へのリンクになる", async () => {
    const { host } = approvalsScreen();
    const issue = allRows(stoppedIssuesListDoc)[0]!;
    await until(() => expect(rowIdsIn(host, "stopped-issues")).toEqual([issue["issue"]]));
    const row = host.querySelector('[data-section="stopped-issues"] [data-row]')!;
    expect(row.textContent).toContain("acme-web");
    expect(row.textContent).toContain(issue["stop_text"] as string);
    expect(row.querySelector("a")?.getAttribute("href")).toBe(`/p/${issue["project_id"] as string}/sprints/${issue["sprint_id"] as string}`);
  });

  it("待ち時間は、画面の口の時計で数える（ダミーの mode では、見本の日時と同じ基準のダミーの時計）", async () => {
    // 翻訳の文脈の時刻（端末の時刻）は NOW のままで、画面の口の時計だけを見本の直後にする
    const { host } = approvalsScreen({ now: Date.parse("2026-01-02T03:00:00.000Z") });
    const approval = allRows(approvalsListDoc).find((r) => r["gate"] === "design")!;
    await until(() => expect(host.querySelector(`[data-row="${approval["approval_id"] as string}"]`)?.textContent).toContain("待って 2 時間"));
  });

  it("行を押すと、その行の未読の通知だけを既読にする", async () => {
    const { host, calls } = approvalsScreen();
    const unread = NOTICES.find((n) => n["read_at"] === null)!;
    const row = () => host.querySelector(`[data-row="${unread["target_id"] as string}"]`)!;
    await until(() => expect(row().querySelector("[data-unread]")).not.toBeNull());
    click(row().querySelector("a"));
    await until(() =>
      expect(calls.filter((c) => c.name === "notices.mark_read").map((c) => c.items)).toEqual([[{ notice_id: unread["notice_id"] }]]),
    );
  });

  it("端末のデータを使えるときは、既読を送る列に置き、確定待ちの対象の行にバッジを出す", async () => {
    const pressed: { operation: string; targetId: string }[] = [];
    const unread = NOTICES.find((n) => n["read_at"] === null)!;
    const device = {
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: OWNER_SESSION }),
      apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
      deny: async () => "held",
      readSnapshot: async () => ({ kind: "none" }),
      press: async (draft: { operation: string; targetId: string }) => (pressed.push(draft), "tag-1"),
      pending: async () => [unread["target_id"] as string],
      records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = approvalsScreen({ device });
    const row = () => host.querySelector(`[data-row="${unread["target_id"] as string}"]`)!;
    await until(() => {
      expect(row().querySelector("[data-unread]")).not.toBeNull();
      expect(row().textContent).toContain("つながってから確定");
    });
    click(row().querySelector("a"));
    await until(() => expect(pressed).toMatchObject([{ operation: "notices.mark_read", targetId: unread["notice_id"] }]));
  });

  it("一部のプロジェクトを読めないとき、読めた分を出し、読めなかった数だけを上に出して名前を出さない", async () => {
    const failed = PROJECT_ROWS[1]!;
    const { host } = approvalsScreen({ fail: (name, p) => name !== "organizers.list" && p === failed.project_id });
    await until(() => expect(host.querySelector("[data-unread-projects]")?.textContent).toBe("読めないプロジェクトが 1 件あります"));
    expect(rowIdsIn(host, "waiting").length).toBeGreaterThan(0);
    expect(rowIdsIn(host, "waiting")).toEqual(WAITING.filter((r) => r["project_id"] !== failed.project_id).map(idOfWaiting));
    expect(host.textContent).not.toContain(failed.name);
  });

  it("止まったオーガナイザーと止まった課題が 0 件なら節ごと出さず、人を待つものが 0 なら節の中に 1 行を出す", async () => {
    const { host } = approvalsScreen({ empty: ["organizers.list", "approvals.list", "stopped_issues.list"] });
    await until(() => expect(sectionsIn(host)).toEqual(["waiting", "sprints"]));
    expect(host.querySelector('[data-section="waiting"]')?.textContent).toContain("人を待つものはありません");
  });

  it("止まったオーガナイザーを読めなければ、その節だけを「読めませんでした」にする", async () => {
    const { host } = approvalsScreen({ fail: (name) => name === "organizers.list" });
    await until(() => expect(host.querySelector('[data-section="stopped"]')?.textContent).toContain("読めませんでした"));
    expect(rowIdsIn(host, "waiting")).toEqual(WAITING.map(idOfWaiting));
    expect(host.querySelector("[data-unread-projects]")).toBeNull();
  });

  it("どの節も 0 件なら、空の状態を出す", async () => {
    const { host } = approvalsScreen({ empty: ["organizers.list", "approvals.list", "stopped_issues.list", "sprints.list"] });
    await until(() => expect(host.querySelector('[data-state="empty"]')).not.toBeNull());
    expect(sectionsIn(host)).toEqual([]);
  });

  it("つながっていなければ、場所の一覧の写しからプロジェクトの名前と絞り込みを出す", async () => {
    const snapshots = new Map<string, unknown>([
      ["places/places", { teams: [], projects: PROJECT_ROWS.map((p) => ({ project_id: p.project_id, team_id: p.team_id, name: p.name })) }],
      ...PROJECT_ROWS.map(
        (p) => [`approvals-list/waiting:${p.project_id}`, { "approvals.list": rowsByProject(approvalsListDoc, { project_ids: [p.project_id] }) }] as const,
      ),
    ]);
    const device = {
      readSnapshot: async (kind: string, targetId: string) => {
        const value = snapshots.get(`${kind}/${targetId}`);
        return value === undefined ? { kind: "none" } : { kind: "value", value, receivedAt: NOW, generation: 0 };
      },
      pending: async () => [],
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = render(
      <ApprovalsScreen
        client={{ call: vi.fn() } as unknown as RouteClient<"R16">}
        io={{ ...chatIo(device), online: () => false }}
        role="unknown"
        frame={FRAME}
        self={SAMPLE_SELF_ID}
        params={{}}
        projects={async () => ({ kind: "temporary" })}
      />,
    );
    const approvals = allRows(approvalsListDoc);
    await until(() => expect(host.querySelector("select")).not.toBeNull());
    for (const row of approvals) {
      const name = PROJECT_ROWS.find((p) => p.project_id === row["project_id"])!.name;
      expect(host.querySelector(`[data-row="${row["approval_id"] as string}"]`)?.textContent).toContain(name);
    }
  });

  it("自分の利用者の ID が無ければ、organizers.list を読まず、止まったオーガナイザーの節を「読めませんでした」にする", async () => {
    const { host, calls } = approvalsScreen({ self: null });
    await until(() => expect(rowIdsIn(host, "waiting")).toEqual(WAITING.map(idOfWaiting)));
    expect(host.querySelector('[data-section="stopped"]')?.textContent).toContain("読めませんでした");
    expect(rowIdsIn(host, "stopped")).toEqual([]);
    expect(calls.filter((c) => c.name === "organizers.list")).toEqual([]);
  });

  it("プロジェクトで絞ると、そのプロジェクトの行だけを出す", async () => {
    const { host } = approvalsScreen();
    await until(() => expect(sectionsIn(host)).toEqual(["stopped", "waiting", "stopped-issues", "sprints"]));
    const select = host.querySelector("select")!;
    const only = PROJECT_ROWS[1]!.project_id;
    act(() => {
      select.value = only;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(rowIdsIn(host, "waiting")).toEqual(WAITING.filter((r) => r["project_id"] === only).map(idOfWaiting));
    expect(sectionsIn(host)).toEqual(["waiting", "sprints"]);
  });
});

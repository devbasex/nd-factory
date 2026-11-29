import { act } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, type AppDeps, type FrameState, frameStateOf, useFrameData } from "../src/app/App.tsx";
import { frameClientOf, type RouteParams } from "../src/app/operations.ts";
import type { RouteId } from "../src/routes/route-table.ts";
import type { BootState } from "../src/app/boot.ts";
import { createI18n } from "../src/i18n/context.ts";
import { ROUTES } from "../src/routes/route-table.ts";
import { createAppRouter } from "../src/routes/router.tsx";
import { MeScreen } from "../src/screens/me.tsx";
import { type PlaceholderData, PlaceholderScreen } from "../src/screens/placeholder.tsx";
import { SigninScreen } from "../src/screens/signin.tsx";
import { DEVICE_PARTS } from "../src/app/device.ts";
import type { ApiSender } from "../src/offline/api-transport.ts";
import { CATALOG } from "../src/ui/catalog.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 起動が返す API の出所の作り物。送信の口は組み立ての作り物が持つので、ここは読まれない
const API = { baseUrl: "https://api.example.com", session: async () => null, opened: { userId: "u", fingerprint: "f" } };

const ROW = { id: "sub-1", created_at: "2026-01-02T23:30:00.000Z" };

afterEach(unmountAll);

const route = (id: string) => ROUTES.find((r) => r.id === id)!;
const settle = () => act(async () => {});

function deps(over: Partial<AppDeps> = {}): AppDeps {
  return {
    i18n: createI18n("ja", "UTC", () => Date.parse("2026-01-03T00:00:00.000Z")),
    connectivity: { online: () => true, subscribe: () => () => {} },
    sender: () => async () => ({ kind: "aborted", reason: "session" }),
    placeholder: async () => ({ kind: "empty" }),
    reload: vi.fn(),
    components: CATALOG,
    device: DEVICE_PARTS,
    ...over,
  };
}

describe("仮の画面", () => {
  const screen = (data: () => Promise<PlaceholderData>, online = true, id = "R3") =>
    render(<PlaceholderScreen route={route(id)} load={data} online={online} />);
  const state = (host: HTMLElement) => host.querySelector("[data-state]")?.getAttribute("data-state");

  it.each([
    [{ kind: "rows", rows: [{ id: "1", title: "行1" }] }, "rows"],
    [{ kind: "empty" }, "empty"],
    [{ kind: "notFound" }, "notFound"],
    [{ kind: "error", reason: "unavailable" }, "error"],
  ] as const)("題と、表示データ %o の状態を出す", async (data, expected) => {
    const { host } = screen(async () => data as PlaceholderData);
    await settle();
    expect(host.querySelector("h1")?.textContent).toBe("スプリントの一覧");
    expect(state(host)).toBe(expected);
  });

  it("読み終わるまでは読み込み中", () => {
    expect(state(screen(() => new Promise(() => {})).host)).toBe("loading");
  });

  it("読み込みが失敗したらエラーと「もう一度」で、押すと読み直す", async () => {
    const load = vi.fn<() => Promise<PlaceholderData>>().mockRejectedValueOnce(new Error("x"));
    load.mockResolvedValue({ kind: "empty" });
    const { host } = screen(load);
    await settle();
    expect(state(host)).toBe("error");
    click(buttonNamed(host, "もう一度"));
    await settle();
    expect(state(host)).toBe("empty");
  });

  it("オフラインで、読めない画面や写しの無い画面は、つながると読める旨を出す", async () => {
    const rows = async (): Promise<PlaceholderData> => ({ kind: "rows", rows: [{ id: "1", title: "行1" }] });
    for (const view of [screen(rows, false, "R4"), screen(async () => ({ kind: "empty" }), false)]) {
      await settle();
      expect(state(view.host)).toBe("offlineNotCached");
    }
    const cached = screen(rows, false);
    await settle();
    expect(state(cached.host)).toBe("rows");
  });
});

describe("サインインの画面と自分の設定", () => {
  it("サインインのボタンは、オフラインでは押せず理由を出す", () => {
    const onSignin = vi.fn();
    click(buttonNamed(render(<SigninScreen onSignin={onSignin} offline={false} />).host, "サインインする"));
    expect(onSignin).toHaveBeenCalledTimes(1);
    const { host } = render(<SigninScreen onSignin={onSignin} offline />);
    expect(buttonNamed(host, "サインインする")?.disabled).toBe(true);
    expect(host.textContent).toContain("つながると使えます");
  });

  it("利用者の ID と、利用者の時刻帯の日時を出す", () => {
    const utc = render(<MeScreen user={{ kind: "ok", user: ROW }} />, { timeZone: "UTC" });
    const tokyo = render(<MeScreen user={{ kind: "ok", user: ROW }} />, { timeZone: "Asia/Tokyo" });
    expect(utc.host.textContent).toContain("sub-1");
    expect(utc.host.querySelector("time")?.getAttribute("datetime")).toBe(ROW.created_at);
    expect(utc.host.querySelector("time")?.textContent).toContain("2026/01/02");
    expect(tokyo.host.querySelector("time")?.textContent).toContain("2026/01/03");
  });

  it("読めなければ理由の文を出し、受けた値を HTML として読まない", () => {
    const { host } = render(<MeScreen user={{ kind: "error", reason: "store_unavailable" }} />);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("保存先を利用できません");
    const injected = render(<MeScreen user={{ kind: "ok", user: { ...ROW, id: "<img src=x>" } }} />);
    expect(injected.host.querySelector("img")).toBeNull();
  });
});

describe("ルーター", () => {
  const router = (path: string) =>
    createAppRouter(
      (r) => <p data-route={r.id}>{r.id}</p>,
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

    const signin = await draw({ kind: "signin", signin: noop });
    expect(buttonNamed(signin.host, "サインインする")).toBeDefined();
    signin.done();

    const returning = await draw({ kind: "returning", target: "return:link" });
    expect(returning.host.textContent).toContain("戻り先を処理しています");
    returning.done();

    const failed = await draw({ kind: "returning", target: "return:signin", error: "login_failed", retry: noop });
    expect(failed.host.querySelector('[data-reason="login_failed"]')).not.toBeNull();
    failed.done();
  });

  it("ready は枠の中に画面を出し、2 回目の 401 はエラーと「もう一度」", async () => {
    window.history.replaceState(null, "", "/me");
    const ready = await draw({ kind: "ready", self: { kind: "ok", user: ROW }, relogin: noop, api: API });
    expect(ready.host.querySelector("nav [aria-current]")?.getAttribute("data-nav")).toBe("settings");
    await vi.waitFor(() => expect(ready.host.textContent).toContain("sub-1"));
    ready.done();
    window.history.replaceState(null, "", "/");

    const relogin = vi.fn(noop);
    const denied = await draw({ kind: "ready", self: { kind: "unauthorized" }, relogin, api: API });
    click(buttonNamed(denied.host, "もう一度"));
    expect(relogin).toHaveBeenCalledTimes(1);
    denied.done();
  });

  it("枠のバッジは waiting_counts.get の結果から出し、読めなければ出さない", async () => {
    window.history.replaceState(null, "", "/me");
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, relogin: noop, api: API };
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
    expect(shown.host.querySelector('[data-nav="organizers"] [data-count]')?.textContent).toBe("99+");
    expect(frameSend.mock.calls[0]?.[0]).toMatchObject({ name: "waiting_counts.get", items: [{}] });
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
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, relogin: noop, api: API };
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

  // 枠の 4 つの操作に答える送信の口。teams.list は 2 ページに分け、対象のチームの行を 2 ページ目に置く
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

  it("件数と場所の一覧を枠の操作の結果から作り、スプリントの行き先は今のルートのプロジェクトにする", async () => {
    const { seen } = probe(sender(), "R3", { projectId: PROJECT });
    await vi.waitFor(() => expect(seen.frame?.places).toHaveLength(3));
    expect(seen.frame?.counts).toEqual({ waiting: 2, stopped: 1 });
    expect(seen.frame?.places).toEqual([
      { to: `/t/${TEAM_A}`, name: "acme" },
      { to: `/t/${TEAM_B}`, name: "acme-lab" },
      { to: `/p/${PROJECT}`, name: "acme-web" },
    ]);
    expect(seen.frame?.sprintsPath).toBe(`/p/${PROJECT}`);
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
    expect(seen.frame?.sprintsPath).toBe(`/p/${PROJECT}`);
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

  it("読めないときは場所の一覧と役割を出さず、スプリントの行き先はプロジェクトの無いルートで出さない", async () => {
    const down: ApiSender = async () => ({ kind: "network", owner: OWNER });
    const { seen } = probe(sender({ "teams.list": down, "projects.list": down, "waiting_counts.get": down }), "R9", { teamId: TEAM_A });
    await settle();
    expect(seen.frame?.places).toBeNull();
    expect(seen.frame?.counts).toBeNull();
    expect(seen.frame?.role(null)).toBe("unknown");
    expect(seen.frame?.sprintsPath).toBeNull();
  });

  it("画面を移っても場所の一覧と役割を読み直さずに残し、つながっていなくても場所のメニューに出す", async () => {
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
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, relogin: async () => {}, api: API };
    await act(async () => root.render(<App deps={deps({ connectivity, sender: () => send })} state={ready} />));
    const menu = () => host.querySelector<HTMLButtonElement>(".nd-place button[aria-expanded]");
    const placeLink = (name: string) => [...host.querySelectorAll(".nd-place a")].find((a) => a.textContent === name);
    click(menu());
    await vi.waitFor(() => expect(placeLink("acme-web")).toBeDefined());
    const reads = (name: string) => send.mock.calls.filter(([call]) => call.name === name).length;
    const before = { teams: reads("teams.list"), projects: reads("projects.list") };

    // つながりが切れた後に、場所のメニューから別の画面へ移る
    await act(async () => {
      online = false;
      for (const l of listeners) l();
    });
    click(placeLink("acme-web"));
    await settle();
    expect(window.location.pathname).toBe(`/p/${PROJECT}`);
    click(menu());
    expect(placeLink("acme")).toBeDefined();
    expect(placeLink("acme-lab")).toBeDefined();
    expect(placeLink("acme-web")).toBeDefined();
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

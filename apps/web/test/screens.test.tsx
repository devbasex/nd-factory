import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import noticesListDoc from "@nd-factory/contracts/generated/dummy/notices.list.json";
import stoppedIssuesListDoc from "@nd-factory/contracts/generated/dummy/stopped_issues.list.json";
import sprintsListDoc from "@nd-factory/contracts/generated/dummy/sprints.list.json";
import organizerMessagesList from "@nd-factory/contracts/generated/dummy/organizer_messages.list.json";
import organizersListDoc from "@nd-factory/contracts/generated/dummy/organizers.list.json";
import projectsListDoc from "@nd-factory/contracts/generated/dummy/projects.list.json";
import { SAMPLE_SELF_ID } from "@nd-factory/contracts/operations";
import { act } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, type AppDeps, type FrameSource, frameStateOf, hereOf, SCREENS, useFrameData } from "../src/app/App.tsx";
import type { FrameState } from "../src/app/operations.ts";
import { frameClientOf, type RouteClient, type RouteParams, type ScreenIo } from "../src/app/operations.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { ApprovalsScreen } from "../src/screens/approvals.tsx";
import { Conversation, type OrganizerRow } from "../src/screens/conversation.tsx";
import { OrganizerChatScreen } from "../src/screens/organizer-chat.tsx";
import { badgeOf, firstTeamDialogOpen, OrganizerHead, OrganizersScreen, OrganizersView, readsOfSections, sectionsOf } from "../src/screens/organizers.tsx";
import type { RouteId } from "../src/routes/route-table.ts";
import type { BootState } from "../src/app/boot.ts";
import { createI18n } from "../src/i18n/context.ts";
import { ROUTES } from "../src/routes/route-table.ts";
import { createAppRouter } from "../src/routes/router.tsx";
import { BootIdentity } from "../src/screens/me.tsx";
import { SigninScreen } from "../src/screens/signin.tsx";
import { DEVICE_PARTS } from "../src/app/device.ts";
import type { ApiReply, ApiSender } from "../src/offline/api-transport.ts";
import { overlayConversation } from "../src/offline/conversation.ts";
import { CATALOG } from "../src/ui/catalog.ts";
import { buttonNamed, click, NOW, render, unmountAll, typeInto } from "./support/render.tsx";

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
  // 仮の画面（placeholder.tsx）を消し、R1 のほかの 15 本のルートがすべて機能の画面を持つ（#28 の受け入れ条件 27）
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
    expect(ready.host.querySelector("nav [aria-current]")?.getAttribute("data-nav")).toBe("settings");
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
      { to: `/p/${PROJECT}`, name: "acme-web", nested: true },
      { to: `/t/${TEAM_B}`, name: "acme-lab" },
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

  it("今いる場所の題と持ち主の行き先はルートの対象で決め、場所が 1 つだけなら、どの画面でもその場所にする", () => {
    const row = { project_id: PROJECT, team_id: TEAM_A, name: "acme-web" };
    const [own, other] = [{ team_id: TEAM_A, name: "acme", my_role: "owner" }, { team_id: TEAM_B, name: "acme-lab", my_role: "member" }];
    const many = { counts: null, teams: [own, other], projects: [row] } as unknown as FrameSource;
    expect(hereOf(many, "R3", { projectId: PROJECT })).toMatchObject({ title: "acme › acme-web", only: false, team: { name: "acme" } });
    expect(hereOf(many, "R9", { teamId: TEAM_B })).toEqual({ title: "acme-lab", only: false, team: null });
    expect(hereOf(many, "R12", { teamId: TEAM_A }).team?.links.map((l) => [l.to, l.current])).toEqual([
      [`/t/${TEAM_A}`, false],
      [`/t/${TEAM_A}/execution`, false],
      [`/t/${TEAM_A}/usage`, true],
      [`/t/${TEAM_A}/audit`, false],
    ]);
    expect(hereOf(many, "R16", {})).toEqual({ title: null, only: false, team: null });
    const one = { counts: null, teams: [own], projects: [row] } as unknown as FrameSource;
    expect(hereOf(one, "R16", {})).toMatchObject({ title: "acme › acme-web", only: true });
    expect(frameStateOf(one, "R16", {}).sprintsPath).toBe(`/p/${PROJECT}`);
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
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, idps: ["google" as const], relogin: async () => {}, api: API };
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

// ---- R2・R15 オーガナイザーの一覧と会話（#28 の Task 12） ----

type ChatHandler = (name: string, items: readonly Record<string, unknown>[]) => unknown;

const OWNER_SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const replyOf = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: OWNER_SESSION,
});

function chatClientOf<R extends RouteId>(handler: ChatHandler) {
  const calls: { name: string; items: readonly Record<string, unknown>[] }[] = [];
  const client = {
    call: async (name: string, items: readonly Record<string, unknown>[]) => {
      calls.push({ name, items });
      // R2 の手元のマシンの読み出しは、このファイルのテストでは 0 件にする（中身は local-machines.test.tsx が確かめる）
      return replyOf(name === "machines.list" || name === "local_sessions.list" ? [{ ok: true, items: [], nextCursor: null }] : handler(name, items));
    },
  } as unknown as RouteClient<R>;
  return { client, calls };
}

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

const ORGANIZERS = (organizersListDoc as unknown as { normal: [{ items: OrganizerRow[] }] }).normal[0].items;
const MESSAGES = (organizerMessagesList as unknown as { normal: [{ items: Record<string, unknown>[] }] }).normal[0].items;
const PROJECTS = (projectsListDoc as unknown as { normal: [{ items: unknown[] }] }).normal[0].items;
const listReply = (items: unknown[]) => [{ ok: true, items, next_cursor: null }];
const ACTIVE = ORGANIZERS.find((o) => o.state === "active" && o.created_by === SAMPLE_SELF_ID)!;
const FRAME = { counts: null, places: null, sprintsPath: null, projectTeams: null, teams: null, role: () => "unknown" as const };
const items = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>(".nd-chat-flow > li")];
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

// サービスのオーガナイザーの区画を「読む」にした合成。#10 が区画の印を替えた後の R2 の一覧を確かめる（#4 の決定 10）
const SERVICE_READS = { local: false, service: true } as const;
// チームの作成を送らないテストで渡す、R9 のクライアントの作り物
const NO_TEAM_CLIENT = chatClientOf<"R9">(() => listReply([])).client;

describe("サインインの後の最初の画面（R2。#4 の受け入れ条件 80・決定 10）", () => {
  beforeEach(installLocks);

  const TEAM = { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner" };
  // 手元の会話の区画（#399）が自分で読む操作
  const LOCAL_READS = ["machines.list", "local_sessions.list", "local_runs.list"];
  const firstScreen = (teams: unknown[]) => {
    const r2 = chatClientOf<"R2">((name) => (name === "teams.list" ? listReply(teams) : LOCAL_READS.includes(name) ? listReply([]) : listReply(ORGANIZERS)));
    const r9 = chatClientOf<"R9">((name) =>
      name === "teams.create" ? [{ ok: true, item: { team_id: TEAM.team_id, name: "マイチーム", version: 1 } }] : listReply([]),
    );
    const { host } = render(<OrganizersScreen client={r2.client} teamClient={r9.client} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    return { host, r2Calls: r2.calls, r9Calls: r9.calls };
  };
  const dialogOf = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="dialog"]');

  it("区画の印が両方とも「読まない」なら、teams.list だけを読み、organizers.*・projects.list を呼ばない", () => {
    expect(readsOfSections({ local: false, service: false }).map((r) => r.op)).toEqual(["teams.list"]);
  });

  it("サービスの区画の印が「読む」なら、organizers.list・projects.list・teams.list を読む", () => {
    expect(new Set(readsOfSections({ local: false, service: true }).map((r) => r.op))).toEqual(new Set(["organizers.list", "projects.list", "teams.list"]));
  });

  it.each([
    ["読めていない（null）", null, false],
    ["0 件", [], true],
    ["1 件以上", [{ team_id: "team_x" }], false],
  ])("席を持つチームが%sなら、作成ダイアログを開くかを決める", (_name, teams, open) => {
    expect(firstTeamDialogOpen(teams)).toBe(open);
  });

  it("サインインの後の R2 は、オーガナイザーの操作を呼ばず、ダミーを出さずに、まだ使えないことと、チームと自分の設定への入口を出す", async () => {
    const { host, r2Calls } = firstScreen([TEAM]);
    await settle();
    expect(r2Calls.map((c) => c.name).filter((name) => !LOCAL_READS.includes(name))).toEqual(["teams.list"]);
    expect(new Set(r2Calls.map((c) => c.name))).toEqual(new Set(["teams.list", ...LOCAL_READS]));
    for (const o of ORGANIZERS) expect(host.textContent).not.toContain(o.title);
    const empty = host.querySelector<HTMLElement>('[data-state="unavailable"]');
    expect(empty?.textContent).toContain("AI のオーガナイザーは、まだ使えません");
    expect(empty?.querySelector(`a[href="/t/${TEAM.team_id}"]`)?.textContent).toContain("acme");
    expect(empty?.querySelector('a[href="/me"]')).not.toBeNull();
    // 席を持つチームがあれば、作成ダイアログは開かない
    expect(dialogOf(host)).toBeNull();
  });

  it("席を持つチームが 0 件なら、利用者の言語の名前の初期値を入れた作成ダイアログを開き、R9 のクライアントで teams.create を送る", async () => {
    const { host, r2Calls, r9Calls } = firstScreen([]);
    await until(() => expect(dialogOf(host)).not.toBeNull());
    expect(dialogOf(host)?.querySelector("input")?.value).toBe("マイチーム");
    click([...dialogOf(host)!.querySelectorAll("button")].find((b) => b.textContent === "作る"));
    // 端末の記録が無い作り物では、照合できない間の確認を通して送る
    await until(() => expect(buttonNamed(host, "新しく送る")).toBeDefined());
    click(buttonNamed(host, "新しく送る"));
    await until(() => expect(r9Calls.some((c) => c.name === "teams.create")).toBe(true));
    expect(r9Calls.find((c) => c.name === "teams.create")!.items[0]).toMatchObject({ name: "マイチーム" });
    expect(r2Calls.some((c) => c.name.startsWith("organizers."))).toBe(false);
  });

  it("英語の利用者には、英語の名前の初期値を入れる", async () => {
    const r2 = chatClientOf<"R2">((name) => (name === "teams.list" ? listReply([]) : listReply([])));
    const { host } = render(
      <OrganizersScreen client={r2.client} teamClient={NO_TEAM_CLIENT} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />,
      createI18n("en", "UTC", () => NOW),
    );
    await until(() => expect(dialogOf(host)).not.toBeNull());
    expect(dialogOf(host)?.querySelector("input")?.value).toBe("My team");
  });

  it("サービスの区画の印を「読む」にした合成では organizers.list を呼ぶ", async () => {
    const { client, calls } = chatClientOf<"R2">((name) => (name === "teams.list" ? listReply([TEAM]) : name === "projects.list" ? listReply(PROJECTS) : listReply(ORGANIZERS)));
    render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    await settle();
    expect(calls.some((c) => c.name === "organizers.list")).toBe(true);
  });
});

describe("オーガナイザーの一覧（R2）", () => {
  afterEach(() => vi.useRealTimers());

  it("止まったものを動いているものより上に出し、終わったものは 7 日以内のものだけを畳んで出す", () => {
    const sections = sectionsOf(ORGANIZERS, NOW);
    expect(sections.stopped.map((o) => o.state)).toEqual(["stopped"]);
    expect(new Set(sections.running.map((o) => o.state))).toEqual(new Set(["active", "paused"]));
    // 動いているものは最後の項目の新しい順
    const at = sections.running.map((o) => Date.parse(o.last_message!.at));
    expect(at).toEqual([...at].sort((a, b) => b - a));
    // 7 日より前に終わったものは出さない
    expect(sections.ended.map((o) => o.ended_at)).toEqual(["2025-12-31T03:04:05.000Z"]);
    expect(sectionsOf(ORGANIZERS, NOW + 7 * 86_400_000).ended).toEqual([]);
  });

  it("状態のバッジは応答中・入力待ち・休止中・止まったを分ける", () => {
    expect(badgeOf({ state: "active", inflight_message_id: "msg_x" }).key).toBe("screens.organizers.states.responding");
    expect(badgeOf({ state: "active", inflight_message_id: null }).key).toBe("screens.organizers.states.waiting");
    expect(badgeOf({ state: "paused", inflight_message_id: null }).key).toBe("screens.organizers.states.paused");
    expect(badgeOf({ state: "stopped", inflight_message_id: null }).key).toBe("screens.organizers.states.stopped");
  });

  it("生成した見本で、止まったものの節を動いているものの節より上に描き、終わったものを畳む", async () => {
    const { client } = chatClientOf<"R2">((name) =>
      name === "organizers.list" ? listReply(ORGANIZERS) : name === "projects.list" ? listReply(PROJECTS) : listReply(MESSAGES),
    );
    const { host } = render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    await settle();
    const sections = [...host.querySelectorAll("[data-section]")].map((e) => e.getAttribute("data-section"));
    expect(sections).toEqual(["stopped", "running", "ended"]);
    const stopped = host.querySelector('[data-section="stopped"]')!;
    expect(stopped.textContent).toContain("使える量の上限で止まりました");
    expect(host.querySelector('[data-section="running"]')?.textContent).toContain("休止中");
    // 畳んだ節は開くまで行を出さない
    expect(host.querySelector('[data-section="ended"] [data-organizer]')).toBeNull();
    click(host.querySelector('[data-section="ended"] button'));
    expect(host.querySelectorAll('[data-section="ended"] [data-organizer]')).toHaveLength(1);
  });

  it("終わったものの 7 日は、画面の口の時計で数える（ダミーの mode では、見本の日時と同じ基準のダミーの時計）", async () => {
    const { client } = chatClientOf<"R2">((name) =>
      name === "organizers.list" ? listReply(ORGANIZERS) : name === "projects.list" ? listReply(PROJECTS) : listReply(MESSAGES),
    );
    // 翻訳の文脈の時刻（端末の時刻）は NOW のままで、画面の口の時計だけを 7 日進める
    const io = chatIo(null, NOW + 7 * 86_400_000);
    const { host } = render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={io} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    await settle();
    const sections = [...host.querySelectorAll("[data-section]")].map((e) => e.getAttribute("data-section"));
    expect(sections).toEqual(["stopped", "running"]);
  });

  it("端末のキャッシュに最後に開いた会話があり今も一覧にあれば、その会話を開いて出す", async () => {
    const { client } = chatClientOf<"R2">((name) =>
      name === "organizers.list" ? listReply(ORGANIZERS) : name === "projects.list" ? listReply(PROJECTS) : listReply(MESSAGES),
    );
    const last = ORGANIZERS.find((o) => o.state !== "stopped" && o.state !== "ended")!;
    // 読み出しは本物の端末と同じく、札を取って送り、apply の中で表示する
    const device = {
      begin: async () => ({ fetchSeq: 1, generation: 0, owner: OWNER_SESSION }),
      apply: async (_ticket: unknown, _read: unknown, _targets: unknown, show: () => void) => {
        show();
        return "shown";
      },
      deny: async () => "held",
      readSnapshot: async (kind: string) =>
        kind === "last-conversation"
          ? { kind: "value", value: { organizer_id: last.organizer_id, project_id: last.project_id }, receivedAt: 0, generation: 0 }
          : { kind: "none" },
      press: async () => null,
      withdraw: async () => "removed",
      remember: async () => {},
      sent: async () => {},
      records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={chatIo(device)} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    await until(() => expect(host.querySelector("[data-chat]")?.getAttribute("data-chat")).toBe(last.organizer_id));
    // スマートフォンの幅では一覧の代わりに会話を出し、一覧へ戻る手を出す
    expect(host.querySelector(".nd-organizers")?.hasAttribute("data-opened")).toBe(true);
    click(buttonNamed(host, "一覧を出す"));
    expect(host.querySelector(".nd-organizers")?.hasAttribute("data-opened")).toBe(false);
  });

  it("最後に開いた会話が無ければ、右の段には先頭の会話を出し、スマートフォンの幅では一覧を出す", async () => {
    const { client } = chatClientOf<"R2">((name) =>
      name === "organizers.list" ? listReply(ORGANIZERS) : name === "projects.list" ? listReply(PROJECTS) : listReply(MESSAGES),
    );
    const { host } = render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    await settle();
    const first = sectionsOf(ORGANIZERS, NOW).stopped[0]!;
    expect(host.querySelector("[data-chat]")?.getAttribute("data-chat")).toBe(first.organizer_id);
    expect(host.querySelector(".nd-organizers")?.hasAttribute("data-opened")).toBe(false);
  });

  it("オーガナイザーが 0 件のとき、空の状態と「オーガナイザーを立てる」を出す", async () => {
    const { client } = chatClientOf<"R2">((name) => (name === "projects.list" ? listReply(PROJECTS) : listReply([])));
    const { host } = render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    await settle();
    const empty = host.querySelector('main [data-state="empty"], [data-state="empty"]');
    expect(empty?.textContent).toContain("オーガナイザーがありません");
    expect(buttonNamed(host, "オーガナイザーを立てる")).toBeDefined();
  });

  it("題を書かずに立てると、欄に文言を出して送らない", async () => {
    const { client, calls } = chatClientOf<"R2">((name) => (name === "projects.list" ? listReply(PROJECTS) : listReply([])));
    const { host } = render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    await settle();
    click(buttonNamed(host, "オーガナイザーを立てる"));
    click(host.querySelector('form.nd-form button[type="submit"]'));
    await until(() => expect(host.querySelector("form.nd-form")?.textContent).toContain("題を書いてください"));
    expect(calls.filter((c) => c.name === "organizers.create")).toHaveLength(0);
  });
});

describe("読み直しの失敗の知らせ（R2・R15）", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["R2 の一覧", "organizers.list"],
    ["R15 の見出し", "organizers.get"],
  ])("%sは、読み直しに失敗すると前の表示を残して「読み直せませんでした」を出す", async (_name, failing) => {
    const ticks: (() => void)[] = [];
    const real = window.setInterval.bind(window);
    vi.spyOn(window, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== 30_000) return real(fn, ms);
      ticks.push(fn);
      return 0;
    }) as typeof window.setInterval);
    let down = false;
    const { client } = chatClientOf<"R2" | "R15">((name) => {
      if (name === "organizers.get") return [{ ok: true, item: ACTIVE }];
      return name === "organizers.list" ? listReply(ORGANIZERS) : name === "projects.list" ? listReply(PROJECTS) : listReply(MESSAGES);
    });
    // 通信の失敗の応答は、送ったセッションを持つ（api-transport.ts の ApiReply）。無いと前のセッションの応答として捨てられる
    const offline: ApiReply = { kind: "network", owner: OWNER_SESSION };
    const flaky = {
      call: async (...args: Parameters<typeof client.call>) => (down && args[0] === failing ? offline : client.call(...args)),
    } as unknown as typeof client;
    const props = { client: flaky, io: chatIo(), role: "unknown" as const, frame: FRAME, self: SAMPLE_SELF_ID };
    const { host } = render(
      failing === "organizers.list" ? (
        <OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} {...props} params={{}} />
      ) : (
        <OrganizerChatScreen {...props} params={{ projectId: ACTIVE.project_id, organizerId: ACTIVE.organizer_id }} />
      ),
    );
    await until(() => expect(host.textContent).toContain(ACTIVE.title));
    expect(host.textContent).not.toContain("読み直せませんでした");
    down = true;
    act(() => ticks.forEach((tick) => tick()));
    await until(() => expect(host.textContent).toContain("読み直せませんでした"));
    expect(host.textContent).toContain(ACTIVE.title);
  });
});

describe("プロジェクトが無いときの案内（R2）", () => {
  it.each([
    ["owner", "先にプロジェクトを作ってください"],
    ["member", "チームの持ち主にプロジェクトの作成を頼んでください"],
  ])("役割が %s なら、立てるボタンを押せなくして案内を出す", async (role, note) => {
    const teams = [{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: role }];
    const { client } = chatClientOf<"R2">((name) => (name === "teams.list" ? listReply(teams) : listReply([])));
    const { host } = render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    await settle();
    expect(host.textContent).toContain(note);
    expect(buttonNamed(host, "オーガナイザーを立てる")?.disabled).toBe(true);
    expect(host.querySelector('a[href$="/projects/new"]') !== null).toBe(role === "owner");
  });
});

describe("オーガナイザーの会話（R15）", () => {
  const conversation = (organizer: OrganizerRow, self: string | null, handler: ChatHandler, device: ScreenDevice | null = null) => {
    const { client, calls } = chatClientOf<"R15">(handler);
    const view = render(<Conversation route="R15" client={client} io={chatIo(device)} self={self} organizer={organizer} returnTo="/" />);
    return { ...view, calls };
  };
  const messages = () => listReply(MESSAGES);

  it("入力欄は立てた人にだけ出し、ほかの人には「立てた人だけが送れます」を出す", async () => {
    const mine = conversation(ACTIVE, SAMPLE_SELF_ID, messages);
    await settle();
    expect(mine.host.querySelector("form.nd-composer")).not.toBeNull();
    const other = conversation(ACTIVE, "usr_01935b4e-7c2a-7d10-8f3e-00000000ffff", messages);
    await settle();
    expect(other.host.querySelector("form.nd-composer")).toBeNull();
    expect(other.host.textContent).toContain("立てた人だけが送れます");
    // 立てた人でない人には取り下げも出さない
    expect(buttonNamed(other.host, "取り下げる")).toBeUndefined();
    // 自分の ID を読めないときも立てた人として扱わない
    const unknown = conversation(ACTIVE, null, messages);
    await settle();
    expect(unknown.host.querySelector("form.nd-composer")).toBeNull();
  });

  it("終わった会話には入力欄を出さない", async () => {
    const { host } = conversation({ ...ACTIVE, state: "ended", ended_at: "2026-01-02T00:00:00.000Z" }, SAMPLE_SELF_ID, messages);
    await settle();
    expect(host.querySelector("form.nd-composer")).toBeNull();
    expect(host.textContent).not.toContain("立てた人だけが送れます");
    expect(buttonNamed(host, "取り下げる")).toBeUndefined();
  });

  it("項目の種類ごとに出し分け、答えの Markdown は生の HTML・画像・外のリンクを要素にしない", async () => {
    const { host } = conversation(ACTIVE, SAMPLE_SELF_ID, messages);
    await settle();
    const kinds = items(host).map((li) => li.getAttribute("data-kind"));
    expect(kinds).toEqual(["human", "answer", "line", "line", "boxed", "boxed", "state", "human"]);
    const answer = host.querySelector('[data-kind="answer"]')!;
    expect(answer.querySelector("script, img")).toBeNull();
    const hrefs = [...answer.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([expect.stringMatching(/^\/p\/prj_.+\/sprints\/spr_/), "https://github.com/acme/web/issues/12"]);
    expect(answer.textContent).toContain("外のページ");
    // 承認待ちは承認の画面へのリンクと、承認は承認の画面で行う旨
    const boxed = host.querySelector('[data-kind="boxed"]')!;
    expect(boxed.querySelector("a")?.getAttribute("href")).toMatch(/^\/p\/prj_.+\/approvals\/apr_/);
    expect(boxed.textContent).toContain("承認は承認の画面のボタンで行います");
    // 答えが確定した項目だけに「答えた」を足す（見本は、承認待ちが待っているまま、問いが答えた後）
    expect(boxed.textContent).not.toContain("答えた");
    expect(host.querySelectorAll('[data-kind="boxed"]')[1]?.textContent).toContain("答えた");
    expect(host.querySelector('[data-kind="line"] a')?.getAttribute("href")).toMatch(/\/sprints\/spr_/);
  });

  it("渡す前の項目にキャッシュ中のバッジと「取り下げる」を出し、渡した項目には出さない", async () => {
    const { host } = conversation(ACTIVE, SAMPLE_SELF_ID, messages);
    await settle();
    const human = items(host).filter((li) => li.getAttribute("data-kind") === "human");
    expect(human[0]?.textContent).not.toContain("キャッシュ中");
    expect(buttonNamed(human[0]!, "取り下げる")).toBeUndefined();
    expect(human[1]?.textContent).toContain("キャッシュ中");
    expect(buttonNamed(human[1]!, "取り下げる")).toBeDefined();
  });

  it("端末のデータを使えないときは、確認の後に送り、キャッシュ中の項目が末尾に出て、取り下げると消える", async () => {
    installLocks();
    let rows = [...MESSAGES];
    const created = { ...MESSAGES[7]!, message_id: "msg_01935b4e-7c2a-7d10-8f3e-00000000f001", body: "作り物の送った指示" };
    const { host, calls } = conversation(ACTIVE, SAMPLE_SELF_ID, (name, sent) => {
      if (name === "organizer_messages.create") {
        rows = [...rows, created];
        return [{ ok: true, item: { message_id: created.message_id, organizer_id: ACTIVE.organizer_id } }];
      }
      if (name === "organizer_messages.withdraw") {
        rows = rows.map((r) => (r["message_id"] === sent[0]!["message_id"] ? { ...r, withdrawn_at: "2026-01-02T03:10:00.000Z" } : r));
        return [{ ok: true, item: { message_id: sent[0]!["message_id"], organizer_id: ACTIVE.organizer_id, withdrawn_at: "2026-01-02T03:10:00.000Z" } }];
      }
      return listReply(rows);
    });
    await settle();
    const textarea = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "作り物の送った指示");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click(buttonNamed(host, "送る"));
    // 端末のデータを使えないと前の送信の結果を確かめられないので、確認のダイアログを通してから新しいキーで送る
    await until(() => expect(buttonNamed(host, "新しく送る")).toBeDefined());
    click(buttonNamed(host, "新しく送る"));
    await until(() => expect(items(host).at(-1)?.textContent).toContain("作り物の送った指示"));
    expect(calls.filter((c) => c.name === "organizer_messages.create")[0]?.items[0]).toMatchObject({
      kind: "instruction",
      body: "作り物の送った指示",
      organizer_id: ACTIVE.organizer_id,
    });
    const last = items(host).at(-1)!;
    expect(last.textContent).toContain("作り物の送った指示");
    expect(last.textContent).toContain("キャッシュ中");
    click(buttonNamed(last, "取り下げる"));
    await until(() => expect(calls.some((c) => c.name === "organizer_messages.withdraw")).toBe(true));
    expect(calls.some((c) => c.name === "organizer_messages.withdraw" && c.items[0]!["message_id"] === created.message_id)).toBe(true);
    expect(host.textContent).not.toContain("作り物の送った指示");
  });

  it("端末のデータを使えないとき、取り下げの結果が分からなくても、押し直すと送り直す", async () => {
    installLocks();
    let fail = true;
    const { client, calls } = chatClientOf<"R15">((name, sent) =>
      name === "organizer_messages.withdraw"
        ? [{ ok: true, item: { message_id: sent[0]!["message_id"], organizer_id: ACTIVE.organizer_id, withdrawn_at: "2026-01-02T03:10:00.000Z" } }]
        : listReply(MESSAGES),
    );
    const flaky = {
      call: async (...args: Parameters<typeof client.call>) => {
        const reply = await client.call(...args);
        if (args[0] !== "organizer_messages.withdraw" || !fail) return reply;
        fail = false;
        return { kind: "network" };
      },
    } as unknown as typeof client;
    const { host } = render(<Conversation route="R15" client={flaky} io={chatIo()} self={SAMPLE_SELF_ID} organizer={ACTIVE} returnTo="/" />);
    await settle();
    const withdraws = () => calls.filter((c) => c.name === "organizer_messages.withdraw");
    click(buttonNamed(items(host).at(-1)!, "取り下げる"));
    await until(() => expect(host.textContent).toContain("取り下げられませんでした"));
    click(buttonNamed(items(host).at(-1)!, "取り下げる"));
    await until(() => expect(withdraws()).toHaveLength(2));
  });

  it("見えている間は 30 秒ごとに読み直し、読み足した古いページを残し、失敗しても前の表示を残す", async () => {
    const ticks: (() => void)[] = [];
    const real = window.setInterval.bind(window);
    const spy = vi.spyOn(window, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
      if (ms !== 30_000) return real(fn, ms);
      ticks.push(fn);
      return 0;
    }) as typeof window.setInterval);
    const older = { ...MESSAGES[0]!, message_id: "msg_01935b4e-7c2a-7d10-8f3e-00000000f004", body: "作り物の古い指示" };
    const answer = { ...MESSAGES[1]!, message_id: "msg_01935b4e-7c2a-7d10-8f3e-00000000f005", body: "作り物の新しい答え" };
    let latest: Record<string, unknown>[] = MESSAGES;
    let down = false;
    const { client } = chatClientOf<"R15">((_name, sent) =>
      sent[0]!["cursor"] === undefined ? [{ ok: true, items: latest, next_cursor: "older" }] : listReply([older]),
    );
    const flaky = {
      call: async (...args: Parameters<typeof client.call>) => (down ? { kind: "network" } : client.call(...args)),
    } as unknown as typeof client;
    const { host } = render(<Conversation route="R15" client={flaky} io={chatIo()} self={SAMPLE_SELF_ID} organizer={ACTIVE} returnTo="/" />);
    await settle();
    click(buttonNamed(host, "古い項目を読む"));
    await until(() => expect(items(host)).toHaveLength(MESSAGES.length + 1));
    latest = [...MESSAGES, answer];
    act(() => ticks.at(-1)!());
    await until(() => expect(items(host).at(-1)?.textContent).toContain("作り物の新しい答え"));
    expect(items(host)[0]?.textContent).toContain("作り物の古い指示");
    down = true;
    act(() => ticks.at(-1)!());
    await settle();
    expect(items(host)).toHaveLength(MESSAGES.length + 2);
    spy.mockRestore();
  });

  it("項目のメニューの「理由を添えて取り下げる」から、理由の欄に書いた理由を添えて取り下げる", async () => {
    installLocks();
    const { host, calls } = conversation(ACTIVE, SAMPLE_SELF_ID, (name, sent) =>
      name === "organizer_messages.withdraw"
        ? [{ ok: true, item: { message_id: sent[0]!["message_id"], organizer_id: ACTIVE.organizer_id, withdrawn_at: "2026-01-02T03:10:00.000Z" } }]
        : listReply(MESSAGES),
    );
    await settle();
    click(buttonNamed(items(host).at(-1)!, "理由を添えて取り下げる"));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const textarea = dialog.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "作り物の理由");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click([...dialog.querySelectorAll("button")].find((b) => b.textContent === "取り下げる"));
    // 端末のデータを使えないと前の送信の結果を確かめられないので、確認を挟むことがある
    await until(() => expect(calls.some((c) => c.name === "organizer_messages.withdraw")).toBe(true));
    expect(calls.find((c) => c.name === "organizer_messages.withdraw")?.items[0]).toMatchObject({
      reason: "作り物の理由",
      message_id: MESSAGES[7]!["message_id"],
    });
  });

  it("取り下げる理由が長すぎると、欄に文言を出して送らない", async () => {
    installLocks();
    const { host, calls } = conversation(ACTIVE, SAMPLE_SELF_ID, () => listReply(MESSAGES));
    await settle();
    click(buttonNamed(items(host).at(-1)!, "理由を添えて取り下げる"));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    typeInto(dialog.querySelector("textarea"), "x".repeat(10_001));
    click([...dialog.querySelectorAll("button")].find((b) => b.textContent === "取り下げる"));
    await until(() => expect(dialog.querySelector(".nd-error")?.textContent).toBe("理由が長すぎます"));
    expect(calls.filter((c) => c.name === "organizer_messages.withdraw")).toHaveLength(0);
  });

  it("開くと最新へ送り、古い項目を先頭に足しても送り直さない", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const older = { ...MESSAGES[0]!, message_id: "msg_01935b4e-7c2a-7d10-8f3e-00000000f003", body: "作り物の古い指示" };
    const { host } = conversation(ACTIVE, SAMPLE_SELF_ID, (_name, sent) =>
      sent[0]!["cursor"] === undefined ? [{ ok: true, items: MESSAGES, next_cursor: "older" }] : listReply([older]),
    );
    await until(() => expect(scrolled).toHaveBeenCalledTimes(1));
    click(buttonNamed(host, "古い項目を読む"));
    await until(() => expect(items(host)).toHaveLength(MESSAGES.length + 1));
    expect(scrolled).toHaveBeenCalledTimes(1);
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("続きがあれば「古い項目を読む」を出し、古いページを先頭に足す", async () => {
    const older = { ...MESSAGES[0]!, message_id: "msg_01935b4e-7c2a-7d10-8f3e-00000000f002", body: "作り物の古い指示" };
    const { host } = conversation(ACTIVE, SAMPLE_SELF_ID, (_name, sent) =>
      sent[0]!["cursor"] === undefined ? [{ ok: true, items: MESSAGES, next_cursor: "older" }] : listReply([older]),
    );
    await settle();
    click(buttonNamed(host, "古い項目を読む"));
    await until(() => expect(items(host)[0]?.textContent).toContain("作り物の古い指示"));
    expect(items(host)).toHaveLength(MESSAGES.length + 1);
    expect(buttonNamed(host, "古い項目を読む")).toBeUndefined();
  });

  it("本文が空なら送らず、入力欄の文言を出す", async () => {
    const { host, calls } = conversation(ACTIVE, SAMPLE_SELF_ID, messages);
    await settle();
    click(buttonNamed(host, "送る"));
    await settle();
    expect(calls.some((c) => c.name === "organizer_messages.create")).toBe(false);
    expect(host.textContent).toContain("本文を書いてください");
  });

  it("端末のデータを使えるときは 1 手で送る列へ置き、未送信の項目を末尾に出し、取り下げは端末の件を消す", async () => {
    const withdraw = vi.fn(async () => "removed" as const);
    let release: () => void = () => {};
    const device = {
      begin: async () => null,
      apply: async () => "shown",
      deny: async () => "held",
      readSnapshot: async () => ({ kind: "none" }),
      press: vi.fn(async () => "tag-1"),
      withdraw,
      remember: async () => {},
      sent: () => new Promise<void>((resolve) => (release = resolve)),
      records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = conversation(ACTIVE, SAMPLE_SELF_ID, messages, device);
    await settle();
    const textarea = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "まだ送っていない指示");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click(buttonNamed(host, "送る"));
    await settle();
    expect(device.press).toHaveBeenCalledWith(expect.objectContaining({ operation: "organizer_messages.create", targetId: ACTIVE.organizer_id }));
    const last = items(host).at(-1)!;
    expect(last.textContent).toContain("まだ送っていない指示");
    expect(last.textContent).toContain("未送信");
    click(buttonNamed(last, "取り下げる"));
    await settle();
    expect(withdraw).toHaveBeenCalledWith("tag-1", { organizerId: ACTIVE.organizer_id, projectId: ACTIVE.project_id });
    expect(items(host).some((li) => li.textContent?.includes("まだ送っていない指示"))).toBe(false);
    release();
    await settle();
  });

  it("端末が写しに先映しした行（種類・本文・時刻と項目の ID だけを持つ）を、未送信の項目として末尾に出す", async () => {
    const rows = overlayConversation(MESSAGES, { answerTag: "tag-1", organizerId: ACTIVE.organizer_id, projectId: ACTIVE.project_id, input: { kind: "instruction", body: "先映しした指示" }, pressedAt: NOW });
    const device = {
      begin: async () => null,
      apply: async () => "shown",
      deny: async () => "held",
      readSnapshot: async () => ({ kind: "value", value: rows, receivedAt: NOW, generation: 1 }),
      press: async () => null,
      withdraw: async () => "removed",
      remember: async () => {},
      sent: async () => {},
      records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = conversation(ACTIVE, SAMPLE_SELF_ID, messages, device);
    await settle();
    expect(items(host)).toHaveLength(MESSAGES.length + 1);
    const last = items(host).at(-1)!;
    expect(last.getAttribute("data-kind")).toBe("human");
    expect(last.textContent).toContain("先映しした指示");
    expect(last.textContent).toContain("未送信");
    expect(buttonNamed(last, "取り下げる")).toBeDefined();
  });

  it.each([
    ["held", "「送れなかった操作」の一覧で確かめてください"],
    ["unconfirmed", "まだ取り下げられません"],
  ] as const)("端末の件の取り下げが %s なら、項目を元に戻して理由を出す", async (result, note) => {
    const withdraw = vi.fn(async () => result);
    const device = {
      begin: async () => null,
      apply: async () => "shown",
      deny: async () => "held",
      readSnapshot: async () => ({ kind: "none" }),
      press: vi.fn(async () => "tag-1"),
      withdraw,
      remember: async () => {},
      sent: () => new Promise<void>(() => {}),
      records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = conversation(ACTIVE, SAMPLE_SELF_ID, messages, device);
    await settle();
    const textarea = host.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "送信中の指示");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click(buttonNamed(host, "送る"));
    await settle();
    click(buttonNamed(items(host).at(-1)!, "取り下げる"));
    await settle();
    expect(withdraw).toHaveBeenCalledWith("tag-1", { organizerId: ACTIVE.organizer_id, projectId: ACTIVE.project_id });
    expect(items(host).some((li) => li.textContent?.includes("送信中の指示"))).toBe(true);
    expect(host.textContent).toContain(note);
  });
});

// ---- R16 承認待ちの一覧（#28 の Task 13） ----

type ByProject = { byProject: Record<string, [{ items: Record<string, unknown>[] }]> };
type Item = { project_ids?: string[] };

const rowsByProject = (doc: unknown, item: Item) => (doc as ByProject).byProject[item.project_ids![0]!]![0].items;
const allRows = (doc: unknown) => Object.values((doc as ByProject).byProject).flatMap((v) => v[0].items);
const NOTICES = (noticesListDoc as unknown as { normal: [{ items: Record<string, unknown>[] }] }).normal[0].items;
const PROJECT_ROWS = PROJECTS as { project_id: string; team_id: string; name: string }[];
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

// ---- R2・R15 会話の見出しの実行の場所と、終える・再開する（#28 の Task 23） ----

describe("会話の見出しと、終える・再開する（R15）", () => {
  beforeEach(installLocks);

  const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
  const STOPPED = ORGANIZERS.find((o) => o.state === "stopped" && o.created_by === SAMPLE_SELF_ID)!;
  const OTHER = "usr_01935b4e-7c2a-7d10-8f3e-00000000ffff";
  type WriteOver = (name: string, item: Record<string, unknown>) => unknown;

  // 1 件の読み出しは、書き込みが通った後は書いた後の行を返す
  function chat(organizer: OrganizerRow, over: { self?: string | null; write?: WriteOver } = {}) {
    let current = organizer;
    const { client, calls } = chatClientOf<"R15">((name, sent) => {
      if (name === "organizers.get") return [{ ok: true, item: current }];
      if (name === "organizers.close" || name === "organizers.resume") {
        const out = over.write?.(name, sent[0]!);
        if (out !== undefined) return [out];
        current =
          name === "organizers.close"
            ? { ...current, state: "ended", ended_at: "2026-01-02T03:20:00.000Z", version: current.version + 1 }
            : { ...current, state: "active", stop_reason: null, stopped_at: null, version: current.version + 1 };
        return [{ ok: true, item: { organizer_id: current.organizer_id, state: current.state, version: current.version } }];
      }
      return listReply(MESSAGES);
    });
    const frame = { ...FRAME, projectTeams: new Map([[organizer.project_id, TEAM]]) };
    const view = render(
      <OrganizerChatScreen
        client={client}
        io={chatIo()}
        role="unknown"
        frame={frame}
        self={over.self === undefined ? SAMPLE_SELF_ID : over.self}
        params={{ projectId: organizer.project_id, organizerId: organizer.organizer_id }}
      />,
    );
    return { ...view, calls };
  }
  const head = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-organizer-head]")!;
  const dialogButton = (host: HTMLElement, name: string) => [...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === name);

  it("見出しに実行の場所を出し、立てた人には「終える」を出す。ほかの人と終わった会話には出さない", async () => {
    const mine = chat(ACTIVE);
    await until(() => expect(head(mine.host)).not.toBeNull());
    expect(head(mine.host).textContent).toContain("実行の場所: サービスの実行環境");
    expect(buttonNamed(head(mine.host), "終える")).toBeDefined();
    // 動いているものには再開するを出さない
    expect(buttonNamed(head(mine.host), "再開する")).toBeUndefined();

    const machine = chat({ ...ACTIVE, place: "machine" });
    await until(() => expect(head(machine.host)?.textContent).toContain("実行の場所: 手元のマシン"));

    const other = chat(ACTIVE, { self: OTHER });
    await until(() => expect(head(other.host)).not.toBeNull());
    expect(buttonNamed(head(other.host), "終える")).toBeUndefined();
    // 自分の ID を読めないときも立てた人として扱わない
    const unknown = chat(ACTIVE, { self: null });
    await until(() => expect(head(unknown.host)).not.toBeNull());
    expect(buttonNamed(head(unknown.host), "終える")).toBeUndefined();

    const ended = chat({ ...ACTIVE, state: "ended", ended_at: "2026-01-02T00:00:00.000Z" });
    await until(() => expect(head(ended.host)).not.toBeNull());
    expect(buttonNamed(head(ended.host), "終える")).toBeUndefined();
    expect(buttonNamed(head(ended.host), "再開する")).toBeUndefined();
  });

  it("「終える」は、始めたスプリントは止まらないことと戻せないことを確認のダイアログで出し、確定するまで送らず、理由を添えて終える", async () => {
    const { host, calls } = chat(ACTIVE);
    await until(() => expect(buttonNamed(head(host), "終える")).toBeDefined());
    const closes = () => calls.filter((c) => c.name === "organizers.close");
    click(buttonNamed(head(host), "終える"));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("始めたスプリントは止まりません");
    expect(dialog.textContent).toContain("元に戻せません");
    click(dialogButton(host, "やめる"));
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(closes()).toHaveLength(0);

    click(buttonNamed(head(host), "終える"));
    const reason = host.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(reason, "作り物の終える理由");
      reason.dispatchEvent(new Event("input", { bubbles: true }));
    });
    click(dialogButton(host, "終える"));
    await until(() => expect(closes()).toHaveLength(1));
    expect(closes()[0]!.items[0]).toMatchObject({ organizer_id: ACTIVE.organizer_id, version: ACTIVE.version, reason: "作り物の終える理由" });
    expect(closes()[0]!.items[0]!["idempotency_key"]).toEqual(expect.any(String));
    // 終えた後は読み直した状態のバッジを出し、終える・入力欄を出さない
    await until(() => expect(head(host).textContent).toContain("終わった"));
    expect(buttonNamed(head(host), "終える")).toBeUndefined();
    expect(host.querySelector("form.nd-composer")).toBeNull();
  });

  it("終える理由が長すぎると、欄に文言を出して送らない", async () => {
    const { host, calls } = chat(ACTIVE);
    await until(() => expect(buttonNamed(head(host), "終える")).toBeDefined());
    click(buttonNamed(head(host), "終える"));
    typeInto(host.querySelector('[role="dialog"] textarea'), "x".repeat(10_001));
    click(dialogButton(host, "終える"));
    await until(() => expect(host.querySelector('[role="dialog"]')?.textContent).toContain("理由が長すぎます"));
    expect(calls.filter((c) => c.name === "organizers.close")).toHaveLength(0);
  });

  it("理由を書かずに終えると、アイテムに理由を持たせない", async () => {
    const { host, calls } = chat(ACTIVE);
    await until(() => expect(buttonNamed(head(host), "終える")).toBeDefined());
    click(buttonNamed(head(host), "終える"));
    click(dialogButton(host, "終える"));
    await until(() => expect(calls.some((c) => c.name === "organizers.close")).toBe(true));
    expect(calls.find((c) => c.name === "organizers.close")!.items[0]).not.toHaveProperty("reason");
  });

  it("立てた人に「再開する」が出て、押すと organizers.resume を送り、状態のバッジが変わる", async () => {
    const { host, calls } = chat(STOPPED);
    await until(() => expect(buttonNamed(head(host), "再開する")).toBeDefined());
    expect(head(host).textContent).toContain("止まった");
    click(buttonNamed(head(host), "再開する"));
    await until(() => expect(calls.some((c) => c.name === "organizers.resume")).toBe(true));
    expect(calls.find((c) => c.name === "organizers.resume")!.items[0]).toMatchObject({ organizer_id: STOPPED.organizer_id, version: STOPPED.version });
    await until(() => expect(head(host).textContent).toContain("入力待ち"));
    expect(buttonNamed(head(host), "再開する")).toBeUndefined();
  });

  it("ほかの人には、止まったオーガナイザーでも「再開する」を出さない", async () => {
    const { host } = chat(STOPPED, { self: OTHER });
    await until(() => expect(head(host)?.textContent).toContain("止まった"));
    expect(buttonNamed(head(host), "再開する")).toBeUndefined();
  });

  it("再開が拒まれたら、理由を出して読み直す", async () => {
    const { host, calls } = chat(STOPPED, { write: () => ({ ok: false, status: 409, reason: "organizer_limit" }) });
    await until(() => expect(buttonNamed(head(host), "再開する")).toBeDefined());
    const reads = () => calls.filter((c) => c.name === "organizers.get").length;
    const before = reads();
    click(buttonNamed(head(host), "再開する"));
    await until(() => expect(head(host).textContent).toContain("動かせるオーガナイザーの数の上限です"));
    expect(reads()).toBeGreaterThan(before);
  });

  it.each([
    ["delegation_ended", true, null],
    ["creator_lost_access", false, null],
    ["project_transferred", true, null],
    ["usage_limit", true, `/t/${TEAM}/usage`],
    ["organizer_limit", true, null],
    ["start_failed", true, `/t/${TEAM}/execution`],
    ["machine_offline", false, `/t/${TEAM}/execution`],
  ] as const)("止まった理由が %s なら、理由と、理由に応じた手を出す（再開する: %s・行き先: %s）", async (reason, resumable, to) => {
    const { host } = chat({ ...STOPPED, stop_reason: reason });
    await until(() => expect(head(host)).not.toBeNull());
    expect(buttonNamed(head(host), "再開する") !== undefined).toBe(resumable);
    const links = [...head(host).querySelectorAll<HTMLAnchorElement>("a[data-stop-action]")].map((a) => a.getAttribute("href"));
    expect(links).toEqual(to === null ? [] : [to]);
  });

  it("つながっていなければ、「終える」と「再開する」を押せなくし、つながると使える旨を出す", async () => {
    const { client } = chatClientOf<"R15">(() => []);
    const io = { ...chatIo(), online: () => false };
    const { host } = render(<OrganizerHead client={client} io={io} self={SAMPLE_SELF_ID} organizer={STOPPED} teamId={TEAM} returnTo="/" onChanged={() => {}} />);
    await settle();
    expect(buttonNamed(head(host), "再開する")?.disabled).toBe(true);
    expect(buttonNamed(head(host), "終える")?.disabled).toBe(true);
    expect(head(host).textContent).toContain("つながると使えます");
  });
});

describe("一覧の右の段の会話の見出し（R2）", () => {
  beforeEach(installLocks);

  it("右の段の会話にも実行の場所と、立てた人の「再開する」を出し、押すと一覧の状態のバッジが変わる", async () => {
    const stopped = ORGANIZERS.find((o) => o.state === "stopped")!;
    let rows = [...ORGANIZERS];
    const resumed = (o: OrganizerRow): OrganizerRow => ({ ...o, state: "active", stop_reason: null, stopped_at: null, version: o.version + 1 });
    const { client, calls } = chatClientOf<"R2">((name, sent) => {
      if (name === "organizers.resume") {
        rows = rows.map((o) => (o.organizer_id === sent[0]!["organizer_id"] ? resumed(o) : o));
        return [{ ok: true, item: { organizer_id: stopped.organizer_id, state: "active", version: stopped.version + 1 } }];
      }
      if (name === "organizers.list") return listReply(rows);
      if (name === "projects.list") return listReply(PROJECTS);
      return listReply(name === "teams.list" ? [] : MESSAGES);
    });
    const { host } = render(<OrganizersView sections={SERVICE_READS} teamClient={NO_TEAM_CLIENT} client={client} io={chatIo()} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />);
    const pane = () => host.querySelector<HTMLElement>(".nd-organizers-chat [data-organizer-head]");
    await until(() => expect(pane()?.textContent).toContain("実行の場所"));
    expect(host.querySelector(".nd-organizers-chat")?.getAttribute("data-chat")).toBe(stopped.organizer_id);
    click(buttonNamed(pane()!, "再開する"));
    await until(() => expect(calls.some((c) => c.name === "organizers.resume")).toBe(true));
    const state = () => host.querySelector(`[data-organizer="${stopped.organizer_id}"]`)?.getAttribute("data-organizer-state");
    await until(() => expect(state()).toBe("active"));
    // 並びが替わっても右の段の会話は入れ替えない
    expect(host.querySelector(".nd-organizers-chat")?.getAttribute("data-chat")).toBe(stopped.organizer_id);
  });
});

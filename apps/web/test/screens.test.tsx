import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import approvalsListDoc from "@nd-factory/contracts/generated/dummy/approvals.list.json";
import noticesListDoc from "@nd-factory/contracts/generated/dummy/notices.list.json";
import projectsListDoc from "@nd-factory/contracts/generated/dummy/projects.list.json";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { SAMPLE_SELF_ID } from "@nd-factory/contracts/operations";
import { act, type ReactNode, useState } from "react";
import { createMemoryRouter, type InitialEntry, Link, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, type AppDeps, frameStateOf, SCREENS, useFrameData } from "../src/app/App.tsx";
import type { FrameState } from "../src/app/operations.ts";
import { frameClientOf, type RouteClient, type RouteParams, type ScreenIo } from "../src/app/operations.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { RELOAD_INTERVAL_MS } from "../src/offline/sync.ts";
import { ApprovalsScreen } from "../src/screens/approvals.tsx";
import { createDetailMarks, DetailMarksContext } from "../src/screens/shared/detail-marks.ts";
import { AnsweredContext, WaitingSide } from "../src/screens/waiting-list.tsx";
import type { BellItem } from "../src/screens/frame/bell-items.ts";
import { BY_FOCUS } from "../src/screens/frame/dock-places.ts";
import { DetailTabContext } from "../src/screens/frame/detail-tab.ts";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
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
import { buttonNamed, click, NOW, render, unmountAll, until } from "./support/render.tsx";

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

describe("機能のページの表", () => {
  // 仮のページ（placeholder.tsx）を消し、R1 のほかのルートがすべて機能のページを持つ（#28 の受け入れ条件 27）
  it("R1 のほかのルートはすべて、表に機能のページを持つ", () => {
    const missing = ROUTES.filter((r) => r.id !== "R1" && SCREENS[r.id as Exclude<RouteId, "R1">] === undefined).map((r) => r.id);
    expect(missing).toEqual([]);
    expect(Object.keys(SCREENS).sort()).toEqual(ROUTES.filter((r) => r.id !== "R1").map((r) => r.id).sort());
  });

  it("ページの置き場に仮のページのモジュールが無い", () => {
    const modules = Object.keys(import.meta.glob("../src/screens/**/*.tsx"));
    expect(modules.filter((path) => /placeholder/i.test(path))).toEqual([]);
  });
});

describe("サインインのページとアカウントの設定", () => {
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

  // 各社のロゴと色の印（#718）。ロゴは読み上げに出さず、ボタンの名前は文言だけにする
  it("サインインのボタンは、製品の名前とロゴの下に縦に並び、各社のロゴを持つ", () => {
    const { host } = render(<SigninScreen idps={["google", "github"]} onSignin={() => {}} offline={false} />);
    const card = host.querySelector(".nd-signin-card");
    expect(card?.querySelector(".nd-signin-brand")?.textContent).toBe("nd-factory");
    expect(card?.querySelector("h1")?.textContent).toBe("サインイン");
    const buttons = [...(card?.querySelectorAll<HTMLButtonElement>(".nd-signin-idps button") ?? [])];
    expect(buttons.map((b) => b.dataset["idp"])).toEqual(["google", "github"]);
    for (const button of buttons) expect(button.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(buttons[0]?.querySelectorAll("path")).toHaveLength(4);
  });

  // 文言の出典は i18n/messages/ja/common/signin.json の signin.moved（#693・#718）
  it("古い URL から移ってきたときは、カードの上に URL が変わった知らせを出し、閉じられる。閉じたら見出しへフォーカスを移す", () => {
    const moved = render(<SigninScreen idps={["google"]} onSignin={() => {}} offline={false} moved />).host;
    const note = moved.querySelector('[role="note"]');
    expect(note?.textContent).toContain("URL が変わりました");
    expect(note?.nextElementSibling?.className).toBe("nd-signin-card");
    click(moved.querySelector('button[aria-label="閉じる"]'));
    expect(moved.querySelector('[role="note"]')).toBeNull();
    expect(document.activeElement).toBe(moved.querySelector("h1"));
    const plain = render(<SigninScreen idps={["google"]} onSignin={() => {}} offline={false} />).host;
    expect(plain.querySelector('[role="note"]')).toBeNull();
  });

  it("サインインのボタンは、オフラインでは押せず理由を出す", () => {
    const { host } = render(<SigninScreen idps={["google"]} onSignin={() => {}} offline />);
    expect(buttonNamed(host, "Google でサインイン")?.disabled).toBe(true);
    expect(host.textContent).toContain("オンラインになると使えます");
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

  it.each(ROUTES.map((r) => [r.path.replace(/:\w+\??/g, "x_1"), r.id]))("%s は %s", async (path, id) => {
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
    expect(waiting.host.textContent).toContain("サインインの設定を待っています");
    waiting.done();

    const signinWith = vi.fn(noop);
    const signin = await draw({ kind: "signin", idps: ["google"], signin: signinWith });
    expect(signin.host.querySelector('[role="alert"]')).toBeNull();
    click(buttonNamed(signin.host, "Google でサインイン"));
    expect(signinWith).toHaveBeenCalledWith("google");
    signin.done();

    // サインインを確定できなかったとき（#4 の受け入れ条件 74）
    const rejected = await draw({ kind: "signin", idps: ["google"], signin: noop, failed: true });
    expect(rejected.host.querySelector('[role="alert"]')?.textContent).toBe("サインインを完了できませんでした。もう一度サインインしてください");
    rejected.done();

    // 現状固定: IdP の側の誤り・移ってきた知らせ・やり直しの操作は、起動の状態にあるときだけ出す
    const restart = vi.fn(noop);
    const full = await draw({ kind: "signin", idps: ["google"], signin: noop, idpError: "denied", moved: true, restart });
    expect(full.host.querySelector('[data-part="idp-error"]')?.textContent).toContain("Google か GitHub の側でサインインが断られました");
    expect(full.host.querySelector('[data-part="moved-notice"]')).not.toBeNull();
    click(full.host.querySelector('[data-part="signin-restart"]'));
    expect(restart).toHaveBeenCalledOnce();
    full.done();
    const bare = await draw({ kind: "signin", idps: ["google"], signin: noop });
    expect(bare.host.querySelector('[data-part="idp-error"]')).toBeNull();
    expect(bare.host.querySelector('[data-part="moved-notice"]')).toBeNull();
    expect(bare.host.querySelector('[data-part="signin-restart"]')).toBeNull();
    bare.done();

    // 初めて見るログインの案内（#720）。「新しく始める」を押したときだけ start を呼び、起動が返した次の状態を出す
    const start = vi.fn(async (): Promise<BootState> => ({ kind: "signin", idps: ["google"], signin: noop }));
    const back = vi.fn(async (): Promise<BootState> => ({ kind: "signin", idps: ["google"], signin: noop }));
    const first = await draw({ kind: "first_signin", start, back });
    expect(first.host.querySelector("h1")?.textContent).toBe("初めてのサインインです");
    expect(first.host.textContent).toContain("既に別の方法で使っているなら、そちらでサインインしてから、設定でこの方法を追加してください");
    expect(start).not.toHaveBeenCalled();
    click(buttonNamed(first.host, "新しく始める"));
    expect(start).toHaveBeenCalledOnce();
    expect(back).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(first.host.querySelector('[data-state="signin"]')).not.toBeNull(), { interval: 1 });
    first.done();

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

  it("ready は枠の中にページを出し、R1 を開くと idps の選択肢でサインインし直せる", async () => {
    window.history.replaceState(null, "", "/me");
    const ready = await draw({ kind: "ready", self: { kind: "ok", user: ROW }, idps: ["google"], relogin: noop, api: API });
    expect(ready.host.querySelector("main h1")?.textContent).toBe("設定");
    await vi.waitFor(() => expect(ready.host.textContent).toContain("sub-1"), { interval: 1 });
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

  it("枠には「承認待ち・問い合わせ」の入口を 1 つだけ置き、ベルの一覧は置かない。読めるまで件数を出さず、読めていないと説明する。waiting_counts.get は読まない（#994）", async () => {
    window.history.replaceState(null, "", "/me");
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, idps: ["google" as const], relogin: noop, api: API };
    const frameSend = vi.fn<ApiSender>(async () => ({ kind: "aborted", reason: "session" }));
    const shown = await draw(ready, { sender: () => frameSend });
    expect(shown.host.querySelector('[data-nav="notices"]')).toBeNull();
    const entries = shown.host.querySelectorAll('[data-nav="waiting"]');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.getAttribute("href")).toBe("/approvals");
    expect(entries[0]?.querySelector("[data-count]")).toBeNull();
    expect(document.getElementById(entries[0]?.getAttribute("aria-describedby") ?? "")?.textContent).toBe("読み込めていません");
    expect(frameSend.mock.calls.filter(([call]) => call.name === "waiting_counts.get")).toEqual([]);
    shown.done();
    window.history.replaceState(null, "", "/");
  });

  it("アカウントのメニューは 1 か所だけに出す。サイドバーを並べない幅ではヘッダーに、並べる幅ではアクティビティバーに置く（#995・#2221）", async () => {
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, idps: ["google" as const], relogin: noop, api: API };
    const placesOf = (host: HTMLElement) => [...host.querySelectorAll(".nd-account")].map((e) => (e.closest(".nd-header") === null ? (e.closest(".nd-activity-bar") === null ? "other" : "activity") : "header"));
    const narrow = await draw(ready);
    expect(placesOf(narrow.host)).toEqual(["header"]);
    narrow.done();

    // jsdom は matchMedia と ResizeObserver を持たないので、横に並べる幅に当たるものと、何もしないものを置く
    const matchMedia = (query: string) => ({ matches: query === "(min-width: 640px)", media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
    Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true, writable: true });
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    try {
      const wide = await draw(ready);
      // パネルの配置は遅れて読み込むので、アクティビティバーが描かれるまで待つ
      await vi.waitFor(async () => {
        await settle();
        expect(placesOf(wide.host)).toEqual(["activity"]);
      }, { timeout: 10_000 });
      expect(wide.host.querySelector('.nd-header [data-nav="account"]')).toBeNull();
      wide.done();
    } finally {
      Reflect.deleteProperty(window, "matchMedia");
      vi.unstubAllGlobals();
    }
  });

  it("?open=notices を付けた URL は、「承認待ち・問い合わせ」のページを開く（#994）", async () => {
    window.history.replaceState(null, "", "/me?open=notices");
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, idps: ["google" as const], relogin: noop, api: API };
    const shown = await draw(ready, { sender: () => async () => ({ kind: "aborted", reason: "session" }) });
    expect(window.location.pathname).toBe("/approvals");
    expect(window.location.search).toBe("");
    expect(shown.host.querySelector("main h1")?.textContent).toBe("承認待ち・問い合わせ");
    shown.done();
    window.history.replaceState(null, "", "/");
  });

  it("言語を替えると、フロントの文言が翻訳のファイルの文に変わる", async () => {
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

  // 枠の 2 つの操作に答える送信の口。teams.list は 2 ページに分け、対象のチームの行を 2 ページ目に置く
  const sender = (over: Partial<Record<string, ApiSender>> = {}) =>
    vi.fn<ApiSender>(async (call) => {
      const own = over[call.name];
      if (own !== undefined) return own(call);
      const cursor = (call.items[0] as { cursor?: string }).cursor;
      switch (call.name) {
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

  it("プロジェクトの名前と割り当てたチームを、枠の操作の結果から作る", async () => {
    const { seen } = probe(sender(), "R2", {});
    await vi.waitFor(() => expect(seen.frame?.projectNames).toEqual(new Map([[PROJECT, "acme-web"]])), { interval: 1 });
    expect(seen.frame?.projectTeams).toEqual(new Map([[PROJECT, TEAM_A]]));
  });

  it("前に開いたチームと役割が違っても、対象のチームの役割を渡す。対象の行が 2 ページ目にあっても読んでから決める", async () => {
    const { seen, move } = probe(sender(), "R9", { teamId: TEAM_A });
    await vi.waitFor(() => expect(seen.frame?.role(null)).toBe("owner"), { interval: 1 });
    move("R9", { teamId: TEAM_B });
    expect(seen.frame?.role(null)).toBe("member");
    // プロジェクトの項目は、前に開いたチームでなく、プロジェクトの割り当て先のチームで決める
    expect(seen.frame?.role({ team_id: TEAM_A })).toBe("owner");
    // 役割で出し分けないルートでは unknown
    move("R2", {});
    expect(seen.frame?.role(null)).toBe("unknown");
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
    await vi.waitFor(() => expect(seen.frame?.projectNames.get(PROJECT)).toBe("acme-web"), { interval: 1 });
    expect(seen.frame?.role(null)).toBe("unknown");
    await act(async () => release?.());
    await vi.waitFor(() => expect(seen.frame?.role(null)).toBe("owner"), { interval: 1 });
  });

  it("プロジェクトのページの古い URL は、ヘッダーのチームをそのプロジェクトのチームに替えて、セッションの一覧へ移す（#632）", async () => {
    window.history.replaceState(null, "", `/p/${PROJECT}/sprints/spr_1`);
    const host = document.createElement("div");
    document.body.append(host);
    const { createRoot } = await import("react-dom/client");
    const root = createRoot(host);
    const ready = { kind: "ready" as const, self: { kind: "ok" as const, user: ROW }, idps: ["google" as const], relogin: async () => {}, api: API };
    await act(async () => root.render(<App deps={deps({ sender: () => sender() })} state={ready} />));
    await vi.waitFor(() => expect(window.location.pathname).toBe("/"), { interval: 1 });
    click(host.querySelector(".nd-teams > button"));
    await vi.waitFor(() => expect(host.querySelector('.nd-teams [aria-pressed="true"]')?.getAttribute("data-team")).toBe(TEAM_A), { interval: 1 });
    act(() => root.unmount());
    host.remove();
  });

  it("読めないときはプロジェクトの名前と役割を出さない", async () => {
    const down: ApiSender = async () => ({ kind: "network", owner: OWNER });
    const { seen } = probe(sender({ "teams.list": down, "projects.list": down }), "R9", { teamId: TEAM_A });
    await settle();
    expect(seen.frame?.projectNames.size).toBe(0);
    expect(seen.frame?.role(null)).toBe("unknown");
  });

  it("ページを移ってもチームを読み直さずに残し、つながっていなくてもアカウントのメニューとチームの切り替えに出す", async () => {
    window.history.replaceState(null, "", "/");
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
    // アカウントのメニューは所属チームを一覧にせず、読んだチームから「チーム」の 1 行の行き先を決める（#1558）
    const teamLink = () => host.querySelector<HTMLAnchorElement>('.nd-account a[data-account="team"]');
    open("nd-account");
    await vi.waitFor(() => expect(teamLink()?.getAttribute("href")).toBe(`/t/${TEAM_A}`), { interval: 1 });
    const reads = (name: string) => send.mock.calls.filter(([call]) => call.name === name).length;
    const before = { teams: reads("teams.list"), projects: reads("projects.list") };

    // つながりが切れた後に、アカウントのメニューから別のページへ移る
    await act(async () => {
      online = false;
      for (const l of listeners) l();
    });
    click(teamLink());
    await settle();
    expect(window.location.pathname).toBe(`/t/${TEAM_A}`);
    open("nd-account");
    expect(teamLink()?.getAttribute("href")).toBe(`/t/${TEAM_A}`);
    open("nd-teams");
    expect([...host.querySelectorAll(".nd-teams li button")].map((e) => e.textContent)).toEqual(["すべてのチーム", "acme", "acme-lab"]);
    expect({ teams: reads("teams.list"), projects: reads("projects.list") }).toEqual(before);

    act(() => root.unmount());
    host.remove();
    window.history.replaceState(null, "", "/");
  });

  it("サインインのページでは枠の操作を読まない", async () => {
    const send = sender();
    probe(send, "R1", {});
    await settle();
    expect(send).not.toHaveBeenCalled();
  });
});

// ---- フロントのテストの共通の作り物 ----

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

const listReply = (items: unknown[]) => [{ ok: true, items, next_cursor: null }];
const FRAME = { projectNames: new Map(), projectTeams: null, teams: null, role: () => "unknown" as const };
// ---- R16 承認待ちの一覧（#28 の Task 13） ----

type ByProject = { byProject: Record<string, [{ items: Record<string, unknown>[] }]> };
type Item = { project_ids?: string[] };

const rowsByProject = (doc: unknown, item: Item) => (doc as ByProject).byProject[item.project_ids![0]!]![0].items;
const allRows = (doc: unknown) => Object.values((doc as ByProject).byProject).flatMap((v) => v[0].items);
const NOTICES = (noticesListDoc as unknown as { normal: [{ items: Record<string, unknown>[] }] }).normal[0].items;
const PROJECT_ROWS = (projectsListDoc as unknown as { normal: [{ items: unknown[] }] }).normal[0].items as { project_id: string; team_id: string; name: string; shared_document_repository: string | null }[];
const WAITING = allRows(approvalsListDoc).sort(
  (a, b) => Date.parse(a["waiting_since"] as string) - Date.parse(b["waiting_since"] as string),
);
const idOfWaiting = (row: Record<string, unknown>) => row["approval_id"] as string;
// 自分の PC で待つ承認だけが自分の答えを待ち、ほかの人の PC のもの（置き場が返らない）は別の節に並ぶ。
// オーガナイザーが先に捌いている依頼（answerable が偽）は、どの節にも並ばない（#1385）
const HELD = WAITING.filter((row) => row["answerable"] === false);
const MINE = WAITING.filter((row) => row["place"] !== null && row["answerable"] !== false);
const OTHERS = WAITING.filter((row) => row["place"] === null);

type R16Options = { notices?: readonly Record<string, unknown>[]; tab?: { named: () => void; gone: () => void; close: () => void }; extra?: ReactNode; feed?: Partial<typeof NO_FEED>; fail?: (name: string, project: string) => boolean; empty?: readonly string[]; settled?: ReadonlySet<string>; device?: ScreenDevice; now?: number; self?: string | null; bell?: readonly BellItem[]; machines?: readonly unknown[]; containers?: readonly unknown[]; projects?: readonly unknown[]; answers?: Record<string, (item: Record<string, unknown>) => unknown>; at?: InitialEntry };

function approvalsScreen(options: R16Options = {}) {
  const calls: { name: string; items: readonly Record<string, unknown>[] }[] = [];
  const docs: Record<string, unknown> = {
    "approvals.list": approvalsListDoc,
  };
  const client = {
    call: async (name: string, sent: readonly Record<string, unknown>[]) => {
      calls.push({ name, items: sent });
      const answer = options.answers?.[name];
      if (answer !== undefined) return replyOf(sent.map(answer));
      if (name === "approvals.get") return replyOf([{ ok: false, status: 404, reason: "not_found" }]);
      if (name === "notices.list") return replyOf(listReply([...(options.notices ?? NOTICES)]));
      if (name === "notices.mark_read") return replyOf(sent.map(({ notice_id }) => ({ ok: true, item: { notice_id, read_at: "2026-01-03T00:00:00.000Z" } })));
      const projects = sent.map((i) => (i as Item).project_ids![0]!);
      if (projects.some((p) => options.fail?.(name, p) === true)) {
        return { kind: "response", status: 503, result: { ok: false, status: 503, reason: "unavailable" }, retryAfter: null, date: null, owner: OWNER_SESSION };
      }
      return replyOf(
        sent.map((i) => ({ ok: true, items: options.empty?.includes(name) === true ? [] : rowsByProject(docs[name], i as Item).filter((row) => options.settled?.has(idOfWaiting(row)) !== true), next_cursor: null })),
      );
    },
  } as unknown as RouteClient<"R16">;
  const feed = { ...NO_FEED, kind: "ready" as const, bell: options.bell ?? [], machines: (options.machines ?? []) as typeof NO_FEED.machines, containers: (options.containers ?? []) as typeof NO_FEED.containers, projects: (options.projects ?? []) as typeof NO_FEED.projects, reload: vi.fn(), ...options.feed };
  // 枠が 1 つ持つ印の置き場
  const marks = createDetailMarks();
  const tree = (over: Partial<typeof NO_FEED>) => (
    <SessionFeedContext value={{ ...feed, ...over }}>
      <DetailMarksContext value={marks}>
      <DetailTabContext value={options.tab ?? null}>
        <ApprovalsScreen
          client={client}
          io={chatIo(options.device ?? null, options.now)}
          role="unknown"
          frame={FRAME}
          self={options.self === undefined ? SAMPLE_SELF_ID : options.self}
          params={{}}
          projects={async () => ({ kind: "ok", items: PROJECT_ROWS, date: null })}
        />
      </DetailTabContext>
      </DetailMarksContext>
      {options.extra}
    </SessionFeedContext>
  );
  const view = render(tree({}), {}, options.at ?? "/approvals");
  // 枠の一覧だけを替えて描き直す
  return { ...view, calls, feed, feedChanged: (over: Partial<typeof NO_FEED>) => view.rerender(tree(over)) };
}

const sectionsIn = (host: HTMLElement) => [...host.querySelectorAll("[data-section]")].map((e) => e.getAttribute("data-section"));
const rowIdsIn = (host: HTMLElement, section: string) =>
  [...host.querySelectorAll(`[data-section="${section}"] [data-row]`)].map((e) => e.getAttribute("data-row"));

describe("承認待ちの一覧（R16）", () => {
  beforeEach(installLocks);

  it("自分の答えを待つもの・ほかの人の答えを待つものの順に節を出し、待ち始めた古い順に並べる", async () => {
    const { host, calls } = approvalsScreen();
    await until(() => expect(sectionsIn(host)).toEqual(["waiting", "others"]));
    expect(OTHERS.length).toBeGreaterThan(0);
    expect(rowIdsIn(host, "waiting")).toEqual(MINE.map(idOfWaiting));
    expect(rowIdsIn(host, "others")).toEqual(OTHERS.map(idOfWaiting));
    expect(HELD.length).toBeGreaterThan(0);
    for (const row of HELD) expect(host.querySelector(`[data-row="${idOfWaiting(row)}"]`)).toBeNull();
    // 節の読み出しは、プロジェクトごとのアイテムで送る
    expect(calls.find((c) => c.name === "approvals.list")?.items).toEqual(
      PROJECT_ROWS.map((p) => ({ state: "waiting", project_ids: [p.project_id] })),
    );
  });

  it("人を待つ行は、種類のバッジ・プロジェクトの名前・リポジトリと課題・題・待ち時間・未読の点・始めたオーガナイザー・止まることを出し、行は同じページで材料を開くリンクになる", async () => {
    const { host } = approvalsScreen();
    const approval = allRows(approvalsListDoc).find((r) => r["gate"] === "design")!;
    const row = () => host.querySelector(`[data-row="${approval["approval_id"] as string}"]`)!;
    await until(() => expect(row().querySelector("[data-unread]")).not.toBeNull());
    expect(row().textContent).toContain("設計の承認");
    expect(row().textContent).toContain("acme-web");
    expect(row().textContent).toContain("acme/web#12");
    expect(row().textContent).toContain(approval["title"] as string);
    expect(row().textContent).toContain("待機");
    expect(row().textContent).toContain(approval["organizer_title"] as string);
    expect(row().querySelector("a")?.getAttribute("href")).toBe(`/approvals?item=${encodeURIComponent(`approval:${approval["approval_id"] as string}`)}`);
    expect(row().querySelector('[data-part="blocks"]')?.textContent).toContain("実装が始まりません");
  });

  it("要求の承認の行は、種類の名前と、作り始めないことを出す（#1960）", async () => {
    const { host } = approvalsScreen();
    const approval = allRows(approvalsListDoc).find((r) => r["gate"] === "requirement")!;
    const row = () => host.querySelector(`[data-row="${approval["approval_id"] as string}"]`);
    await until(() => expect(row()?.textContent).toContain("要求の承認"));
    expect(row()?.querySelector('[data-part="blocks"]')?.textContent).toContain("作り始めません");
  });

  it("フロントから答えられない開発コンテナの承認は、件数にも別の節にも並べない。許すと並ぶ（#952）", async () => {
    const machinesWith = (input: boolean) => [...new Set(MINE.map((row) => (row["place"] as { machine_id: string }).machine_id))].map((machine_id) => ({ machine_id, name: "acme-pc", dev_container_input: input }));
    const refused = approvalsScreen({ machines: machinesWith(false) }).host;
    await until(() => expect(rowIdsIn(refused, "others")).toEqual(OTHERS.map(idOfWaiting)));
    expect(rowIdsIn(refused, "waiting")).toEqual([]);
    const allowed = approvalsScreen({ machines: machinesWith(true) }).host;
    await until(() => expect(rowIdsIn(allowed, "waiting")).toEqual(MINE.map(idOfWaiting)));
  });

  it("待ち時間は、フロントの口の時計で数える（ダミーの mode では、見本の日時と同じ基準のダミーの時計）", async () => {
    // 翻訳の文脈の時刻（端末の時刻）は NOW のままで、フロントの口の時計だけを見本の直後にする
    const { host } = approvalsScreen({ now: Date.parse("2026-01-02T03:00:00.000Z") });
    const approval = allRows(approvalsListDoc).find((r) => r["gate"] === "design")!;
    await until(() => expect(host.querySelector(`[data-row="${approval["approval_id"] as string}"]`)?.textContent).toContain("待機 2 時間"));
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

  describe("未読の通知が 2 件以上ある行（#3833）", () => {
    const first = NOTICES.find((n) => n["read_at"] === null)!;
    const noticeIdAt = (n: number) => `${(first["notice_id"] as string).slice(0, -3)}${String(n).padStart(3, "0")}`;
    const unreadOf = (count: number) => Array.from({ length: count }, (_, n) => ({ ...first, notice_id: noticeIdAt(n) }));
    const linkIn = (host: HTMLElement) => host.querySelector(`[data-row="${first["target_id"] as string}"]`)?.querySelector("a") ?? null;
    const shown = (host: HTMLElement) => until(() => expect(host.querySelector(`[data-row="${first["target_id"] as string}"] [data-unread]`)).not.toBeNull());
    const sentIn = (calls: ReturnType<typeof approvalsScreen>["calls"]) => calls.filter((c) => c.name === "notices.mark_read").map((c) => c.items.map((item) => item["notice_id"]));

    it("既読にする要求を 1 回だけ送り、押し直しても送り直さない", async () => {
      const { host, calls } = approvalsScreen({ notices: unreadOf(3) });
      await shown(host);
      click(linkIn(host));
      await until(() => expect(sentIn(calls)).toEqual([[0, 1, 2].map(noticeIdAt)]));
      await act(async () => {});
      click(linkIn(host));
      await act(async () => {});
      expect(sentIn(calls)).toHaveLength(1);
    });

    it.each([404, 503])("1 件が %i で失敗したら、次に選んだときにその 1 件だけを送り直す", async (status) => {
      const answer = ({ notice_id }: Record<string, unknown>) => (notice_id === noticeIdAt(1) ? { ok: false, status, reason: "unavailable" } : { ok: true, item: { notice_id, read_at: "2026-01-03T00:00:00.000Z" } });
      const { host, calls } = approvalsScreen({ notices: unreadOf(3), answers: { "notices.mark_read": answer } });
      await shown(host);
      click(linkIn(host));
      await until(() => {
        click(linkIn(host));
        expect(sentIn(calls).slice(0, 2)).toEqual([[0, 1, 2].map(noticeIdAt), [noticeIdAt(1)]]);
      });
    });

    it("未読の通知が無ければ送らない", async () => {
      const { host, calls } = approvalsScreen({ notices: [] });
      await until(() => expect(linkIn(host)).not.toBeNull());
      click(linkIn(host));
      await act(async () => {});
      expect(sentIn(calls)).toEqual([]);
    });

    it("端末のデータを使えるときは、まとめて送る列に置き、後で断られた件だけを次に選んだときに置き直す", async () => {
      const pressed: [string, boolean | undefined][] = [];
      const device = {
        begin: async () => ({ fetchSeq: 1, generation: 0, owner: OWNER_SESSION }),
        apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
        deny: async () => "held",
        readSnapshot: async () => ({ kind: "none" }),
        press: async (draft: { targetId: string }, more?: boolean) => (pressed.push([draft.targetId, more]), "tag-1"),
        pending: async () => [],
        pendingOf: async () => [],
        takeRejection: (targetId: string) => (targetId === noticeIdAt(1) ? "not_found" : null),
        watch: () => () => {},
        records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
        subscribe: () => () => {},
      } as unknown as ScreenDevice;
      const { host } = approvalsScreen({ notices: unreadOf(2), device });
      await shown(host);
      click(linkIn(host));
      await until(() => expect(pressed).toEqual([[noticeIdAt(0), true], [noticeIdAt(1), undefined]]));
      click(linkIn(host));
      await until(() => expect(pressed.slice(2)).toEqual([[noticeIdAt(1), undefined]]));
    });
  });

  it("通知から開く（?item=…&notice=…）と、その行の詳細を開き、その通知を既読にする（#1329）", async () => {
    const unread = NOTICES.find((n) => n["read_at"] === null)!;
    const at = `/approvals?${new URLSearchParams({ item: `approval:${unread["target_id"] as string}`, notice: unread["notice_id"] as string })}`;
    const { host, calls } = approvalsScreen({ at });
    await until(() => expect(host.querySelector('[data-part="detail"]')).not.toBeNull());
    await until(() =>
      expect(calls.filter((c) => c.name === "notices.mark_read").map((c) => c.items)).toEqual([[{ notice_id: unread["notice_id"] }]]),
    );
  });

  it.each([["slack", { via: "slack" }], ["acme", {}]])("URL の via=%s は、知っている通知の種類のときだけ既読の要求に添える（#2580）", async (via, added) => {
    const unread = NOTICES.find((n) => n["read_at"] === null)!;
    const { calls } = approvalsScreen({ at: `/approvals?${new URLSearchParams({ item: `approval:${unread["target_id"] as string}`, notice: unread["notice_id"] as string, via })}` });
    await until(() => expect(calls.filter((c) => c.name === "notices.mark_read").map((c) => c.items)).toEqual([[{ notice_id: unread["notice_id"], ...added }]]));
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
      pendingOf: async () => [],
      watch: () => () => {},
      records: { claim: async () => ({ kind: "session" }), update: async () => {}, remove: async () => {} },
      subscribe: () => () => {},
    } as unknown as ScreenDevice;
    const { host } = approvalsScreen({ device });
    const row = () => host.querySelector(`[data-row="${unread["target_id"] as string}"]`)!;
    await until(() => {
      expect(row().querySelector("[data-unread]")).not.toBeNull();
      expect(row().textContent).toContain("オンラインになってから確定");
    });
    click(row().querySelector("a"));
    await until(() => expect(pressed).toMatchObject([{ operation: "notices.mark_read", targetId: unread["notice_id"] }]));
  });

  it("一部のプロジェクトを読めないとき、読めた分を出し、読めなかった数だけを上に出して名前を出さない", async () => {
    const failed = PROJECT_ROWS[1]!;
    const { host } = approvalsScreen({ fail: (_name, p) => p === failed.project_id });
    await until(() => expect(host.querySelector("[data-unread-projects]")?.textContent).toBe("読めないプロジェクトが 1 件あります"));
    const shown = [...rowIdsIn(host, "waiting"), ...rowIdsIn(host, "others")];
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.sort()).toEqual(WAITING.filter((r) => r["project_id"] !== failed.project_id).map(idOfWaiting).sort());
    expect(host.textContent).not.toContain(failed.name);
  });

  it("人を待つものが 0 でも読めないプロジェクトがあれば、節の中に 1 行を出す", async () => {
    const failed = PROJECT_ROWS[1]!;
    const { host } = approvalsScreen({ empty: ["approvals.list"], fail: (_name, p) => p === failed.project_id });
    await until(() => expect(sectionsIn(host)).toEqual(["waiting"]));
    expect(host.querySelector('[data-section="waiting"]')?.textContent).toContain("待っているものはありません");
  });

  it("どの節も 0 件なら、空の状態を出す", async () => {
    const { host } = approvalsScreen({ empty: ["approvals.list"] });
    await until(() => expect(host.querySelector('[data-state="empty"]')).not.toBeNull());
    expect(sectionsIn(host)).toEqual([]);
  });

  it("つながっていなければ、場所の一覧の写しからプロジェクトの名前と絞り込みを出す", async () => {
    const approvals = PROJECT_ROWS.map((p, i) => ({ ...WAITING[0]!, approval_id: `apr_${i}`, project_id: p.project_id }));
    const snapshots = new Map<string, unknown>([
      ["places/places", { teams: [], projects: PROJECT_ROWS.map((p) => ({ project_id: p.project_id, team_id: p.team_id, name: p.name })) }],
      ...approvals.map((a) => [`approvals-list/waiting:${a.project_id}`, [a]] as const),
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
    await until(() => expect(host.querySelector("select")).not.toBeNull());
    for (const row of approvals) {
      const name = PROJECT_ROWS.find((p) => p.project_id === row.project_id)!.name;
      expect(host.querySelector(`[data-row="${row.approval_id}"]`)?.textContent).toContain(name);
    }
  });

  it("プロジェクトで絞ると、そのプロジェクトの行だけを出す", async () => {
    const { host } = approvalsScreen();
    await until(() => expect(sectionsIn(host)).toEqual(["waiting", "others"]));
    const select = [...host.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === PROJECT_ROWS[1]!.project_id))!;
    const only = PROJECT_ROWS[1]!.project_id;
    act(() => {
      select.value = only;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect([...rowIdsIn(host, "waiting"), ...rowIdsIn(host, "others")].sort()).toEqual(WAITING.filter((r) => r["project_id"] === only && r["answerable"] !== false).map(idOfWaiting).sort());
  });

  const PLACE = { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", container_id: "dev-0", session_id: "organizer-1" };
  const waitingItem = (over: Partial<BellItem> & Pick<BellItem, "kind" | "key" | "about">): BellItem => ({ title: null, session: "acme-organizer", machine: "acme-pc", since: "2026-01-01T00:00:00.000Z", to: "/to", sessionKey: "s", place: PLACE, ...over });
  const permission = waitingItem({ kind: "permission", key: "permission:s", about: { type: "permission", choice: "other" } });
  const browser = waitingItem({
    kind: "browser",
    key: "browser:s/ABCD-1234",
    title: "gh auth refresh",
    since: "2026-01-01T00:01:00.000Z",
    about: { type: "browser", approval: { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at: "2026-01-03T00:10:00.000Z" } },
  });

  it("会話の許可とブラウザーでの承認も同じ一覧に並べ、種類で絞れる。開くと URL・コード・期限・会話へのリンクを出す（#763）", async () => {
    const { host } = approvalsScreen({ empty: ["approvals.list"], bell: [permission, browser] });
    await until(() => expect(rowIdsIn(host, "waiting")).toEqual([permission.key, browser.key]));
    const select = host.querySelector("select")!;
    act(() => {
      select.value = "browser";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(rowIdsIn(host, "waiting")).toEqual([browser.key]);
    click(host.querySelector(`[data-row="${browser.key}"] a`));
    const detail = host.querySelector('[data-part="detail"]')!;
    expect(detail.querySelector('a[href="https://github.com/login/device"]')?.getAttribute("rel")).toContain("noopener");
    expect(detail.querySelector('[data-part="code"]')?.textContent).toBe("ABCD-1234");
    expect(detail.querySelector("time")?.getAttribute("datetime")).toBe("2026-01-03T00:10:00.000Z");
    expect(detail.querySelector('[data-part="conversation"]')?.getAttribute("href")).toBe("/m/mch_01935b4e-7c2a-7d10-8f3e-00000000e201/c/dev-0/sessions/organizer-1");
  });

  // 端末での選択の詳細を開く。所有PC は 2 台で、会話は 1 台目にある
  const openChoice = async (choice: "account" | "trust" | "permission" | "other", machine: object = {}) => {
    const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
    const item = { ...permission, place: { ...PLACE, container_id: SES }, about: { type: "permission" as const, choice } };
    const { host } = approvalsScreen({
      empty: ["approvals.list"],
      bell: [item],
      machines: [
        { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e202", name: "家の Linux", state: "online", key_storage: "tpm", storage: null },
        { machine_id: PLACE.machine_id, name: "MacBook", state: "online", key_storage: "secure_enclave", storage: null, ...machine },
      ],
      containers: [{ machine_id: PLACE.machine_id, session_id: SES, project_id: PROJECT_ROWS[0]!.project_id, short_id: 12 }],
      projects: PROJECT_ROWS,
      at: `/approvals?item=${encodeURIComponent(item.key)}`,
    });
    await until(() => expect(host.querySelector('[data-part="run-on-machine"]')).not.toBeNull());
    return host.querySelector<HTMLElement>('[data-part="detail"]')!;
  };

  it("端末での選択の詳細は、PC の名前と OS・セッション・プロジェクト・聞かれていること・コマンドを、この順に出す（#2504）", async () => {
    // 題の上にもプロジェクトの名前が出るので（#4038）、PC の名前から後ろを見る
    const whole = (await openChoice("other")).textContent!;
    const text = whole.slice(whole.indexOf("MacBook"));
    const parts = ["MacBook（macOS）", "acme-organizer ・ S12", PROJECT_ROWS[0]!.name, "聞かれていること", "docker exec -it"];
    const at = parts.map((part) => text.indexOf(part));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(text).not.toContain("家の Linux");
    expect(text).not.toContain("オフライン");
  });

  it("PC がオフラインなら、端末での選択の詳細にそう出す（#2504）", async () => {
    expect((await openChoice("other", { state: "offline" })).querySelector('[data-part="run-on-machine"]')?.textContent).toContain("オフライン");
  });

  it("OS は PC が知らせたストレージの種類から出し、分からなければ PC の名前だけを出す（#2504）", async () => {
    const nameOf = async (machine: object) => (await openChoice("other", machine)).querySelector('[data-part="run-on-machine"] strong')?.textContent;
    expect(await nameOf({ key_storage: "tpm", storage: { kind: "docker_engine_wsl" } })).toBe("MacBook（Windows（WSL2））");
    unmountAll();
    expect(await nameOf({ key_storage: "file", storage: undefined })).toBe("MacBook");
  });

  it.each([
    ["account", "ターミナルでの選択", "アカウントの確認"],
    ["trust", "ターミナルでの選択", "フォルダーの信頼の確認"],
    ["permission", "ツールの許可", "ツールの許可"],
    ["other", "ターミナルでの選択", "選択画面"],
  ] as const)("画面の種類が %s なら、種類の名前を「%s」、聞かれていることを「%s」と出す（#2504）", async (choice, kind, asked) => {
    const detail = await openChoice(choice);
    expect(detail.querySelector('[data-part="detail-head"]')?.textContent).toContain(kind);
    expect([...detail.querySelectorAll("dd")].at(-1)?.textContent).toBe(asked);
  });

  it("会話に結び付かない止まった項目は、行に PC の名前だけを出し、開くと題と止まることを出す。対処済みにすると一覧から外して知らせを出す（現状固定。#1101）", async () => {
    const stopped = waitingItem({ kind: "failure", key: "failure:s/release", title: "0.0.2 のリリース", session: null, place: { ...PLACE, container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e401" }, about: { type: "failure", reason: "作り物の理由", run: null, item: { repo: "web", name: "release", reason: "作り物の理由" } } });
    const { host } = approvalsScreen({ empty: ["approvals.list"], bell: [stopped], answers: { "session_queue_items.dismiss": () => ({ ok: true, item: {} }) } });
    await until(() => expect(rowIdsIn(host, "waiting")).toEqual([stopped.key]));
    const link = host.querySelector(`[data-row="${stopped.key}"] a`)!;
    expect([...link.querySelectorAll(".nd-note")].map((e) => e.textContent)).toContain(stopped.machine);
    click(link);
    const detail = host.querySelector('[data-part="detail"]')!;
    // 先頭に、一覧の行と同じ印と問いを出す（#1250）
    expect(detail.querySelector('[data-part="detail-head"]')?.textContent).toBe("✕失敗0.0.2 のリリース");
    expect(detail.querySelector(".nd-back-head + .nd-note")?.textContent).toBe(link.querySelector('[data-part="blocks"]')?.textContent);
    click(buttonNamed(host, "対処済み"));
    await until(() => expect(host.querySelector('[data-part="answered-notice"]')?.textContent ?? "").toBe("「0.0.2 のリリース」を一覧から削除しました閉じる"));
    expect(rowIdsIn(host, "waiting")).toEqual([]);
  });

  it("承認待ちの詳細で対処済みにすると、読み直す前でも、サイドバーの一覧の行も外れる（#2107）", async () => {
    const stopped = waitingItem({ kind: "failure", key: "failure:s/release", title: "0.0.2 のリリース", session: null, place: { ...PLACE, container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e401" }, about: { type: "failure", reason: "作り物の理由", run: null, item: { repo: "web", name: "release", reason: "作り物の理由" } } });
    const client = {
      call: async (name: string, sent: readonly unknown[]) => replyOf(sent.map(() => (name.endsWith(".list") ? { ok: true, items: [], next_cursor: null } : { ok: true, item: {} }))),
    } as unknown as RouteClient<"R16">;
    const source = { client, io: chatIo(null), projects: async () => ({ kind: "ok" as const, items: PROJECT_ROWS as never, date: null }) };
    function Both() {
      const answered = useState<ReadonlyMap<string, string>>(new Map());
      return (
        <AnsweredContext value={answered}>
          <div data-list="panel">
            <ApprovalsScreen {...source} role="unknown" frame={FRAME} self={SAMPLE_SELF_ID} params={{}} />
          </div>
          <div data-list="side">
            <WaitingSide {...source} />
          </div>
        </AnsweredContext>
      );
    }
    // 枠の一覧（bell）は読み直されず、対処済みにした行を持ち続ける
    const { host } = render(
      <SessionFeedContext value={{ ...NO_FEED, kind: "ready", bell: [stopped], reload: vi.fn() }}>
        <Both />
      </SessionFeedContext>,
      {},
      `/approvals?item=${encodeURIComponent(stopped.key)}`,
    );
    const side = host.querySelector<HTMLElement>('[data-list="side"]')!;
    await until(() => expect(rowIdsIn(side, "waiting")).toEqual([stopped.key]));
    expect(side.querySelector('[aria-current="true"]')).not.toBeNull();
    click(buttonNamed(host, "対処済み"));
    await until(() => expect(rowIdsIn(side, "waiting")).toEqual([]));
    expect(side.textContent).toContain("回答や対処を待っているものはありません");
  });

  /** 標準の質問の行を開いたフロントと、案を選んで送る操作 */
  const questionScreen = (options: R16Options = {}, replies: NonNullable<R16Options["answers"]> = {}) => {
    const input = { questions: [{ question: "どちらにしますか", header: "案", multiSelect: false, options: [{ label: "案 A" }, { label: "案 B" }] }] };
    const openId = `${localQuestionDigest(localQuestionsOf(input))}-1767000000000`;
    const line = Buffer.from(`${JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:00.000Z", message: { id: "msg-1", role: "assistant", content: [{ type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input }] } })}\n`);
    const chunk = { seq: 1, file_id: "0123456789abcdef-0", offset: 0, length: line.length, read_at: "2026-01-02T00:00:00.000Z", gap: false, gap_reason: null, body: line.toString("base64") };
    const question = waitingItem({ kind: "question", key: "question:s", title: null, about: { type: "question", openQuestions: [openId] } });
    const screen = approvalsScreen({
      empty: ["approvals.list"],
      bell: [question],
      at: `/approvals?item=${encodeURIComponent(question.key)}`,
      answers: {
        "local_messages.list": () => ({ ok: true, items: [chunk], next_cursor: null }),
        "local_inputs.list": () => ({ ok: true, items: [], next_cursor: null }),
        "local_inputs.create": () => ({ ok: true, item: {} }),
        ...replies,
      },
      ...options,
    });
    const { host } = screen;
    const opened = () => until(() => expect(host.querySelector(".nd-question-card input")).not.toBeNull());
    const write = (text: string) =>
      act(() => {
        const input = host.querySelector<HTMLInputElement>('.nd-question-card input:not([type="radio"])')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const pick = () => click(host.querySelector(".nd-question-card input"));
    const answer = async (fill = pick) => {
      fill();
      click(buttonNamed(host, "回答を送信"));
      // 端末のデータを使えない作り物なので、送るかを聞く
      await until(() => expect(host.querySelector("dialog")).not.toBeNull());
      click(buttonNamed(host.querySelector("dialog")!, "送る"));
      await until(() => expect(host.querySelector('[data-part="answered-notice"]')?.textContent ?? "").toBe("「どちらにしますか」への回答を送信しました閉じる"));
    };
    return { ...screen, question, openId, opened, write, answer };
  };
  const keptIn = (host: HTMLElement) => [...host.querySelectorAll('[data-part="kept-text"] .nd-plain')].map((e) => e.textContent);

  it("書きかけの文がある質問は、ほかの端末で回答が済んで一覧から消えても閉じず、済んだことと文の全文を写せる形で出す（#3564）", async () => {
    const tab = { named: vi.fn(), gone: vi.fn(), close: vi.fn() };
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    const { host, feedChanged, opened, write } = questionScreen({ tab });
    await opened();
    const text = `書きかけの文 ${"長い説明".repeat(100)}`;
    write(text);
    expect(keptIn(host)).toEqual([]);
    feedChanged({ bell: [] });
    expect(host.querySelector('[data-part="detail"]')?.textContent).toContain("待っていません");
    expect(host.querySelector(".nd-question-card input")).toBeNull();
    expect(keptIn(host)).toEqual([text]);
    click(host.querySelector('[data-part="kept-text"] button'));
    await until(() => expect(writeText).toHaveBeenCalledWith(text));
    expect(tab.gone).not.toHaveBeenCalled();
    expect(tab.close).not.toHaveBeenCalled();
  });

  it("一覧に残っている間にほかの端末の回答が届いた質問も、書きかけの文を出す（#3564）", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const inputs: Record<string, unknown>[] = [];
    const { host, openId, opened, write } = questionScreen({}, { "local_inputs.list": () => ({ ok: true, items: [...inputs], next_cursor: null }) });
    await opened();
    write("書きかけの文");
    inputs.push({ input_id: "inp_other", question_id: openId, state: "claimed", answers: ["案 B"] });
    act(() => void vi.advanceTimersByTime(2_000));
    await until(() => expect(keptIn(host)).toEqual(["書きかけの文"]));
    expect(host.querySelector(".nd-question-card input")).toBeNull();
  });

  it("この端末から送った質問への文は、一覧から消えた後も書きかけとして出さない（#3564）", async () => {
    const { host, feedChanged, opened, write, answer } = questionScreen();
    await opened();
    await answer(() => write("送った文"));
    feedChanged({ bell: [] });
    expect(host.querySelector(".nd-question-card input")).toBeNull();
    expect(keptIn(host)).toEqual([]);
  });

  it("書きかけの文が無い質問は、ほかの端末で回答が済んでも閉じず、書きかけの表示を出さない（#3564）", async () => {
    const tab = { named: vi.fn(), gone: vi.fn(), close: vi.fn() };
    const { host, feedChanged, opened } = questionScreen({ tab });
    await opened();
    feedChanged({ bell: [] });
    expect(host.querySelector('[data-part="detail"]')?.textContent).toContain("待っていません");
    expect(host.querySelector('[data-part="kept-text"]')).toBeNull();
    expect(tab.close).not.toHaveBeenCalled();
  });

  it("標準の質問に答えると、行に送ったことを添えて残し、知らせを出す（現状固定。#1101）", async () => {
    const { host, question, answer } = questionScreen();
    await until(() => expect(host.querySelector(`[data-row="${question.key}"] [data-part="question"]`)?.textContent).toBe("どちらにしますか"));
    expect(host.querySelector(`[data-row="${question.key}"] [data-tone="pending"]`)).toBeNull();
    await answer();
    expect(host.querySelector(`[data-row="${question.key}"] [data-tone="pending"]`)).not.toBeNull();
  });

  it("現状固定（#3377）: 答えた標準の質問は、送るとすぐに一覧と枠を読み直し、一覧から消えても、答えの欄を閉じて出し続ける", async () => {
    const tab = { named: vi.fn(), gone: vi.fn(), close: vi.fn() };
    const { host, calls, feed, feedChanged, answer } = questionScreen({ tab });
    await until(() => expect(host.querySelector(".nd-question-card input")).not.toBeNull());
    const reads = () => calls.filter((c) => c.name === "approvals.list").length;
    const before = reads();
    expect(feed.reload).not.toHaveBeenCalled();
    await answer();
    expect(feed.reload).toHaveBeenCalledTimes(1);
    await until(() => expect(reads()).toBeGreaterThan(before));
    feedChanged({ bell: [] });
    expect(host.querySelector('[data-part="detail-head"]')).not.toBeNull();
    expect(host.querySelector(".nd-question-card input")).toBeNull();
    expect(tab.gone).not.toHaveBeenCalled();
  });

  it("現状固定（#3377）: 一覧が空でも、行の指定があれば、空の状態ではなく、もう待っていないと出す", async () => {
    const { host } = approvalsScreen({ empty: ["approvals.list"], at: "/approvals?item=question%3As" });
    await until(() => expect(host.querySelector('[data-part="detail"]')?.textContent).toContain("待っていません"));
    expect(host.querySelector('[data-state="empty"]')).toBeNull();
  });

  it("現状固定（#3377）: 答えた質問の行を一覧から開き直すと、答えた知らせは出さない", async () => {
    const { host, question, answer } = questionScreen();
    await until(() => expect(host.querySelector(".nd-question-card input")).not.toBeNull());
    await answer();
    click(host.querySelector('[data-control="back"]'));
    click(host.querySelector(`[data-row="${question.key}"] a`));
    await until(() => expect(host.querySelector('[data-part="detail"]')).not.toBeNull());
    expect(host.querySelector('[data-part="answered-notice"]')).toBeNull();
  });

  it("現状固定（#3377）: 答えていない行が開いている間に一覧から消えたら、もう待っていないと出し、タブは外さない", async () => {
    const tab = { named: vi.fn(), gone: vi.fn(), close: vi.fn() };
    const { host, feedChanged } = questionScreen({ tab });
    await until(() => expect(host.querySelector(".nd-question-card input")).not.toBeNull());
    feedChanged({ bell: [] });
    expect(host.querySelector('[data-part="detail"]')?.textContent).toContain("待っていません");
    expect(tab.gone).not.toHaveBeenCalled();
  });

  it("現状固定（#3377）: 640 px 未満では、見られなくなった依頼も一覧にある間は行の題を出し、タブを選んだだけの URL でもフォーカスを移す", async () => {
    const search = `?item=${encodeURIComponent(`approval:${idOfWaiting(MINE[0]!)}`)}`;
    const { host, calls } = approvalsScreen({ at: { pathname: "/approvals", search, state: BY_FOCUS } });
    await until(() => expect(calls.some((c) => c.name === "approvals.get")).toBe(true));
    await until(() => expect(host.querySelector('[data-part="detail"]')?.textContent).toContain("見つからないか"));
    expect(host.querySelector('[data-part="detail-head"]')).not.toBeNull();
    expect(document.activeElement).toBe(host.querySelector('[data-part="detail"]'));
  });

  it("待ち始めた時刻の無い会話の行は、時間を出さずに最後に並べ、ある行は待ち始めてからの時間を出す（#829）", async () => {
    const old = { ...permission, key: "permission:old", since: null };
    const { host } = approvalsScreen({ empty: ["approvals.list"], bell: [old, browser, permission], now: Date.parse("2026-01-01T01:20:00.000Z") });
    await until(() => expect(rowIdsIn(host, "waiting")).toEqual([permission.key, browser.key, old.key]));
    const row = (key: string) => host.querySelector(`[data-row="${key}"]`)!;
    expect(row(permission.key).textContent).toContain("待機 1 時間");
    expect(row(old.key).querySelector("time")).toBeNull();
    expect(row(old.key).textContent).not.toContain("待機");
  });

  it("選んだものが一覧から消えたら、もう待っていないと出す（#763）", async () => {
    const { host } = approvalsScreen({ empty: ["approvals.list"], bell: [permission], at: `/approvals?item=${encodeURIComponent(browser.key)}` });
    await until(() => expect(host.querySelector('[data-part="detail"]')?.textContent).toContain("待っていません"));
  });

  it("640 px 未満でも、承認が答えられたら一覧から外し、次の行に替えずに答えた行を出し続ける。枠の一覧も読み直す（#763・#2110）", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const first = MINE[0]!;
    let state = "waiting";
    const sample = (approvalsGetDoc as unknown as { normal: { item: Record<string, unknown> }[] }).normal[0]!.item;
    const bell = [{ ...permission, since: null }];
    const { host, feed } = approvalsScreen({
      bell,
      at: `/approvals?item=${encodeURIComponent(`approval:${idOfWaiting(first)}`)}`,
      answers: {
        "approvals.get": (item) => ({ ok: true, item: { ...sample, ...item, state: item["approval_id"] === first["approval_id"] ? state : "waiting" } }),
      },
    });
    await until(() => expect(host.querySelector('[data-part="detail"] dl')).not.toBeNull());
    state = "answered";
    act(() => void vi.advanceTimersByTime(RELOAD_INTERVAL_MS));
    await until(() => expect(host.querySelector('[data-part="answered-notice"]')).not.toBeNull());
    expect(rowIdsIn(host, "waiting")).not.toContain(idOfWaiting(first));
    // どの行も選ばず、答えた行の詳細と、一覧へ戻るリンクが残る
    expect(host.querySelector('[data-row] a[aria-current="true"]')).toBeNull();
    expect(host.querySelector('[data-part="detail"] dl')).not.toBeNull();
    expect(host.querySelector('[data-part="detail"] [data-control="back"]')?.getAttribute("href")).toBe("/approvals");
    expect(feed.reload).toHaveBeenCalled();
  });

  // 答えた後は一覧と依頼を同時に読み直すので、どちらが先に届くかは決まらない（#1901）
  it("640 px 未満でも、答えた承認が、確定を読むより先に一覧から消えても、答えた行を出し続ける", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const [, answered] = MINE.map(idOfWaiting);
    const settled = new Set<string>();
    let state = "waiting";
    const sample = (approvalsGetDoc as unknown as { normal: { item: Record<string, unknown> }[] }).normal[0]!.item;
    const { host } = approvalsScreen({
      settled,
      at: `/approvals?item=${encodeURIComponent(`approval:${answered}`)}`,
      answers: { "approvals.get": (item) => ({ ok: true, item: { ...sample, ...item, state: item["approval_id"] === answered ? state : "waiting" } }) },
    });
    await until(() => expect(host.querySelector('[data-part="detail"] dl')).not.toBeNull());
    await until(() => expect(rowIdsIn(host, "waiting")).toContain(answered));
    settled.add(answered!);
    act(() => void vi.advanceTimersByTime(RELOAD_INTERVAL_MS));
    await until(() => expect(rowIdsIn(host, "waiting")).not.toContain(answered));
    state = "answered";
    act(() => void vi.advanceTimersByTime(RELOAD_INTERVAL_MS));
    await until(() => expect(host.querySelector('[data-part="answered-notice"]')).not.toBeNull());
    expect(host.querySelector('[data-row] a[aria-current="true"]')).toBeNull();
    expect(host.querySelector('[data-part="detail"] dl')).not.toBeNull();
  });

  it("現状固定（#3377）: 640 px 未満では、答えた知らせは、一覧へ戻るか、ほかの行を開くと出さない", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const [first, second] = MINE.map(idOfWaiting);
    let state = "waiting";
    const sample = (approvalsGetDoc as unknown as { normal: { item: Record<string, unknown> }[] }).normal[0]!.item;
    const { host } = approvalsScreen({
      at: `/approvals?item=${encodeURIComponent(`approval:${first}`)}`,
      answers: { "approvals.get": (item) => ({ ok: true, item: { ...sample, ...item, state: item["approval_id"] === first ? state : "waiting" } }) },
    });
    const notice = () => host.querySelector('[data-part="answered-notice"]');
    await until(() => expect(host.querySelector('[data-part="detail"] dl')).not.toBeNull());
    expect(host.querySelector(".nd-waiting")?.getAttribute("data-selected")).toBe("true");
    state = "answered";
    act(() => void vi.advanceTimersByTime(RELOAD_INTERVAL_MS));
    await until(() => expect(notice()).not.toBeNull());
    click(host.querySelector('[data-control="back"]'));
    expect(notice()).toBeNull();
    expect(host.querySelector('[data-part="detail"]')).toBeNull();
    expect(host.querySelector(".nd-waiting")?.getAttribute("data-selected")).toBe("false");
    click(host.querySelector(`[data-row="${second}"] a`));
    expect(notice()).toBeNull();
    await until(() => expect(host.querySelector('[data-part="detail"]')).not.toBeNull());
  });

  it("現状固定（#3377）: 640 px 未満では、一覧に無い依頼を読まず、もう待っていないと出す。戻るリンクは残す", async () => {
    const { host, calls } = approvalsScreen({ at: `/approvals?item=${encodeURIComponent(`approval:${idOfWaiting(MINE[0]!).slice(0, -4)}ffff`)}` });
    await until(() => expect(host.querySelector('[data-part="detail"]')?.textContent).toContain("待っていません"));
    expect(host.querySelector('[data-part="detail"] [data-control="back"]')).not.toBeNull();
    expect(calls.some((c) => c.name === "approvals.get")).toBe(false);
  });

  /** サイドバーを並べる幅（640 px 以上）で描く */
  const usePaned = () => {
    beforeEach(() => {
      // jsdom は matchMedia を持たないので、サイドバーを並べる幅に当たるものを置く
      const matchMedia = (query: string) => ({ matches: query === "(min-width: 640px)", media: query, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as MediaQueryList;
      Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true, writable: true });
    });
    afterEach(() => void Reflect.deleteProperty(window, "matchMedia"));
  };

  describe("640 px 以上", () => {
    usePaned();

    const answerFirst = async (before: () => void) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const first = MINE[0]!;
      let state = "waiting";
      const sample = (approvalsGetDoc as unknown as { normal: { item: Record<string, unknown> }[] }).normal[0]!.item;
      const answer = { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" };
      const { host, feed } = approvalsScreen({
        at: `/approvals?item=${encodeURIComponent(`approval:${idOfWaiting(first)}`)}`,
        answers: { "approvals.get": (item) => ({ ok: true, item: { ...sample, ...item, ...(state === "waiting" ? {} : { state, answer }) } }) },
      });
      await until(() => expect(host.querySelector('[data-part="detail"] dl')).not.toBeNull());
      const title = host.querySelector('[data-part="detail-head"]')!.textContent;
      before();
      state = "answered";
      act(() => void vi.advanceTimersByTime(RELOAD_INTERVAL_MS));
      await until(() => expect(host.querySelector('[data-part="answered-notice"]')).not.toBeNull());
      expect(host.querySelector('[data-part="detail-head"]')?.textContent).toBe(title);
      expect(host.querySelector('[data-part="detail"] [data-answered]')?.textContent).toContain("acme");
      expect(feed.reload).toHaveBeenCalled();
      return host;
    };

    it("承認が答えられても、次の行に替えず、答えた行の結果を出したまま、フォーカスを詳細に留める（#2329）", async () => {
      const host = await answerFirst(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(document.activeElement).toBe(host.querySelector('[data-part="detail"]'));
    });

    it("ほかの所を使っている間に答えが確定しても、フォーカスを奪わない（#2329）", async () => {
      const other = document.body.appendChild(document.createElement("input"));
      await answerFirst(() => other.focus());
      expect(document.activeElement).toBe(other);
      other.remove();
    });

    it("答えた知らせは、閉じるを押すと消える", async () => {
      const host = await answerFirst(() => {});
      const notice = () => host.querySelector('[data-part="answered-notice"]');
      click(buttonNamed(notice() as HTMLElement, "閉じる"));
      expect(notice()).toBeNull();
    });
  });

  const FIRST = `approval:${idOfWaiting(MINE[0]!)}`;
  // 一覧に載っていない、答え済みの依頼
  const PAST = `approval:${idOfWaiting(MINE[0]!).slice(0, -4)}ffff`;
  const at = (item: string) => `/approvals?item=${encodeURIComponent(item)}`;
  const sample = (approvalsGetDoc as unknown as { normal: { item: Record<string, unknown> }[] }).normal[0]!.item;
  const found = { "approvals.get": (item: Record<string, unknown>) => ({ ok: true, item: { ...sample, ...item, title: "請求の一覧", state: "waiting" } }) };
  const detailOf = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="detail"]');
  const opened = (options: R16Options) => {
    const tab = { named: vi.fn(), gone: vi.fn(), close: vi.fn() };
    return { tab, ...approvalsScreen({ tab, ...options }) };
  };

  describe("現状固定（#3377）: 640 px 以上で開いた行のフォーカスと題", () => {
    usePaned();
    const scrolled = vi.fn();
    beforeEach(() => {
      scrolled.mockClear();
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: scrolled, configurable: true, writable: true });
    });
    afterEach(() => void Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView"));

    it("一覧にある行を開くと、詳細へフォーカスを移して頭から見せ、行の題をタブへ知らせる。戻るリンクと一覧は出さない", async () => {
      const { host, tab } = opened({ at: at(FIRST), answers: found });
      await until(() => expect(detailOf(host)?.querySelector("dl")).not.toBeNull());
      expect(document.activeElement).toBe(detailOf(host));
      expect(scrolled).toHaveBeenCalledTimes(1);
      const title = detailOf(host)!.getAttribute("aria-label");
      expect(detailOf(host)!.querySelector('[data-part="detail-head"]')?.textContent).toContain(title);
      expect(tab.named).toHaveBeenLastCalledWith(title);
      expect(tab.gone).not.toHaveBeenCalled();
      expect(host.querySelector('[data-control="back"]')).toBeNull();
      expect(host.querySelector(".nd-waiting-list")).toBeNull();
    });

    it("開いている行をもう一度選ぶと、フォーカスを詳細へ戻し、頭へは動かさない。詳細の中のリンクで URL が変わったときは動かさない", async () => {
      const { host } = opened({ at: at(FIRST), answers: found, extra: <Link to={at(FIRST)}>もう一度</Link> });
      await until(() => expect(detailOf(host)?.querySelector("dl")).not.toBeNull());
      const link = [...host.querySelectorAll("a")].find((a) => a.textContent === "もう一度")!;
      act(() => link.focus());
      click(link);
      expect(document.activeElement).toBe(detailOf(host));
      expect(scrolled).toHaveBeenCalledTimes(1);
      const inside = detailOf(host)!.appendChild(document.createElement("input"));
      act(() => inside.focus());
      click(link);
      expect(document.activeElement).toBe(inside);
      inside.remove();
    });

    it("タブを選んだだけで URL が合わさったときは、フォーカスも表示の位置も動かさない", async () => {
      const { host } = opened({ at: { pathname: "/approvals", search: at(FIRST).slice("/approvals".length), state: BY_FOCUS }, answers: found });
      await until(() => expect(detailOf(host)?.querySelector("dl")).not.toBeNull());
      expect(document.activeElement).not.toBe(detailOf(host));
      expect(scrolled).not.toHaveBeenCalled();
    });
  });

  describe("現状固定（#3377）: 640 px 以上で開いた、一覧に無い行", () => {
    usePaned();

    it("一覧に無い依頼は、一覧を読み終えてから 1 件読んで出し、読んだ題をタブへ知らせる。戻るリンクは出さない", async () => {
      const { host, tab, calls } = opened({ at: at(PAST), answers: found });
      expect(detailOf(host)?.textContent ?? "").not.toContain("待っていません");
      await until(() => expect(tab.named).toHaveBeenLastCalledWith("請求の一覧"));
      expect(calls.findIndex((c) => c.name === "approvals.get")).toBeGreaterThan(calls.findIndex((c) => c.name === "approvals.list"));
      expect(detailOf(host)?.getAttribute("aria-label")).toBe("承認待ち・問い合わせ");
      expect(tab.gone).not.toHaveBeenCalled();
      expect(host.querySelector('[data-control="back"]')).toBeNull();
    });

    it("一覧にも無く読めもしない依頼は、もう待っていないと出し、タブへ無いことを知らせる", async () => {
      const { host, tab } = opened({ at: at(PAST) });
      await until(() => expect(detailOf(host)?.querySelector('[data-state="notFound"]')?.textContent).toContain("待っていません"));
      expect(tab.gone).toHaveBeenCalledTimes(1);
    });

    it("一覧を読めなくても、一覧に無い依頼は 1 件読んで出す", async () => {
      const { host, tab } = opened({ at: at(PAST), answers: found, fail: (name) => name === "approvals.list" });
      await until(() => expect(tab.named).toHaveBeenLastCalledWith("請求の一覧"));
      expect(detailOf(host)).not.toBeNull();
    });

    it("枠の一覧を読めていない間は、読み込み中と出し、依頼を読まず、タブへ無いことを知らせない", async () => {
      const { host, tab, calls } = opened({ at: at(PAST), feed: { kind: "loading", bell: null } });
      await until(() => expect(calls.some((c) => c.name === "approvals.list")).toBe(true));
      await until(() => expect(detailOf(host)?.textContent).toBe("読み込んでいます"));
      expect(calls.some((c) => c.name === "approvals.get")).toBe(false);
      expect(tab.gone).not.toHaveBeenCalled();
    });

    it("承認でない行が一覧に無ければ、もう待っていないと出し、タブへ無いことを知らせる", async () => {
      const { host, tab } = opened({ at: at(browser.key), bell: [permission] });
      await until(() => expect(detailOf(host)?.textContent).toContain("待っていません"));
      expect(detailOf(host)?.getAttribute("aria-label")).toContain("待っていません");
      await until(() => expect(tab.gone).toHaveBeenCalledTimes(1));
    });

    it("一覧に残っている間に見られなくなった依頼は、題も材料も出さない", async () => {
      const { host, tab } = opened({ at: at(FIRST) });
      await until(() => expect(detailOf(host)?.querySelector('[data-state="notFound"]')).not.toBeNull());
      expect(host.querySelector('[data-part="detail-head"]')).toBeNull();
      expect(tab.named).toHaveBeenLastCalledWith(null);
      expect(tab.gone).toHaveBeenCalled();
    });
  });
});

import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { AccountMenu, teamSettingsPath } from "../src/screens/frame/account-menu.tsx";
import { HomeScreen } from "../src/screens/frame/home.tsx";
import { StatusLine } from "../src/screens/frame/status-line.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import type { Attention } from "../src/screens/settings/attention.ts";
import { type ListedSession, listSessions, openNdfVersion } from "../src/screens/local/session-list.ts";
import { createI18n } from "../src/i18n/context.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// 最初の画面（R2）と、枠のアカウント欄・下端の帯

const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const MACHINE = { machine_id: "mch_1", name: "acme-pc", state: "online", paused: false, places: [] };
const ROW = { machine_id: "mch_1", container_id: "dev-0", session_id: "s-1" };
const rows = listSessions({ machines: [MACHINE] as never, sessions: [{ ...ROW, agent_id: null, name: "acme", role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: null, status: null, state: null, place_state: "running" }] as never, now: NOW });
const FEED: SessionFeed = { ...NO_FEED, kind: "ready", machines: [MACHINE] as never, rows };

const deviceOf = (value: unknown) =>
  ({ readSnapshot: async () => (value === null ? { kind: "none" } : { kind: "value", value, receivedAt: NOW, generation: 0 }), subscribe: () => () => {} }) as unknown as ScreenDevice;

const Where = () => <p data-at="">{useLocation().pathname}</p>;

// 枠の一覧（teams.list）の作り物。null は読めない
const listReply = (items: unknown[] | null) =>
  items === null
    ? { kind: "network", owner: SESSION }
    : { kind: "response", status: 200, result: { ok: true, results: [{ ok: true, items, next_cursor: null }] }, retryAfter: null, date: null, owner: SESSION };

function show({ feed = FEED, last = null, at = "/", teams = [{ team_id: "team_a", name: "acme", my_role: "owner" }] as FrameState["teams"], locale = "ja" as "ja" | "en", opening = false, device = true, listed = [] as unknown[] | null, createdAt = "2026-01-02T00:00:00.000Z" }) {
  const frameCall = vi.fn(async (_name: string) => listReply(listed));
  const io = {
    online: () => true,
    readTime: async () => null,
    device: device ? deviceOf(last) : null,
    frame: { call: frameCall },
    auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
    clock: { epochMs: () => NOW },
  } as unknown as ScreenIo;
  const call = vi.fn(async (_name: string, _items: readonly Record<string, unknown>[]) => ({ kind: "response", status: 200, result: { ok: true, results: [{ ok: true, item: { team_id: "team_new", name: "x", version: 1, created_at: createdAt } }] }, retryAfter: null, date: null, owner: SESSION }));
  const frame: FrameState = { projectNames: new Map(), projectTeams: null, teams, role: () => "unknown", deviceOpening: opening };
  const { host } = render(
    <SessionFeedContext value={feed}>
      <HomeScreen client={{ call } as unknown as RouteClient<"R2">} teamClient={{ call } as unknown as RouteClient<"R9">} io={io} frame={frame} online />
      <Where />
    </SessionFeedContext>,
    createI18n(locale, "UTC", () => NOW),
    at,
  );
  return { host, call, frameCall, path: () => host.querySelector("[data-at]")!.textContent };
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)));

beforeEach(() => {
  Object.defineProperty(navigator, "locks", { value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) }, configurable: true });
});
afterEach(unmountAll);

describe("最初の画面（R2）", () => {
  it("最後に開いたセッションが今も一覧にあれば、その会話を開く", async () => {
    const { path } = show({ last: ROW as never });
    await settle();
    expect(path()).toBe("/m/mch_1/c/dev-0/sessions/s-1");
  });

  it("「一覧」から来たとき・消えたセッション・前の版が置いた値・まだ開いていないときは、一覧から選ぶ案内を出す", async () => {
    for (const given of [{ last: ROW, at: { pathname: "/", state: { showList: true } } }, { last: { ...ROW, session_id: "gone" } }, { last: { organizer_id: "org_1" } }, {}]) {
      const { host, path } = show(given as never);
      await settle();
      expect(path()).toBe("/");
      expect(host.querySelector("[data-guide]")?.getAttribute("data-guide")).toBe("choose");
    }
  });

  it("端末のデータを開いている間は読み込み中にし、開けなければ案内を出す", async () => {
    const opening = show({ device: false, opening: true });
    expect(opening.host.querySelector('[data-state="loading"]')).not.toBeNull();
    expect(show({ device: false }).host.querySelector("[data-guide]")).not.toBeNull();
  });

  it("セッションもマシンも無ければ、マシンの登録へ案内する", async () => {
    const { host } = show({ feed: { ...FEED, machines: [], rows: [] } });
    await settle();
    expect(host.querySelector('[data-guide="register"] a')?.getAttribute("href")).toBe("/me/machines");
    const started = show({ feed: { ...FEED, rows: [] } });
    await settle();
    expect(started.host.querySelector('[data-guide="start"]')?.textContent).toContain("まだセッションがありません");
  });

  it("席を持つチームが 0 件と分かったら、名前の初期値を入れたチームの作成を開き、R9 のクライアントで送る", async () => {
    expect(show({}).host.querySelector('[role="dialog"]')).toBeNull();
    expect(show({ teams: null as never }).host.querySelector('[role="dialog"]')).toBeNull();
    expect(show({ teams: [], locale: "en" }).host.querySelector<HTMLInputElement>('[role="dialog"] input')!.value).toBe("My team");
    unmountAll();
    const { host, call, frameCall } = show({ teams: [], device: false });
    expect(host.querySelector<HTMLInputElement>('[role="dialog"] input')!.value).toBe("マイチーム");
    click([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "作成"));
    // 端末の記録が無い作り物でも、同じ名前のチームが無いと一覧で確かめて、聞かずに送る
    await vi.waitFor(() => expect(call).toHaveBeenCalled());
    expect(frameCall.mock.calls[0]![0]).toBe("teams.list");
    expect(call.mock.calls[0]![0]).toBe("teams.create");
    expect(call.mock.calls[0]![1][0]).toMatchObject({ name: "マイチーム" });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });

  // 端末のデータを使えないタブで、作る前に読み直した一覧に同じ名前があったときと、一覧を読めないときに聞く中身
  describe("端末のデータを使えないタブのチームの作成", () => {
    const dialogText = (host: HTMLElement) => host.querySelector('[role="dialog"]')?.textContent ?? "";
    const dialogButtons = (host: HTMLElement) => [...host.querySelectorAll('[role="dialog"] button')].map((b) => b.textContent);
    const press = (host: HTMLElement) => click([...host.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === "作成"));

    it("同じ名前のチームがあれば、その名前と作られた時刻と「開く」「やめる」「もう 1 つ作る」を出し、開くとそのチームへ移る", async () => {
      const { host, call, path } = show({ teams: [], device: false, listed: [{ team_id: "team_c", name: "マイチーム", my_role: "owner" }], createdAt: new Date(NOW - 60_000).toISOString() });
      press(host);
      await vi.waitFor(() => expect(dialogText(host)).toContain("「マイチーム」という名前のチームが、1 分前に作成されています"));
      expect(dialogButtons(host)).toEqual(["そのチームを開く", "キャンセル", "もう 1 つ作成"]);
      // 作る操作は送っていない（読んだのは作られた時刻の teams.get だけ）
      expect(call.mock.calls.map((c) => c[0])).toEqual(["teams.get"]);
      expect(dialogText(host)).not.toMatch(/端末のデータ|二重に届/);
      click(buttonNamed(host, "そのチームを開く"));
      await vi.waitFor(() => expect(path()).toBe("/t/team_c"));
    });

    it("「もう 1 つ作る」を押すと作り、「やめる」を押すと作らない", async () => {
      const listed = [{ team_id: "team_c", name: "マイチーム", my_role: "owner" }];
      const first = show({ teams: [], device: false, listed });
      press(first.host);
      await vi.waitFor(() => expect(buttonNamed(first.host, "もう 1 つ作成")).toBeDefined());
      click(buttonNamed(first.host, "もう 1 つ作成"));
      await vi.waitFor(() => expect(first.call.mock.calls.map((c) => c[0])).toEqual(["teams.get", "teams.create"]));
      unmountAll();
      const second = show({ teams: [], device: false, listed });
      press(second.host);
      await vi.waitFor(() => expect(buttonNamed(second.host, "もう 1 つ作成")).toBeDefined());
      click(buttonNamed(second.host, "キャンセル"));
      await settle();
      expect(second.host.querySelector('[role="dialog"]')).toBeNull();
      expect(second.call.mock.calls.map((c) => c[0])).toEqual(["teams.get"]);
    });

    it("一覧を読み直せなければ、確かめられない理由を示して聞く", async () => {
      const { host, call } = show({ teams: [], device: false, listed: null });
      press(host);
      await vi.waitFor(() => expect(dialogText(host)).toContain("チームの一覧を読めず、同じ名前のチームが無いかを確認できません"));
      expect(dialogButtons(host)).toEqual(["キャンセル", "作成"]);
      expect(call).not.toHaveBeenCalled();
      press(host);
      await vi.waitFor(() => expect(call.mock.calls.map((c) => c[0])).toEqual(["teams.create"]));
    });
  });

  it("チームの作成を開くと名前の欄にフォーカスがあり、そのまま書ける（#683）", () => {
    const { host } = show({ teams: [] });
    const name = document.activeElement as HTMLInputElement;
    expect(name).toBe(host.querySelector('[role="dialog"] input'));
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "acme");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([name.value, document.activeElement]).toEqual(["acme", name]);
  });
});

// 要対応 2 件。先頭は PC の動作環境で、アカウント欄の一番上に出る
const TWO_ATTENTIONS: readonly Attention[] = [
  { tab: "machines", item: "environment", key: "settings.attention.machine", machineId: "mch_a" },
  { tab: "team", item: "create", key: "settings.attention.noTeam" },
];

describe("アカウント欄", () => {
  it("設定（とその下のシークレット・通知）・マシン・ndf設定・チームへの行き先と、サインアウトを出す。所属チームとプロジェクトの一覧は出さない（#1558・#1541）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[{ team_id: "team_a", name: "acme-lab" }]} team="team_a" attention={[]} signout={<button type="button">サインアウト</button>} />);
    expect(host.querySelector("button")!.textContent).toBe("acme1 チームに所属");
    click(host.querySelector("button"));
    expect([...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["設定", "/me"],
      ["シークレット", "/me?item=secrets"],
      ["通知", "/me?item=notifications"],
      ["所有PC", "/me/machines"],
      ["ndf設定", "/me/ndf-settings"],
      ["チーム", "/t/team_a?item=projects"],
    ]);
    expect(buttonNamed(host, "サインアウト")).toBeDefined();
  });

  it("チームとプロジェクトがいくつあっても、行は同じ 6 つで、「チーム」は選んだチームの「プロジェクト」の項目を開く（#1558）", () => {
    const teams = Array.from({ length: 20 }, (_, i) => ({ team_id: `team_${i}`, name: `acme-${i}` }));
    const projects = teams.flatMap((team) => [1, 2, 3].map((n) => ({ project_id: `prj_${team.team_id}_${n}`, team_id: team.team_id, name: `acme-web-${n}` })));
    const { host } = render(<AccountMenu name="acme" teams={teams} team="team_3" projects={projects} attention={[]} signout={null} />);
    click(host.querySelector("button"));
    expect([...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["設定", "/me"],
      ["シークレット", "/me?item=secrets"],
      ["通知", "/me?item=notifications"],
      ["所有PC", "/me/machines"],
      ["ndf設定", "/me/ndf-settings"],
      ["チーム", "/t/team_3?item=projects"],
    ]);
  });

  it("シークレットか通知を開いているときは、その行だけを今いる所として示す（#1541）", () => {
    const current = (at: string) => {
      const { host } = render(<AccountMenu name="acme" teams={[]} attention={[]} signout={null} />, {}, at);
      click(host.querySelector("button"));
      return [...host.querySelectorAll('a[aria-current="page"]')].map((a) => a.textContent);
    };
    expect(current("/me?item=secrets")).toEqual(["シークレット"]);
    expect(current("/me?item=notifications")).toEqual(["通知"]);
    expect(current("/me?item=logins")).toEqual(["設定"]);
  });

  it("「チーム」で開くチームのプロジェクトが 1 つなら、そのプロジェクトの設定まで開く（#1558）", () => {
    const projects = [
      { project_id: "prj_web", team_id: "team_a" },
      { project_id: "prj_api", team_id: "team_b" },
      { project_id: "prj_ops", team_id: "team_b" },
    ];
    expect(teamSettingsPath("team_a", projects)).toBe("/t/team_a?item=projects&project=prj_web");
    expect(teamSettingsPath("team_b", projects)).toBe("/t/team_b?item=projects");
    expect(teamSettingsPath("team_c", projects)).toBe("/t/team_c?item=projects");
    expect(teamSettingsPath("team_a", null)).toBe("/t/team_a?item=projects");
  });

  it("席のあるチームが無いときは、「チーム」の行を出さない（#1558）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[]} team={null} projects={[]} attention={[]} signout={null} />);
    click(host.querySelector("button"));
    expect([...host.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["設定", "シークレット", "通知", "所有PC", "ndf設定"]);
    expect(teamSettingsPath(null, [{ project_id: "prj_web", team_id: "team_a" }])).toBeNull();
  });

  it("設定の要対応の件数を、欄と「設定」の行に出す。0 件なら出さない（#621）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[]} attention={TWO_ATTENTIONS} signout={null} />);
    expect(host.querySelector('[data-count="settings"]')!.textContent).toBe("2");
    expect(host.querySelector("button")!.textContent).toContain("要対応 2 件");
    click(host.querySelector("button"));
    const settings = [...host.querySelectorAll("a")].find((a) => a.getAttribute("href") === "/me")!;
    expect(settings.textContent).toBe("設定2要対応 2 件");
  });

  it("要対応があれば、一番上に先頭の 1 件だけを出し、直す項目へ直に移る。無ければ出さない（#1543）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[]} attention={TWO_ATTENTIONS} signout={null} />);
    click(host.querySelector("button"));
    const top = host.querySelectorAll('[data-account="attention"] a');
    expect([...top].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["PC の動作環境に対応が必要です", "/me/machines?item=environment&machine=mch_a"]]);
    expect(host.querySelector("a")).toBe(top[0]);
    const none = render(<AccountMenu name="acme" teams={[]} attention={[]} signout={null} />).host;
    click(none.querySelector("button"));
    expect(none.querySelector('[data-account="attention"]')).toBeNull();
  });

  it("ヘッダーに置くと、マークと要対応の件数だけを見せ、名前は読み上げに回し、同じ行き先を開く（#995）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[{ team_id: "team_a", name: "acme-lab" }]} team="team_a" attention={TWO_ATTENTIONS} signout={<button type="button">サインアウト</button>} place="header" />);
    const button = host.querySelector(".nd-account > button")!;
    expect(button.getAttribute("data-nav")).toBe("account");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.querySelector('[data-count="settings"]')!.textContent).toBe("2");
    expect(button.querySelector(".nd-visually-hidden")!.textContent).toBe("acme");
    // 所属の数の行は、ヘッダーのマークには出さない
    expect(button.textContent).not.toContain("チームに所属");
    click(button);
    expect([...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["PC の動作環境に対応が必要です", "/me/machines?item=environment&machine=mch_a"],
      ["設定2要対応 2 件", "/me"],
      ["シークレット", "/me?item=secrets"],
      ["通知", "/me?item=notifications"],
      ["所有PC", "/me/machines"],
      ["ndf設定", "/me/ndf-settings"],
      ["チーム", "/t/team_a?item=projects"],
    ]);
    expect(buttonNamed(host, "サインアウト")).toBeDefined();
  });

  it("ヘッダーのマークは、要対応が 0 件なら件数を出さない", () => {
    const { host } = render(<AccountMenu name={null} teams={null} attention={[]} signout={null} place="header" />);
    expect(host.querySelector("[data-count]")).toBeNull();
    expect(host.querySelector(".nd-account > button")!.textContent).toBe("アカウント");
  });
});

describe("下端の帯", () => {
  const texts = (host: HTMLElement) => [...host.querySelectorAll("[data-fact]")].map((e) => e.textContent);

  it("つながり・マシンごとの起動中の数・使用率を出す", () => {
    const facts = { machines: [{ id: "a", name: "acme-pc", active: 2 }], accounts: [{ label: "main", fiveHour: 42.9, sevenDay: null }] };
    const { host } = render(<StatusLine online facts={facts} ndf={null} />);
    expect(texts(host)).toEqual(["● 接続中", "acme-pc 起動中 2", "main 5 時間 42%"]);
  });

  it("取れない値は 0 と見せず、出さない", () => {
    expect(texts(render(<StatusLine online={false} facts={null} ndf="12.4.29" />).host)).toEqual(["○ オフライン"]);
    expect(texts(render(<StatusLine online facts={{ machines: [], accounts: [] }} ndf={null} />).host)).toEqual(["● 接続中"]);
  });

  describe("右端のバージョン（#1570）", () => {
    beforeEach(() => vi.stubGlobal("__ND_SERVICE_VERSION__", "2026.12.20-1733+0123456789ab"));
    afterEach(() => vi.unstubAllGlobals());
    const facts = { machines: [{ id: "a", name: "acme-pc", active: 2 }], accounts: [] };

    it("nd-factory と開いている会話の NDF のバージョンを、ほかの値の後ろに出し、コミットの番号は出さない", () => {
      expect(texts(render(<StatusLine online facts={facts} ndf="12.4.29" />).host)).toEqual(["● 接続中", "acme-pc 起動中 2", "nd-factory 2026.12.20-1733 ・ NDF 12.4.29"]);
    });

    it("会話を開いていないか、NDF のバージョンが無い会話では、nd-factory だけを出す", () => {
      const row = (over: Partial<ListedSession["row"]>): ListedSession => ({ row: { machine_id: "mch_a", container_id: "dev-0", session_id: "organizer-1", ndf_version: null, continues: null, ...over }, earlier: [] }) as unknown as ListedSession;
      const place = { machine_id: "mch_a", container_id: "dev-0", session_id: "organizer-1" };
      const rows = [row({ ndf_version: "12.4.29" }), row({ container_id: "dev-1", session_id: "organizer-2" })];
      expect(openNdfVersion(rows, place)).toBe("12.4.29");
      expect(openNdfVersion(rows, null)).toBeNull();
      expect(openNdfVersion(rows, { ...place, container_id: "dev-1", session_id: "organizer-2" })).toBeNull();
      expect(openNdfVersion(rows, { ...place, session_id: "organizer-9" })).toBeNull();
      expect(texts(render(<StatusLine online facts={facts} ndf={openNdfVersion(rows, null)} />).host).at(-1)).toBe("nd-factory 2026.12.20-1733");
    });
  });
});

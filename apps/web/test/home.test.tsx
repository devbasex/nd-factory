import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { rememberServiceVersion } from "../src/app/service-version.ts";
import { AccountMenu } from "../src/screens/frame/account-menu.tsx";
import { HomeScreen } from "../src/screens/frame/home.tsx";
import { StatusLine } from "../src/screens/frame/status-line.tsx";
import { NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import type { Attention } from "../src/screens/settings/attention.ts";
import { listSessions } from "../src/screens/local/session-list.ts";
import { NO_SETUP, SetupContext } from "../src/screens/setup/setup-feed.ts";
import { createI18n } from "../src/i18n/context.ts";
import { buttonNamed, click, NOW, render, unmountAll, until } from "./support/render.tsx";

// 最初のページ（R2）と、枠のアカウントのメニュー・下端の帯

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
      <HomeScreen teamClient={{ call } as unknown as RouteClient<"R9">} io={io} frame={frame} online />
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

describe("最初のページ（R2）", () => {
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
    await vi.waitFor(() => expect(call).toHaveBeenCalled(), { interval: 1 });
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
      await vi.waitFor(() => expect(dialogText(host)).toContain("「マイチーム」という名前のチームが、1 分前に作成されています"), { interval: 1 });
      expect(dialogButtons(host)).toEqual(["そのチームを開く", "キャンセル", "もう 1 つ作成"]);
      // 作る操作は送っていない（読んだのは作られた時刻の teams.get だけ）
      expect(call.mock.calls.map((c) => c[0])).toEqual(["teams.get"]);
      expect(dialogText(host)).not.toMatch(/端末のデータ|二重に届/);
      click(buttonNamed(host, "そのチームを開く"));
      await vi.waitFor(() => expect(path()).toBe("/t/team_c"), { interval: 1 });
    });

    it("「もう 1 つ作る」を押すと作り、「やめる」を押すと作らない", async () => {
      const listed = [{ team_id: "team_c", name: "マイチーム", my_role: "owner" }];
      const first = show({ teams: [], device: false, listed });
      press(first.host);
      await vi.waitFor(() => expect(buttonNamed(first.host, "もう 1 つ作成")).toBeDefined(), { interval: 1 });
      click(buttonNamed(first.host, "もう 1 つ作成"));
      await vi.waitFor(() => expect(first.call.mock.calls.map((c) => c[0])).toEqual(["teams.get", "teams.create"]), { interval: 1 });
      unmountAll();
      const second = show({ teams: [], device: false, listed });
      press(second.host);
      await vi.waitFor(() => expect(buttonNamed(second.host, "もう 1 つ作成")).toBeDefined(), { interval: 1 });
      click(buttonNamed(second.host, "キャンセル"));
      await settle();
      expect(second.host.querySelector('[role="dialog"]')).toBeNull();
      expect(second.call.mock.calls.map((c) => c[0])).toEqual(["teams.get"]);
    });

    it("一覧を読み直せなければ、確かめられない理由を示して聞く", async () => {
      const { host, call } = show({ teams: [], device: false, listed: null });
      press(host);
      await vi.waitFor(() => expect(dialogText(host)).toContain("チームの一覧を読めず、同じ名前のチームが無いかを確認できません"), { interval: 1 });
      expect(dialogButtons(host)).toEqual(["キャンセル", "作成"]);
      expect(call).not.toHaveBeenCalled();
      press(host);
      await vi.waitFor(() => expect(call.mock.calls.map((c) => c[0])).toEqual(["teams.create"]), { interval: 1 });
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

// 要対応 2 件。先頭は PC の動作環境で、アカウントのメニューの、名前の下に出る
const TWO_ATTENTIONS: readonly Attention[] = [
  { tab: "machines", item: "environment", key: "settings.attention.machine", machineId: "mch_a" },
  { tab: "team", item: "create", key: "settings.attention.noTeam" },
];

describe("アカウントのメニュー", () => {
  it("設定（とその下のシークレット・通知）・マシン・ndf設定・プロジェクト・チームへの行き先と、サインアウトを出す。所属チームとプロジェクトの一覧は出さない（#1558・#1541）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[{ team_id: "team_a", name: "acme-lab" }]} team="team_a" attention={[]} signout={<button type="button">サインアウト</button>} />);
    expect(host.textContent).not.toContain("acme");
    click(host.querySelector("button"));
    // 名前と所属チームの数は、メニューの一番上に出す（#2221）
    expect(host.querySelector(".nd-menu-panel")!.firstElementChild!.textContent).toBe("acme1 チームに所属");
    expect([...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["設定", "/me"],
      ["シークレット", "/me?item=secrets"],
      ["通知", "/me?item=notifications"],
      ["所有PC", "/me/machines"],
      ["ndf設定", "/me/ndf-settings"],
      ["プロジェクト", "/projects"],
      ["チーム", "/t/team_a"],
    ]);
    expect(buttonNamed(host, "サインアウト")).toBeDefined();
  });

  it("チームがいくつあっても、行は同じ 7 つで、「プロジェクト」は渡された行き先を、「チーム」は選んだチームの設定を、項目を開かずに出す（#1558・#2323）", () => {
    const teams = Array.from({ length: 20 }, (_, i) => ({ team_id: `team_${i}`, name: `acme-${i}` }));
    const { host } = render(<AccountMenu name="acme" teams={teams} team="team_3" projects="/p/prj_a/settings" attention={[]} signout={null} />);
    click(host.querySelector("button"));
    expect([...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["設定", "/me"],
      ["シークレット", "/me?item=secrets"],
      ["通知", "/me?item=notifications"],
      ["所有PC", "/me/machines"],
      ["ndf設定", "/me/ndf-settings"],
      ["プロジェクト", "/p/prj_a/settings"],
      ["チーム", "/t/team_3"],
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

  it("席のあるチームが無いときは、「チーム」の行を出さない（#1558）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[]} team={null} attention={[]} signout={null} />);
    click(host.querySelector("button"));
    expect([...host.querySelectorAll("a")].map((a) => a.textContent)).toEqual(["設定", "シークレット", "通知", "所有PC", "ndf設定", "プロジェクト"]);
  });

  it("設定の要対応の件数を、人のマークと「設定」の行に出し、読み上げの名前と説明にも入れる。0 件なら出さない（#621・#2221）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[]} attention={TWO_ATTENTIONS} signout={null} />);
    expect(host.querySelector('[data-count="settings"]')!.textContent).toBe("2");
    const mark = host.querySelector("button")!;
    expect([mark.querySelector(".nd-visually-hidden")!.textContent, mark.title]).toEqual(["アカウントと設定 要対応 2 件", "アカウントと設定 要対応 2 件"]);
    const none = render(<AccountMenu name={null} teams={null} attention={[]} signout={null} />).host.querySelector("button")!;
    expect([none.querySelector("[data-count]"), none.textContent, none.title]).toEqual([null, "アカウントと設定", "アカウントと設定"]);
    click(mark);
    const settings = [...host.querySelectorAll("a")].find((a) => a.getAttribute("href") === "/me")!;
    expect(settings.textContent).toBe("設定2要対応 2 件");
  });

  it("要対応があれば、行の一番上に先頭の 1 件だけを出し、直す項目へ直に移る。無ければ出さない（#1543）", () => {
    const { host } = render(<AccountMenu name="acme" teams={[]} attention={TWO_ATTENTIONS} signout={null} />);
    click(host.querySelector("button"));
    const top = host.querySelectorAll('[data-account="attention"] a');
    expect([...top].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([["PC の動作環境に対応が必要です", "/me/machines?item=environment&machine=mch_a"]]);
    expect(host.querySelector("a")).toBe(top[0]);
    const none = render(<AccountMenu name="acme" teams={[]} attention={[]} signout={null} />).host;
    click(none.querySelector("button"));
    expect(none.querySelector('[data-account="attention"]')).toBeNull();
  });

  it("設定のパネルを開いていれば、「設定」はそのタブへ移るだけで、URL を開き直さない。別のタブで開く押し方はリンクのままにする（#2221）", () => {
    const focusSettings = vi.fn();
    const { host } = render(<AccountMenu name="acme" teams={[]} attention={[]} signout={null} focusSettings={focusSettings} />);
    const settings = () => host.querySelector<HTMLAnchorElement>('a[href="/me"]')!;
    const press = (init: MouseEventInit) => {
      click(host.querySelector("button"));
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
      act(() => void settings().dispatchEvent(event));
      return [event.defaultPrevented, focusSettings.mock.calls.length];
    };
    expect(press({ ctrlKey: true })).toEqual([false, 0]);
    expect(press({})).toEqual([true, 1]);
    expect(host.querySelector("button")!.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("下端の帯", () => {
  const texts = (host: HTMLElement) => [...host.querySelectorAll("[data-fact]")].map((e) => e.textContent);

  it("つながり・マシンごとの起動中の数・使用率を出す", () => {
    const facts = { machines: [{ id: "a", name: "acme-pc", active: 2 }], accounts: [{ label: "main", fiveHour: 42.9, sevenDay: null }] };
    const { host } = render(<StatusLine online facts={facts} />);
    expect(texts(host)).toEqual(["● 接続中", "acme-pc 起動中 2", "main 5 時間 42%"]);
  });

  it("取れない値は 0 と見せず、出さない", () => {
    expect(texts(render(<StatusLine online={false} facts={null} />).host)).toEqual(["○ オフライン"]);
    expect(texts(render(<StatusLine online facts={{ machines: [], accounts: [] }} />).host)).toEqual(["● 接続中"]);
  });

  describe("右端のバージョン（#1570・#3071）", () => {
    afterEach(() => rememberServiceVersion(undefined));
    const facts = { machines: [{ id: "a", name: "acme-pc", active: 2 }], accounts: [] };

    it("nd-factory の番号だけを、ほかの値の後ろに出し、コミットと NDF の番号は出さない", () => {
      rememberServiceVersion("2026.12.20-1733+0123456789ab");
      expect(texts(render(<StatusLine online facts={facts} />).host)).toEqual(["● 接続中", "acme-pc 起動中 2", "nd-factory 2026.12.20-1733"]);
    });

    it("番号の無い config.json で起動したら、バージョンの欄を出さない", () => {
      rememberServiceVersion(undefined);
      expect(texts(render(<StatusLine online facts={facts} />).host)).toEqual(["● 接続中", "acme-pc 起動中 2"]);
    });
  });
});

// 始まりの選択（#3953）。セッションが無いトップで、今の案内の代わりに出す
describe("セッションが無いトップの始まりの選択", () => {
  const [PC, WORK, NEW] = ["mch_01935b4e-7c2a-7d10-8f3e-00000000e201", "prj_01935b4e-7c2a-7d10-8f3e-00000000a102", "ses_01935b4e-7c2a-7d10-8f3e-00000000e410"];
  const NO_SESSION: SessionFeed = { ...FEED, machines: [{ ...MACHINE, machine_id: PC, containers: "ready" }] as never, rows: [], projectsRead: "read", projects: [] };
  const answer = (name: string) => {
    if (name === "users.get") return { ok: true, item: { user_id: SESSION.userId, work_project_id: WORK } };
    if (name === "consultations.create") return { ok: true, item: { session_id: NEW, state: "preparing" } };
    return { ok: true, items: [], next_cursor: null };
  };
  function open({ feed = NO_SESSION, isOn = true, onboarding = true, teams = [{ team_id: "team_a", name: "acme", my_role: "owner" }] as FrameState["teams"] } = {}) {
    const call = vi.fn(async (name: string, _items: readonly Record<string, unknown>[]) => ({ kind: "response", status: 200, result: { ok: true, results: [answer(name)] }, retryAfter: null, date: null, owner: SESSION }));
    const auth = { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} };
    const io = { online: () => true, readTime: async () => null, device: null, auth, clock: { epochMs: () => NOW } } as unknown as ScreenIo;
    const chooseStart = vi.fn();
    const frame: FrameState = { projectNames: new Map(), projectTeams: null, teams, role: () => "unknown" };
    const { host } = render(
      <FeatureFlagsContext value={new Map([["first_guide", isOn], ["onboarding", onboarding]])}>
        <SessionFeedContext value={feed}>
          <NewSessionWriterContext value={{ client: { call } as never, io }}>
            <SetupContext value={{ ...NO_SETUP, chooseStart }}>
              <HomeScreen teamClient={{ call } as never} io={io} frame={frame} online />
              <Where />
            </SetupContext>
          </NewSessionWriterContext>
        </SessionFeedContext>
      </FeatureFlagsContext>,
      createI18n("ja", "UTC", () => NOW),
      "/",
    );
    const sent = (name: string) => call.mock.calls.filter(([called]) => called === name).map(([, items]) => items[0]);
    return { host, sent, chooseStart, path: () => host.querySelector("[data-at]")!.textContent, starts: () => [...host.querySelectorAll("[data-start]")].map((e) => e.getAttribute("data-start")), guide: () => host.querySelector("[data-guide]")?.getAttribute("data-guide") };
  }

  afterEach(() => localStorage.clear());

  it("2 つの始まりが出て、「今ある」は「新しいセッション」を、リポジトリの作業を選んだ形で開く", async () => {
    const { host, starts, guide } = open();
    await settle();
    expect([starts(), guide()]).toEqual([["existing", "new"], undefined]);
    await click(buttonNamed(host, "リポジトリを選んで始める"));
    expect(document.querySelector('[data-part="new-session"]')?.getAttribute("data-mission")).toBe("false");
  });

  it("「新しく作る」は、会話で作れればミッションのセッションを始め、作れなければ作る欄のあるセットアップへ移る", async () => {
    const talk = open();
    await settle();
    await click(buttonNamed(talk.host, "新しく作成"));
    await until(() => expect(talk.path()).toBe(`/m/${PC}/c/${NEW}/sessions/${NEW}`));
    expect(talk.sent("consultations.create")).toEqual([expect.objectContaining({ project_id: WORK, machine_id: PC, name: "新しく作成" })]);

    const github = open({ onboarding: false });
    await settle();
    await click(buttonNamed(github.host, "新しく作成"));
    await settle();
    expect(github.path()).toBe("/setup");
    expect(github.chooseStart).toHaveBeenCalledWith("new");
    expect(github.sent("consultations.create")).toEqual([]);
  });

  it("参加したチームだけがある人には「参加済み」が並ぶ", async () => {
    const { host, starts } = open({ teams: [{ team_id: "team_b", name: "globex", my_role: "member" }] });
    await settle();
    expect(starts()).toEqual(["join", "existing", "new"]);
    expect(host.querySelector('[data-start="join"]')?.textContent).toContain("参加済み");
  });

  it.each([
    ["セッションがある", { feed: FEED }, "choose"],
    ["準備中のセッションがある", { feed: { ...NO_SESSION, containers: [{ session_id: "ses_1" }] as never } }, "start"],
    ["PC が無い", { feed: { ...NO_SESSION, machines: [] } }, "register"],
    ["トグルが Off", { isOn: false }, "start"],
  ])("%s人のトップは、今の案内のまま変えない", async (_name, given, expected) => {
    const { starts, guide } = open(given);
    await settle();
    expect([starts(), guide()]).toEqual([[], expected]);
  });
});

import type { TerminalEvent } from "@nd-factory/core/terminal-relay";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { SessionFeed } from "../src/screens/local/session-feed.ts";
import type { TerminalScreenProps } from "../src/screens/local/terminal-screen.tsx";
import { TERMINAL_RECORD_KEY } from "../src/screens/local/terminal-record.ts";
import type { SessionIds } from "../src/ui/panels.ts";
import { Relay } from "./support/terminal-relay.ts";

// 読み込み直した後に、ターミナルを続きから使う（docs/nd-factory/terminal-panel-reload.md）。モジュールを読み直して、ページの読み込み直しにする。
// WebSocket・API・Web Locks・端末の表示だけを偽にする。sessionStorage と中継の運び方は本物を通す

const RECORD = TERMINAL_RECORD_KEY;
const [NAME, TYPED, OUTPUT] = ["目印の名前", "目印の入力", "目印の出力"];
const talkOf = (container_id: string): SessionIds => ({ machine_id: "mch_1", container_id, session_id: "claude-1" });
const [A, B] = [talkOf("ses_a"), talkOf("ses_b")];
const containerOf = (session_id: string, project_id = "prj_1") => ({ machine_id: "mch_1", session_id, project_id, state: "running", name: NAME });
const LISTED = {
  kind: "ready", facts: {}, failedAt: null, projectsRead: "read", teams: [{ team_id: "team_1" }], projects: [{ project_id: "prj_1", team_id: "team_1" }],
  machines: [{ machine_id: "mch_1", state: "online", paused: false }], containers: [containerOf("ses_a"), containerOf("ses_b")],
};
type Feed = { [K in keyof typeof LISTED]?: unknown };
const LOADING: Feed = { kind: "loading", facts: null, projectsRead: "reading", teams: null, projects: [], machines: [], containers: [] };

/** ブラウザーのロック。ページが無くなると手放す */
const held = new Set<string>();
const locks = {
  request: (name: string, { signal }: { signal?: AbortSignal }, hold: () => Promise<never>) =>
    new Promise((_, reject) => {
      if (!held.has(name)) {
        held.add(name);
        return void hold();
      }
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }),
};
let claimWait: AbortController;
let shells = 0;
let closedOnServer: boolean;
let focused: ReturnType<typeof vi.fn>;
let leavePage: () => void = () => {};

/** ページを開く。同じブラウザーのタブで続けて開くと、読み込み直しになる */
async function openPage({ owner = "usr_a", feed = {}, online = true, single }: { owner?: string; feed?: Feed; online?: boolean; single?: SessionIds } = {}) {
  leavePage();
  vi.resetModules();
  Relay.made = [];
  const { render, unmountAll, click, buttonNamed } = await import("./support/render.tsx");
  const { useTerminalKeeper } = await import("../src/screens/local/terminal-keeper.ts");
  const { NO_FEED, SessionFeedContext } = await import("../src/screens/local/session-feed.ts");
  const { forgetSessionFiles } = await import("../src/screens/local/editor-connection.ts");
  const { TerminalPanel } = await import("../src/screens/local/terminal-panel.tsx");
  const { TerminalSingle, TerminalSwitch } = await import("../src/screens/local/terminal-single.tsx");
  const panels = await import("../src/screens/local/terminal-panels.ts");

  const ok = (item: unknown) => ({ kind: "response", status: 200, result: { ok: true, results: [{ ok: true, item }] }, date: null, retryAfter: null });
  const refused = { kind: "response", status: 200, result: { ok: true, results: [{ ok: false, status: 409, reason: "terminal_closed" }] }, date: null, retryAfter: null };
  const link = () => ({ editor_id: `edt_${Relay.made.length + 1}`, relay_url: "wss://relay.example.com/x", ticket: "EXAMPLE" });
  const call = vi.fn(async (name: string, [item]: Record<string, unknown>[]) => {
    if (name === "session_editors.open") return ok(link());
    if (name !== "session_terminals.open") return ok({});
    if (closedOnServer && item!["terminal_id"] !== undefined) return refused;
    return ok({ terminal_id: item!["terminal_id"] ?? `trm_${++shells}`, link: item!["editor_id"] === undefined ? link() : null });
  });
  const client = { call } as unknown as RouteClient<"R17">;
  let list!: ReturnType<typeof panels.useTerminalPanels>;
  /** shown は、見えているタブの題の番号 */
  function Page({ now, isOnline, shown }: { now: Feed; isOnline: boolean; shown: readonly number[] }) {
    return (
      <SessionFeedContext value={{ ...NO_FEED, ...LISTED, ...now } as unknown as SessionFeed}>
        <Frame isOnline={isOnline} shown={shown} />
      </SessionFeedContext>
    );
  }
  function Frame({ isOnline, shown }: { isOnline: boolean; shown: readonly number[] }) {
    useTerminalKeeper({ client, owner, online: isOnline });
    list = panels.useTerminalPanels();
    return (
      <>
        {single === undefined ? null : <TerminalSwitch containerId={single.container_id} />}
        {single === undefined ? null : <TerminalSingle containerId={single.container_id} />}
        {list.rows.filter(({ number }) => shown.includes(number)).map((row) => <section key={row.id} data-terminal={row.id}><TerminalPanel client={client} io={{} as ScreenIo} row={row} /></section>)}
      </>
    );
  }
  let state = { now: feed, isOnline: online, shown: [] as readonly number[] };
  const { host, rerender } = render(<Page {...state} />);
  const page = {
    host,
    panels,
    rows: () => list.rows.map(({ number, talk }) => `${talk.container_id} ${number}`),
    raised: () => list.raised,
    idOf: (number: number) => list.rows.find((row) => row.number === number)!.id,
    show(next: Partial<typeof state>) {
      state = { ...state, ...next };
      rerender(<Page {...state} />);
    },
    open: (talk: SessionIds) => act(() => panels.openTerminalPanel(talk)),
    close: (number: number) => act(() => panels.closeTerminalPanel(page.idOf(number))),
    press: (name: string) => click(buttonNamed(host, name)),
    /** 開く操作に渡した、ターミナルの ID */
    asked: () => call.mock.calls.filter(([name]) => name === "session_terminals.open").map(([, [item]]) => item!["terminal_id"]),
    closed: () => call.mock.calls.filter(([name]) => name === "session_terminals.close").map(([, [item]]) => item!["terminal_id"]),
    status: (number: number) => {
      const row = list.rows.find((one) => one.number === number)!;
      return row.terminals.getState().tabs.find((tab) => tab.number === number)!.status.kind;
    },
    signOut: () => act(() => (forgetSessionFiles(), panels.forgetTerminals())),
    until: (check: () => void) => vi.waitFor(() => act(async () => check()), { interval: 5, timeout: 10_000 }),
    /** つながった中継で、nd ランタイムが開く要求に答える */
    async connect(count: number, screen = `$ ${OUTPUT}`) {
      await page.until(() => expect(Relay.made.length).toBeGreaterThan(0));
      const relay = Relay.made.at(-1)!;
      act(() => relay.link());
      const opens = () => relay.got.filter(({ request }) => request.op === "open");
      await page.until(() => expect(opens()).toHaveLength(count));
      const opened: TerminalEvent = { event: "opened", resumed: true, screen };
      for (const { channel } of opens()) await relay.reply(channel, opened);
      return relay;
    },
  };
  leavePage = () => {
    unmountAll();
    held.clear();
    leavePage = () => {};
  };
  await act(async () => {});
  return page;
}
type Page = Awaited<ReturnType<typeof openPage>>;

/** セッション A に 2 つのターミナルを開き、1 を前に出して使う */
async function useTwo(): Promise<Page> {
  const page = await openPage();
  page.open(A);
  page.open(A);
  page.show({ shown: [1, 2] });
  await page.connect(2);
  await page.until(() => expect([page.status(1), page.status(2)]).toEqual(["open", "open"]));
  act(() => page.panels.raiseTerminal(page.idOf(1)));
  return page;
}
const stored = () => window.sessionStorage.getItem(RECORD);
const noticeOf = ({ host }: Page) => host.querySelector(".nd-terminal-notice")?.textContent ?? "";

// 初めのテストは、モジュールの変換の時間も待つ
vi.setConfig({ testTimeout: 30_000 });
beforeEach(() => {
  [shells, closedOnServer, focused] = [0, false, vi.fn()];
  vi.stubGlobal("WebSocket", Relay);
  // jsdom は持たない
  vi.stubGlobal("visualViewport", null);
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
  vi.spyOn(AbortSignal, "timeout").mockImplementation(() => (claimWait = new AbortController()).signal);
  // 端末の表示は、送り直された表示を文字で出し、できたら 100 列 30 行と知らせる
  vi.doMock("../src/screens/local/terminal-display.tsx", async () => {
    const { useEffect, useState } = await import("react");
    return {
      TerminalDisplay({ onReady }: TerminalScreenProps) {
        const [screen, setScreen] = useState("");
        useEffect(() => onReady({ reset: setScreen, write: () => {} }, { cols: 100, rows: 30 }, focused as () => void), []);
        return <pre>{screen}</pre>;
      },
    };
  });
});
afterEach(() => {
  leavePage();
  window.sessionStorage.clear();
  window.localStorage.clear();
  Reflect.deleteProperty(navigator, "locks");
  vi.doUnmock("../src/screens/local/terminal-display.tsx");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("読み込み直した後の続き", () => {
  it("同じ番号と並びのタブを、同じ ID のシェルへつなぎ直し、送り直された表示を出す。フォーカスは移さない", async () => {
    await useTwo();
    focused.mockClear();
    const page = await openPage();
    expect(page.rows()).toEqual(["ses_a 1", "ses_a 2"]);
    page.show({ shown: [1] });
    expect(noticeOf(page)).toContain("接続し直しています");
    await page.connect(2, "$ 続きの表示");
    await page.until(() => expect(page.host.querySelector("pre")!.textContent).toBe("$ 続きの表示"));
    expect(new Set(page.asked())).toEqual(new Set(["trm_1", "trm_2"]));
    expect([page.raised(), focused.mock.calls.length]).toEqual([null, 0]);
  });

  it("見えていないタブも表示を待たずにつなぎ、見えたら、測った大きさで今の表示を受け取り直す", async () => {
    await useTwo();
    const page = await openPage();
    const relay = await page.connect(2);
    await page.until(() => expect([page.status(1), page.status(2)]).toEqual(["open", "open"]));
    page.show({ shown: [2] });
    const again = () => relay.got.slice(2).filter(({ request }) => request.op === "open");
    await page.until(() => expect(again().map(({ request }) => request)).toEqual([{ op: "open", terminal_id: "trm_2", cols: 100, rows: 30 }]));
    await relay.reply(again()[0]!.channel, { event: "opened", resumed: true, screen: "$ 今の表示" });
    await page.until(() => expect(page.host.querySelector("pre")!.textContent).toBe("$ 今の表示"));
  });

  it("まだ見えていないタブのシェルは、同じペインで見えている端末の大きさに合わせる", async () => {
    await useTwo();
    const page = await openPage();
    const relay = await page.connect(2);
    await page.until(() => expect(page.status(2)).toBe("open"));
    const { channel } = relay.got.find(({ request }) => request.op === "open" && request.terminal_id === "trm_2")!;
    page.show({ shown: [1] });
    await page.until(() => expect(relay.got).toContainEqual({ channel, request: { op: "resize", cols: 100, rows: 30 } }));
  });

  it("シェルがもう無ければ、終わったことを出し、押すまで新しいシェルを開かない", async () => {
    await useTwo();
    closedOnServer = true;
    const page = await openPage();
    page.show({ shown: [1] });
    await page.until(() => expect(Relay.made).toHaveLength(1));
    act(() => Relay.made[0]!.link());
    await page.until(() => expect(noticeOf(page)).toContain("シェルが終わりました"));
    expect(page.asked()).not.toContain(undefined);
    page.press("新しいシェルを開く");
    await page.until(() => expect(page.asked().at(-1)).toBeUndefined());
  });

  it("戻すかを決める前に押した「ターミナルを開く」は、決まってから、空いている番号で開く", async () => {
    await useTwo();
    const page = await openPage({ feed: LOADING });
    page.open(A);
    expect(page.rows()).toEqual([]);
    page.show({ now: {} });
    expect(page.rows()).toEqual(["ses_a 1", "ses_a 2", "ses_a 3"]);
    expect(page.raised()).toMatchObject({ id: page.idOf(3) });
  });

  it("戻すかを決める前にパネルの配置が変わっても、記録を消さず、決めるのを待ち続ける", async () => {
    await useTwo();
    const before = stored();
    const page = await openPage({ feed: LOADING, single: A });
    // パネルの配置は、まだターミナルのタブを持たない
    act(() => page.panels.placeTerminals([]));
    page.show({});
    expect(stored()).toBe(before);
    expect(noticeOf(page)).toContain("接続し直しています");
    page.open(A);
    expect(page.rows()).toEqual([]);
    // 決める前にもう一度読み込み直しても、続きから使える
    const again = await openPage({ feed: LOADING });
    act(() => again.panels.placeTerminals([]));
    again.open(A);
    again.show({ now: {} });
    expect(again.rows()).toEqual(["ses_a 1", "ses_a 2", "ses_a 3"]);
  });
});

describe("1 つずつ出す幅（640 px 未満）", () => {
  it("戻すかを決めるまでは、つなぎ直していることを出し、決まったら、前に出ていたタブを選ぶ", async () => {
    await useTwo();
    const page = await openPage({ feed: LOADING, single: A });
    expect(noticeOf(page)).toContain("接続し直しています");
    page.show({ now: {} });
    expect(page.host.querySelector('[aria-current="true"]')?.textContent).toBe("ターミナル 1");
  });
});

describe("端末に残すもの", () => {
  it("決めた項目だけを残し、セッションの名前・入力・出力を残さない", async () => {
    const page = await useTwo();
    act(() => page.panels.placeTerminals([{ id: page.idOf(2), pane: "sub", isFront: true }, { id: page.idOf(1), pane: "terminal", isFront: true }]));
    const { terminals } = (await import("../src/screens/local/editor-connection.ts")).sessionFilesOf({ machine_id: A.machine_id, session_id: A.container_id });
    act(() => terminals.input(1, TYPED));
    expect(JSON.parse(stored()!)).toEqual({
      version: 1,
      owner: "usr_a",
      mark: expect.stringMatching(/^[0-9a-f-]{36}$/),
      tabs: [
        { number: 2, pane: "sub", isFront: true, ...A, terminal_id: "trm_2" },
        { number: 1, pane: "terminal", isFront: true, ...A, terminal_id: "trm_1" },
      ],
    });
    const all = JSON.stringify([{ ...window.sessionStorage }, { ...window.localStorage }]);
    for (const mark of [NAME, TYPED, OUTPUT]) expect(all).not.toContain(mark);
  });

  it("まだ ID の無いタブと、別の接続に取られたタブは残さない", async () => {
    const page = await openPage();
    page.open(A);
    expect(stored()).toBeNull();
    page.show({ shown: [1] });
    const relay = await page.connect(1);
    await page.until(() => expect(stored()).toContain("trm_1"));
    await relay.reply(relay.got[0]!.channel, { event: "exit", reason: "taken", code: null });
    await page.until(() => expect(stored()).toBeNull());
  });

  it.each([["版が違う", { version: 0 }], ["ペインの名前が違う", { tabs: [{ ...A, number: 1, pane: "x", isFront: true, terminal_id: "trm_1" }] }], ["印が無い", { mark: undefined }]])("%s記録は、使わずに消す", async (_, part) => {
    await useTwo();
    window.sessionStorage.setItem(RECORD, JSON.stringify({ ...JSON.parse(stored()!), ...part }));
    const page = await openPage();
    expect([page.rows(), stored()]).toEqual([[], null]);
  });
});

describe("消えるとき", () => {
  it("サインアウトすると、記録もタブも消える", async () => {
    const page = await useTwo();
    page.signOut();
    expect([page.rows(), stored()]).toEqual([[], null]);
    expect((await openPage()).rows()).toEqual([]);
  });

  it("戻している途中のサインアウトでも消し、戻すのをやめる", async () => {
    await useTwo();
    const page = await openPage({ feed: LOADING });
    page.signOut();
    page.show({ now: {} });
    expect([page.rows(), stored(), page.asked()]).toEqual([[], null, []]);
  });

  it("別の利用者には出さず、消す", async () => {
    await useTwo();
    const page = await openPage({ owner: "usr_b" });
    expect([page.rows(), stored(), page.asked()]).toEqual([[], null, []]);
  });

  it.each([["削除された", { containers: [containerOf("ses_b")] }], ["席を失った", { containers: [containerOf("ses_a", "prj_2"), containerOf("ses_b")] }]])("読み込み直す間に%sセッションの分だけを消す", async (_, feed) => {
    const before = await useTwo();
    before.open(B);
    act(() => before.show({ shown: [1, 2] }));
    await before.until(() => expect(before.asked()).toHaveLength(3));
    await before.until(() => expect(stored()).toContain("ses_b"));
    const page = await openPage({ feed });
    expect(page.rows()).toEqual(["ses_b 1"]);
    expect(stored()).not.toContain("ses_a");
  });

  it("オフラインでは写しの一覧で戻し、オンラインになって読んだ一覧に無ければ消す", async () => {
    await useTwo();
    const page = await openPage({ online: false, feed: { facts: null } });
    expect(page.rows()).toEqual(["ses_a 1", "ses_a 2"]);
    page.show({ isOnline: true, now: { containers: [containerOf("ses_b")] } });
    expect([page.rows(), stored()]).toEqual([[], null]);
  });

  it("「×」で閉じたタブは戻らない。つなぎ直す前に押しても、シェルを終える", async () => {
    const before = await useTwo();
    before.close(1);
    const page = await openPage();
    expect(page.rows()).toEqual(["ses_a 2"]);
    page.close(2);
    expect([page.closed(), stored()]).toEqual([["trm_2"], null]);
    expect((await openPage()).rows()).toEqual([]);
  });
});

describe("ブラウザーのタブの複製", () => {
  it("複製した側には出さず、元の側の記録とシェルに触れない", async () => {
    await useTwo();
    const [record, marks] = [stored()!, [...held]];
    // 複製した側は、写った記録を持ち、元のページはロックを持ち続ける
    const opening = openPage();
    marks.forEach((mark) => held.add(mark));
    const copy = await opening;
    expect(copy.rows()).toEqual([]);
    await act(async () => claimWait.abort());
    expect([copy.rows(), stored(), copy.asked(), copy.closed()]).toEqual([[], null, [], []]);
    // 複製した側で開いたターミナルは、別の印で残す
    copy.open(A);
    copy.show({ shown: [1] });
    await copy.until(() => expect(stored()).not.toBeNull());
    expect(JSON.parse(stored()!).mark).not.toBe(JSON.parse(record).mark);
    // 元の側を読み込み直すと、続きから使える
    window.sessionStorage.setItem(RECORD, record);
    expect((await openPage()).rows()).toEqual(["ses_a 1", "ses_a 2"]);
  });
});

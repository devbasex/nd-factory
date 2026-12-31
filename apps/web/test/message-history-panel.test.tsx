// @vitest-environment jsdom
import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { AccountMenu } from "../src/screens/frame/account-menu.tsx";
import { MessageHistory, UNDO_MS } from "../src/screens/frame/message-history.tsx";
import { MessagesButton } from "../src/screens/frame/messages-button.tsx";
import { createPanelDock, PanelDockContext } from "../src/screens/frame/panel-dock.ts";
import { candidatesOf } from "../src/screens/frame/search-candidates.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { createI18n } from "../src/i18n/context.ts";
import { createSystemMessageHistory, SystemMessageHistoryContext } from "../src/ui/system-message-history.ts";
import { createSystemMessages, type SystemMessage, SystemMessagesContext } from "../src/ui/system-messages.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// システムメッセージの履歴の一覧と入口（#2783）。NOW は 2026-01-03 00:00 UTC

const MINUTE = 60_000;
const START = NOW - 60 * MINUTE;
const ON = new Map([["message_history", true]]);
const FEED = {
  ...NO_FEED,
  machines: [{ machine_id: "pc-1", name: "acme-pc" }, { machine_id: "pc-2", name: "acme-mac" }],
  containers: [{ machine_id: "pc-1", session_id: "ses-1", name: "請求の直し", repository: "acme/web" }],
} as unknown as SessionFeed;

const docker: SystemMessage = { scope: "pc-1", kind: "collector", mark: "docker", style: "action", title: "acme-pc", record: { lines: [{ key: "local.notices.dockerUnavailable" }], targets: [{ machine_id: "pc-1" }] }, detail: <button type="button">直す</button> };
const updated: SystemMessage = { scope: "pc-2", kind: "update", mark: "done", style: "notice", title: "acme-mac", record: { lines: [{ key: "local.runtimeUpdate.done", values: { version: "0.5.0" } }], targets: [{ machine_id: "pc-2" }] } };
const fetching: SystemMessage = { ...updated, scope: "pc-1", mark: "underway", style: "progress", record: { lines: [{ key: "local.runtimeUpdate.phase.fetching", values: { version: "0.5.0" } }], targets: [{ machine_id: "pc-1" }] } };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  window.localStorage.clear();
});

let place: unknown;
function Place() {
  place = useLocation().state;
  return null;
}

function open({ shown = true, flags = ON as ReadonlyMap<string, boolean>, dock = null as ReturnType<typeof createPanelDock> | null, feed = FEED } = {}) {
  const time = { now: START };
  const history = createSystemMessageHistory({ epochMs: () => time.now });
  const store = createSystemMessages(undefined, history.record);
  const node = (isShown: boolean) => (
    <FeatureFlagsContext value={flags}>
      <SessionFeedContext value={feed}>
        <SystemMessagesContext value={store}>
          <SystemMessageHistoryContext value={history}>
            <PanelDockContext value={dock}>
              <Place />
              {isShown ? <MessageHistory shown /> : null}
              <MessagesButton />
            </PanelDockContext>
          </SystemMessageHistoryContext>
        </SystemMessagesContext>
      </SessionFeedContext>
    </FeatureFlagsContext>
  );
  const { host, rerender } = render(node(shown));
  return {
    host,
    store,
    history,
    show: (isShown: boolean) => rerender(node(isShown)),
    sync: (scope: string, messages: SystemMessage[], minutes: number) => {
      time.now = START + minutes * MINUTE;
      act(() => store.sync([scope], messages));
    },
    rows: () => [...host.querySelectorAll<HTMLElement>(".nd-history-row")],
    texts: () => [...host.querySelectorAll<HTMLElement>(".nd-history-row")].map((row) => row.textContent),
    clear: () => host.querySelector<HTMLButtonElement>('[data-part="history-clear"]')!,
    entry: () => host.querySelector<HTMLButtonElement>('[data-part="open-messages"]'),
  };
}

describe("一覧から消えた依頼の行（#3545）", () => {
  const settled: SystemMessage = {
    scope: "settled-request",
    kind: "approval:apr-1",
    mark: "1",
    style: "notice",
    title: "請求のマージ",
    record: { lines: [{ key: "systemMessages.noticeKept.text" }, { key: "local.runtimeUpdate.done", values: { version: "0.5.0" } }], targets: [{ approval_id: "apr-1", project_id: "prj-1", title: "請求のマージ" }] },
  };
  const seeing = (...ids: string[]) => ({ ...FEED, projectsRead: "read", projects: ids.map((project_id) => ({ project_id })) }) as unknown as SessionFeed;
  const rowOf = (feed: SessionFeed, message = settled) => {
    const { rows, sync } = open({ feed });
    sync(message.scope, [message], 0);
    return rows()[0]!;
  };

  it("依頼の題と文と、その依頼の詳細を開くリンクを出す", () => {
    const row = rowOf(seeing("prj-1"));
    expect(row.querySelector("strong")!.textContent).toBe("請求のマージ");
    expect(row.textContent).toContain("0.5.0");
    expect(row.querySelector("a")!.getAttribute("href")).toBe("/approvals?item=approval%3Aapr-1");
  });

  it.each([
    ["プロジェクトがもう見えない", seeing("prj-2")],
    ["プロジェクトの一覧をまだ読めていない", FEED],
  ])("%sときは、題・差し込んだ値・リンクを出さない", (_, feed) => {
    const row = rowOf(feed);
    expect(row.querySelector("strong")!.textContent).toBe("承認の依頼");
    expect(row.textContent).not.toMatch(/請求のマージ|0\.5\.0/);
    expect(row.querySelector("a")).toBeNull();
  });

  it("題を持たない依頼の宛先には、リンクを足さない", () => {
    const row = rowOf(seeing("prj-1"), { ...settled, record: { ...settled.record, targets: [{ approval_id: "apr-1" }] } });
    expect(row.querySelector("strong")!.textContent).toBe("承認の依頼");
    expect(row.querySelector("a")).toBeNull();
  });
});

describe("履歴の一覧", () => {
  it("新しい順に並べ、日付で区切り、時刻・種類・PC かセッションの名前・文を出す", () => {
    const { host, sync, texts } = open();
    sync("pc-1", [docker], 0);
    sync("pc-2", [updated], 1);
    sync("s", [{ ...updated, scope: "s", kind: "extended", record: { lines: [{ key: "systemMessages.extension.extended" }], targets: [{ machine_id: "pc-1", session_id: "ses-1" }] } }], 61);
    expect([...host.querySelectorAll("h2")].map((day) => day.textContent)).toEqual(["今日", "昨日"]);
    const [session, mac, pc] = texts();
    expect(session).toMatch(/^00:01お知らせ請求の直し10 万トークン延長しました/);
    expect(mac).toMatch(/^23:01お知らせacme-mac.*0\.5\.0/);
    expect(pc).toMatch(/^23:00対処acme-pcDocker/);
    // セッションの知らせからは、会話へ進める
    expect(host.querySelector('[data-message="extended"] a')!.textContent).toBe("会話を開く");
  });

  it("同じ知らせの続きは 1 行にまとめ、回数と最初と最後の時刻を出す", () => {
    const { sync, texts } = open();
    sync("pc-1", [docker], 0);
    sync("pc-1", [], 5);
    sync("pc-1", [docker], 10);
    expect(texts()).toHaveLength(1);
    expect(texts()[0]).toContain("2 回（最初 23:00・最後 23:10）");
  });

  it("直っていない知らせは、トーストを閉じた後もボタンまで進め、直ると「解消」と時刻になってボタンが消える", () => {
    const { host, store, sync, rows } = open();
    sync("pc-1", [docker], 0);
    act(() => store.close("pc-1/collector"));
    expect(store.snapshot()).toEqual([]);
    expect(buttonNamed(rows()[0]!, "直す")).toBeDefined();
    expect(rows()[0]!.dataset["open"]).toBe("true");
    sync("pc-1", [], 7);
    expect(rows()[0]!.textContent).toContain("解消 23:07");
    expect(buttonNamed(host, "直す")).toBeUndefined();
    expect(rows()[0]!.dataset["open"]).toBe("false");
  });

  it("手順の届いていない行には、宛先の PC の動作環境へのリンクを出す", () => {
    const { host, sync } = open();
    const { detail: _detail, ...bare } = docker;
    sync("pc-1", [bare], 0);
    expect(host.querySelector(".nd-history-row a")!.getAttribute("href")).toContain("machine=pc-1");
  });

  it("種類で絞れ、無ければその旨と「すべて表示」を出す", () => {
    const { host, sync, rows } = open();
    sync("pc-1", [docker], 0);
    sync("pc-2", [updated], 1);
    click(buttonNamed(host, "対処"));
    expect(rows().map((row) => row.dataset["style"])).toEqual(["action"]);
    click(buttonNamed(host, "進行"));
    expect(rows()).toEqual([]);
    click(buttonNamed(host, "すべて表示"));
    expect(rows()).toHaveLength(2);
  });

  it("まとめて消すと、見えている行のうち直ったものと対処の要らないものだけがすぐ消え、「元に戻す」で戻る", () => {
    const { host, sync, rows, clear } = open();
    sync("pc-1", [docker, fetching], 0);
    sync("pc-2", [updated], 1);
    sync("pc-3", [{ ...docker, scope: "pc-3" }], 2);
    sync("pc-3", [], 3);
    click(buttonNamed(host, "対処"));
    expect(clear().textContent).toBe("1 件をまとめて消す");
    click(clear());
    expect(document.querySelector("dialog")).toBeNull();
    expect(rows().map((row) => row.dataset["open"])).toEqual(["true"]);
    expect(host.querySelector('[role="status"]')!.textContent).toBe("1 件を消しました。 まだ終わっていない 1 件は残しています");
    expect(clear().getAttribute("aria-disabled")).toBe("true");
    // 絞り込みで見えていなかった行は残る
    click(buttonNamed(host, "すべて"));
    expect(rows()).toHaveLength(3);
    click(buttonNamed(host, "元に戻す"));
    expect(rows()).toHaveLength(4);
    expect(document.activeElement).toBe(clear());
  });

  it("「元に戻す」は数秒で消える", () => {
    const { host, sync, clear } = open();
    sync("pc-2", [updated], 0);
    click(clear());
    act(() => vi.advanceTimersByTime(UNDO_MS - 1));
    expect(buttonNamed(host, "元に戻す")).toBeDefined();
    act(() => vi.advanceTimersByTime(1));
    expect(buttonNamed(host, "元に戻す")).toBeUndefined();
    expect(host.textContent).toContain("システムメッセージはまだありません");
  });
});

describe("履歴の入口", () => {
  it("下端の帯のアイコンに、最後に開いた後に増えた件数を名前にも入れて出し、開いて見ている間は数えない", () => {
    const { entry, sync, show } = open({ shown: false });
    expect(entry()!.getAttribute("aria-label")).toBe("システムメッセージの履歴");
    sync("pc-1", [docker], 0);
    sync("pc-2", [updated], 1);
    expect(entry()!.textContent).toBe("2");
    expect(entry()!.getAttribute("aria-label")).toBe("システムメッセージの履歴。まだ見ていないもの 2 件");
    show(true);
    expect(entry()!.textContent).toBe("");
    sync("pc-1", [docker, fetching], 2);
    expect(entry()!.textContent).toBe("");
    show(false);
    sync("pc-3", [{ ...docker, scope: "pc-3" }], 3);
    expect(entry()!.textContent).toBe("1");
  });

  it("パネルの配置のある幅ではパネルを、無い幅ではページを開く", () => {
    const dock = createPanelDock();
    const wide = open({ dock });
    click(wide.entry());
    expect(dock.state.opening).toBe("messages");
    unmountAll();
    click(open().entry());
    expect(place).toMatchObject({ messages: true });
  });

  it("トグルが Off なら、一覧の中身・下端の帯・検索とコマンドの入口を出さない。Off の間も、知らせは端末に残す", () => {
    const { entry, rows, history, sync } = open({ flags: new Map([["message_history", false]]) });
    sync("pc-1", [docker], 0);
    expect(entry()).toBeNull();
    expect(rows()).toEqual([]);
    expect(history.snapshot()).toHaveLength(1);
    const i18n = createI18n("ja", "UTC", () => NOW);
    const idsOf = (flags: ReadonlyMap<string, boolean>) => candidatesOf({ feed: { ...FEED, rows: [] }, teamId: null, owned: [], flags, sideOpen: null, search: "" }, i18n).map(({ id }) => id);
    expect(idsOf(ON)).toContain("action:messages");
    expect(idsOf(new Map())).not.toContain("action:messages");
  });

  it.each([{ entries: ["messages"] as const }, { entries: [] }])("人のマークのメニューには、求められたときだけ入口を置く（$entries）", ({ entries }) => {
    const { host } = render(<AccountMenu name={null} teams={null} attention={[]} signout={null} entries={entries} />);
    click(host.querySelector(".nd-account > button"));
    expect(host.querySelector('[data-account="messages"]') !== null).toBe(entries.length > 0);
  });
});

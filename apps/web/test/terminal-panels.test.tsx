import { TERMINALS_PER_SESSION } from "@nd-factory/contracts/rows/local/session-terminals";
import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { forgetSessionFiles, sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import { type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { TerminalNotice } from "../src/screens/local/terminal-notice.tsx";
import { OpenTerminalContext } from "../src/screens/frame/open-terminal.ts";
import { TerminalEntry } from "../src/screens/local/terminal-entry.tsx";
import { closeTerminalPanel, openTerminalPanel, useTerminalPanels } from "../src/screens/local/terminal-panels.ts";
import type { FrameSessions } from "../src/ui/frame/frame-chat.tsx";
import { useOpenTerminal } from "../src/ui/frame/frame-terminals.tsx";
import type { SessionIds } from "../src/ui/panels.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 開いているターミナルのタブの一覧と、入口・知らせの出し分け（docs/nd-factory/terminal-panel.md の「開く場所と数」「開けない理由」）

const talkOf = (container_id: string): SessionIds => ({ machine_id: "mch_1", container_id, session_id: "claude-1" });
const [A, B] = [talkOf("ses_a"), talkOf("ses_b")];

afterEach(() => {
  act(() => forgetSessionFiles());
  unmountAll();
});

function shown() {
  let list!: ReturnType<typeof useTerminalPanels>;
  function Probe() {
    list = useTerminalPanels();
    return null;
  }
  render(<Probe />);
  return { rows: () => list.rows.map(({ number, talk }) => `${talk.container_id} ${number}`), ids: () => list.rows.map(({ id }) => id), raised: () => list.raised };
}
const open = (talk: SessionIds) => act(() => openTerminalPanel(talk));

describe("ターミナルのタブの一覧", () => {
  it("セッションごとに番号を付け、開いたタブを前に出す。閉じたタブの番号は使い回し、id は使い回さない", () => {
    const list = shown();
    open(A);
    open(B);
    open(A);
    expect(list.rows()).toEqual(["ses_a 1", "ses_b 1", "ses_a 2"]);
    const [first, , last] = list.ids();
    expect(list.raised()).toMatchObject({ id: last, isLimited: false });
    act(() => closeTerminalPanel(first!));
    expect(list.rows()).toEqual(["ses_b 1", "ses_a 2"]);
    open(A);
    expect(list.rows()).toEqual(["ses_b 1", "ses_a 2", "ses_a 1"]);
    expect(list.ids()).not.toContain(first);
  });

  it("8 つあれば足さず、そのセッションで最後に開いたタブを、上限の知らせと一緒に前に出す", () => {
    const list = shown();
    for (let i = 0; i < TERMINALS_PER_SESSION; i += 1) open(A);
    const last = list.ids().at(-1);
    open(B);
    open(A);
    expect(list.rows()).toHaveLength(TERMINALS_PER_SESSION + 1);
    expect(list.raised()).toMatchObject({ id: last, isLimited: true });
  });

  it("サインアウトかセッションの削除で置き場が消えたら、そのセッションのタブだけを外す", () => {
    const list = shown();
    open(A);
    open(B);
    act(() => sessionFilesOf({ machine_id: "mch_1", session_id: "ses_a" }).forget());
    expect(list.rows()).toEqual(["ses_b 1"]);
    // 同じ置き場でもう一度開いても、変化を受ける
    open(A);
    act(() => sessionFilesOf({ machine_id: "mch_1", session_id: "ses_a" }).forget());
    expect(list.rows()).toEqual(["ses_b 1"]);
  });
});

describe("ターミナルを開く入口", () => {
  const feed = { containers: [{ machine_id: "mch_1", session_id: "ses_a" }], machines: [{ machine_id: "mch_1" }] } as unknown as SessionFeed;
  const sessions = { currentOf: (ids: SessionIds) => ids } as FrameSessions;

  function hasEntry({ on = true, paneled = true, talk = A, path = "/" }: { on?: boolean; paneled?: boolean; talk?: SessionIds | null; path?: string }): boolean {
    let entry: ReturnType<typeof useOpenTerminal> = null;
    function Probe() {
      entry = useOpenTerminal(paneled, talk, sessions);
      return null;
    }
    render(
      <FeatureFlagsContext value={new Map([["terminal_panel", on]])}>
        <SessionFeedContext value={feed}>
          <Probe />
        </SessionFeedContext>
      </FeatureFlagsContext>,
      {},
      path,
    );
    return entry !== null;
  }

  it("自分の PC のセッションの会話を見ている間だけ出す", () => {
    expect(hasEntry({})).toBe(true);
    expect(hasEntry({ talk: null })).toBe(false);
    expect(hasEntry({ talk: B })).toBe(false);
  });

  it("パネルの配置で描かない幅では、URL が指す会話で出す", () => {
    const phone = { paneled: false, talk: null };
    expect(hasEntry({ ...phone, path: "/m/mch_1/c/ses_a/sessions/claude-1" })).toBe(true);
    expect(hasEntry({ ...phone, path: "/m/mch_1/c/ses_b/sessions/claude-1" })).toBe(false);
    expect(hasEntry(phone)).toBe(false);
  });

  it("トグルが Off の間は、どの幅でも出さない", () => {
    expect(hasEntry({ on: false })).toBe(false);
    expect(hasEntry({ on: false, paneled: false, path: "/m/mch_1/c/ses_a/sessions/claude-1" })).toBe(false);
  });
});

describe("「ターミナルに接続」の「ターミナルパネルで開く」", () => {
  const session = { machine_id: "mch_1", container_id: "ses_a", session_id: "claude-1" } as ComponentProps<typeof TerminalEntry>["session"];

  function entry({ state = "running", online = true, openTerminal = vi.fn() }: { state?: string; online?: boolean; openTerminal?: (() => void) | null }) {
    const feed = { containers: [{ machine_id: "mch_1", session_id: "ses_a", state }], machines: [{ machine_id: "mch_1", state: "online", paused: false }], rows: [], followsMoves: false } as unknown as SessionFeed;
    const onOpen = vi.fn();
    const { host } = render(
      <SessionFeedContext value={feed}>
        <OpenTerminalContext value={openTerminal}>
          <TerminalEntry session={session} online={online} onOpen={onOpen} />
        </OpenTerminalContext>
      </SessionFeedContext>,
    );
    return { host, onOpen, openTerminal };
  }

  it("押すと、ダイアログを閉じてターミナルを開く", () => {
    const { host, onOpen, openTerminal } = entry({});
    act(() => host.querySelector("button")!.click());
    expect(onOpen).toHaveBeenCalledOnce();
    expect(openTerminal).toHaveBeenCalledOnce();
  });

  it.each([
    [{ state: "stopped" }, "再開すると開けます"],
    [{ online: false }, "オンラインになると開けます"],
  ])("開けない理由があるときは、ボタンの代わりに理由を出す（%o）", (at, says) => {
    const { host } = entry(at);
    expect(host.querySelector("button")).toBeNull();
    expect(host.textContent).toContain(says);
  });

  it("ターミナルを開けない会話とトグルが Off の間は、何も出さない", () => {
    expect(entry({ openTerminal: null }).host.textContent).toBe("");
  });
});

describe("ターミナルの知らせ", () => {
  const onReopen = vi.fn();
  const drawn = (part: Partial<ComponentProps<typeof TerminalNotice>>) =>
    render(<TerminalNotice status={{ kind: "open" }} block={null} isLimited={false} machine={null} resume={<button type="button">再開</button>} onReopen={onReopen} {...part} />).host;

  it("使えている間は何も出さない", () => {
    expect(drawn({}).textContent).toBe("");
  });

  it.each([
    ["stopped", "再開すると開けます", "再開"],
    ["disconnected", "PC と接続していません", "PC の設定"],
    ["outdated", "nd ランタイムを更新すると開けます", "更新の手順"],
    ["dropped", "30 秒たっても戻りません", "接続し直す"],
    ["failed", "ターミナルを開けませんでした", "もう一度"],
    ["offline", "オンラインになると開けます", null],
    ["others", "PC のオーナーだけが開けます", null],
  ] as const)("開けない理由 %s に、次にすることを多くて 1 つ添える", (block, says, next) => {
    const host = drawn({ status: { kind: "blocked", block }, block });
    expect(host.textContent).toContain(says);
    const actions = [...host.querySelectorAll("button, a")].map((one) => one.textContent);
    expect(actions).toEqual(next === null ? [] : [expect.stringContaining(next)]);
  });

  it.each([
    [{ reason: "exited", code: 130 }, "シェルが終わりました（終了コード 130）"],
    [{ reason: null, code: null }, "シェルが終わりました"],
    [{ reason: "expired", code: null }, "15 分接続できなかったので、シェルを終えました"],
    [{ reason: "taken", code: null }, "別の接続がこのターミナルを開いた"],
  ] as const)("終わった理由 %o を出し、新しいシェルを開ける", (ended, says) => {
    onReopen.mockClear();
    // 終わった後は、オフラインなどの理由より、終わったことを出す
    const host = drawn({ status: { kind: "ended", ...ended }, block: "offline" });
    expect(host.textContent).toContain(says);
    click(buttonNamed(host, "新しいシェルを開く"));
    expect(onReopen).toHaveBeenCalledOnce();
  });
});

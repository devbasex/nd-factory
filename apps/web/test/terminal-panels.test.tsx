import { TERMINALS_PER_SESSION } from "@nd-factory/contracts/rows/local/session-terminals";
import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { forgetSessionFiles, sessionFilesOf } from "../src/screens/local/editor-connection.ts";
import { type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { TerminalNotice } from "../src/screens/local/terminal-notice.tsx";
import { closeTerminalPanel, openTerminalPanel, useTerminalPanels } from "../src/screens/local/terminal-panels.ts";
import type { FrameSessions } from "../src/ui/frame/frame-chat.tsx";
import { useOpenTerminal } from "../src/ui/frame/frame-terminals.tsx";
import type { SessionIds } from "../src/ui/panels.ts";
import { capacityTextOf, capacityWords, refusedAtLimit } from "./support/capacity.ts";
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

describe("ターミナルの知らせ", () => {
  const onReopen = vi.fn();
  const drawn = (part: Partial<ComponentProps<typeof TerminalNotice>>) =>
    render(<TerminalNotice status={{ kind: "open" }} block={null} isLimited={false} machine={null} projectId="prj_a" resume={<button type="button">再開</button>} onReopen={onReopen} {...part} />).host;

  it("使えている間は何も出さない", () => {
    expect(drawn({}).textContent).toBe("");
  });

  it.each([
    ["stopped", "再開すると開けます", ["再開"]],
    ["disconnected", "PC と接続していません", ["PC の設定"]],
    ["outdated", "nd ランタイムを更新すると開けます", ["更新の手順", "もう一度"]],
    ["unregistered", "登録していないリポジトリ", ["もう一度"]],
    ["dropped", "30 秒たっても戻りません", ["接続し直す"]],
    ["failed", "ターミナルを開けませんでした", ["もう一度"]],
    ["offline", "オンラインになると開けます", []],
    ["others", "PC のオーナーだけが開けます", []],
  ] as const)("開けない理由 %s に、次にすることを添え、自動で開き直さないものには「もう一度」も出す", (block, says, next) => {
    const host = drawn({ status: { kind: "blocked", block }, block });
    expect(host.textContent).toContain(says);
    const actions = [...host.querySelectorAll("button, a")].map((one) => one.textContent);
    expect(actions).toEqual(next.map((one) => expect.stringContaining(one)));
  });

  it("数の上限で断られ、API が値を返したら、理由の文と一緒に今の値・上限・減らし方を出す。返さなければ理由の文だけを出す", () => {
    const { capacity } = refusedAtLimit("terminal_limit", 8, 8);
    const told = drawn({ status: { kind: "blocked", block: "limit", capacity }, block: "limit" });
    expect(told.textContent).toContain("ターミナルは 8 つまでです");
    expect(capacityTextOf(told)).toBe(capacityWords(capacity));
    const bare = drawn({ status: { kind: "blocked", block: "limit" }, block: "limit" });
    expect(bare.textContent).toContain("ターミナルは 8 つまでです");
    expect(capacityTextOf(bare)).toBeUndefined();
    // 断られた後に PC との接続が切れたら、接続の理由だけを出す
    expect(capacityTextOf(drawn({ status: { kind: "blocked", block: "limit", capacity }, block: "disconnected" }))).toBeUndefined();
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

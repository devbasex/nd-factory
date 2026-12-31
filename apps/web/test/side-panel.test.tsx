// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { DockPanelsContext } from "../src/screens/frame/panel-hosts.tsx";
import { keptPanelWidth, PANEL_WIDTH_KEY } from "../src/screens/local/panel-width.ts";
import { type PanelKind, panelTabs, SidePanel, withSeenPanel } from "../src/screens/local/side-panel.tsx";
import { click, render, unmountAll } from "./support/render.tsx";

afterEach(() => {
  unmountAll();
  window.localStorage.clear();
});

function Panel({ kind, onTab = () => {} }: { kind: PanelKind; onTab?: (search: string) => void }) {
  const search = `?panel=${kind}`;
  return (
    <SidePanel key={kind} kind={kind} stay tabs={panelTabs(search, search)} onTab={onTab} onClose={() => {}}>
      中身
    </SidePanel>
  );
}
const press = (target: HTMLElement, key: string) => act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

// 配置の初めの幅に使うことは、e2e/side-panel.spec.ts が見る
describe("前に覚えた進捗の幅", () => {
  it.each([
    ['{"progress":440,"material":600}', 440],
    ['{"progress":1}', 280],
  ])("%s は、下限に収めて %i px と読む", (value, width) => {
    window.localStorage.setItem(PANEL_WIDTH_KEY, value);
    expect(keptPanelWidth()).toBe(width);
  });

  it.each([null, "{", "null", '{"progress":"1"}', '{"progress":1e999}'])("無い値と壊れた値（%s）は、既定の幅にする", (value) => {
    if (value !== null) window.localStorage.setItem(PANEL_WIDTH_KEY, value);
    expect(keptPanelWidth()).toBe(360);
  });
});

it("前に見ていた資料を、ほかの値を残して開く。見ていたものが無ければ進捗を開く", () => {
  expect(withSeenPanel("?a=1", "?panel=question&id=x&tab=evidence&ev=0&b=2")).toBe("?a=1&panel=question&id=x&tab=evidence&ev=0");
  expect(withSeenPanel("", "")).toBe("?panel=queue");
});

describe("見出しのタブ（#1149）", () => {
  it("中身を開いていなければ、進捗のタブだけを出す", () => {
    expect(panelTabs("?a=1&panel=queue", "")).toEqual([{ kind: "queue", search: "?a=1&panel=queue" }]);
  });

  it("開いていた資料の値を保ち、進捗のタブと資料のタブで行き来できる", () => {
    const approval = "?a=1&panel=approval&id=apr_1";
    const tabs = panelTabs(approval, approval);
    expect(tabs).toEqual([
      { kind: "queue", search: "?a=1&panel=queue" },
      { kind: "approval", search: approval },
    ]);
    // 進捗へ移った後も、資料のタブは同じ資料を指す
    expect(panelTabs(tabs[0]!.search, approval)[1]).toEqual({ kind: "approval", search: approval });
  });

  it.each([
    ["question", "?panel=question&id=ask_1&tab=evidence&ev=2"],
    ["run", "?panel=run&repo=api&issue=34"],
  ] as const)("%s の資料も、値を保って戻れる", (kind, content) => {
    expect(panelTabs("?panel=queue", content)).toEqual([
      { kind: "queue", search: "?panel=queue" },
      { kind, search: content },
    ]);
  });

  it("選んでいるタブを読み上げに伝え、ほかのタブを押すとその値へ移る", () => {
    const moved: string[] = [];
    const { host } = render(<Panel kind="approval" onTab={(search) => moved.push(search)} />);
    const list = host.querySelector('[role="tablist"]')!;
    const tabs = [...list.querySelectorAll('[role="tab"]')];
    expect(tabs.map((tab) => [tab.textContent, tab.getAttribute("aria-selected")])).toEqual([
      ["進捗", "false"],
      ["承認資料", "true"],
    ]);
    click(tabs[1]);
    click(tabs[0]);
    expect(moved).toEqual(["?panel=queue"]);
  });

  it("左右の矢印で隣（端では反対の端）へ、Home・End で端のタブへ移り、選んでいるタブとほかのキーでは移らない", () => {
    const movesOf = (kind: PanelKind, key: string) => {
      const moved: string[] = [];
      const { host } = render(<Panel kind={kind} onTab={(search) => moved.push(search)} />);
      press(host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!, key);
      unmountAll();
      return moved;
    };
    const keys = ["ArrowLeft", "ArrowRight", "Home", "End", "Enter"];
    // 承認資料を開いた形は、進捗と承認資料の 2 つのタブで、承認資料を選んでいる。進捗だけなら移る先が無い
    expect(keys.map((key) => movesOf("approval", key))).toEqual([["?panel=queue"], ["?panel=queue"], ["?panel=queue"], [], []]);
    expect(keys.map((key) => movesOf("queue", key))).toEqual([[], [], [], [], []]);
  });

  it("選んでいるタブだけを Tab キーで選べ、中身の欄と結ぶ", () => {
    const { host } = render(<Panel kind="approval" />);
    const names = ["id", "tabindex", "aria-controls", "data-panel-tab"];
    expect([...host.querySelectorAll('[role="tab"]')].map((tab) => names.map((name) => tab.getAttribute(name)))).toEqual([
      ["side-panel-tab-queue", "-1", null, "queue"],
      ["side-panel-tab-approval", "0", "side-panel-body", "approval"],
    ]);
    expect(host.querySelector('[role="tabpanel"]')?.getAttribute("aria-labelledby")).toBe("side-panel-tab-approval");
  });
});

// 現状固定: 見出しに並ぶものと、描く先
describe("パネルの見出し", () => {
  type Over = Partial<ComponentProps<typeof SidePanel>>;
  const docked = document.createElement("div");
  const panelOf = ({ kind = "queue", tabs = panelTabs(`?panel=${kind}`, `?panel=${kind}`), ...over }: Over) => {
    const { host } = render(
      <DockPanelsContext value={{ hosts: { dock: () => docked } } as never}>
        <SidePanel kind={kind} stay tabs={tabs} onTab={() => {}} onClose={() => {}} {...over}>
          中身
        </SidePanel>
      </DockPanelsContext>,
    );
    return (over.dock == null ? host : docked).querySelector("aside")!;
  };
  /** 見出しに並ぶものを、出る順に短く書く */
  const headOf = (panel: Element) => {
    const head = panel.querySelector("header")!;
    const names = [...head.children].map((one) => (one.matches('[role="tablist"]') ? "タブ" : one.matches('[data-control="back"]') ? "一覧へ" : one.textContent));
    return { hidden: head.hidden, names };
  };

  it.each<[string, Over, ReturnType<typeof headOf>]>([
    ["会話を覆う", {}, { hidden: false, names: ["タブ", "閉じる"] }],
    ["開く前のページへ戻る", { goesBack: true }, { hidden: false, names: ["タブ", "戻る"] }],
    ["資料を開いた", { kind: "approval" }, { hidden: false, names: ["一覧へ", "タブ", "閉じる"] }],
    ["題のある", { kind: "editor", title: <b>題</b> }, { hidden: false, names: ["戻る", "題"] }],
    ["パネルの配置で、タブが 1 つの", { dock: "progress" }, { hidden: true, names: [] }],
    ["パネルの配置で、タブが 2 つの", { dock: "progress", kind: "approval" }, { hidden: false, names: ["タブ"] }],
    ["パネルの配置で、題のある", { dock: "progress", kind: "approval", title: <b>題</b> }, { hidden: false, names: ["題"] }],
  ])("%sパネル", (_name, over, head) => {
    expect(headOf(panelOf(over))).toEqual(head);
  });

  it("中身の欄は、タブがあるときだけタブと結び、ID は描くパネルごとに分ける", () => {
    const bodyOf = (over: Over) => {
      const panel = panelOf(over);
      const body = panel.querySelector(".nd-panel-body")!;
      return [panel.id, body.id, body.getAttribute("role")];
    };
    expect(bodyOf({})).toEqual(["side-panel", "side-panel-body", "tabpanel"]);
    expect(bodyOf({ dock: "progress" })).toEqual(["side-panel-progress", "side-panel-progress-body", null]);
  });

  it("見出しの上の行は、見出しより先に出す", () => {
    expect(panelOf({ heading: <p>どのセッションか</p> }).firstElementChild?.textContent).toBe("どのセッションか");
  });
});

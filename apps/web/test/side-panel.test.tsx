// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PANEL_WIDTH_KEY, usePanelWidth } from "../src/screens/local/panel-width.ts";
import { type PanelKind, panelTabs, SidePanel, withSeenPanel } from "../src/screens/local/side-panel.tsx";
import { click, render, unmountAll } from "./support/render.tsx";

// 補助パネルの幅（docs/nd-factory/detail/web-screens.md の「補助パネル」）。並べ方と、会話の欄の下限は e2e/side-panel.spec.ts が見る

const DEFAULT = 360;
const widthVar = () => document.documentElement.style.getPropertyValue("--nd-panel-width");

beforeEach(() => {
  // CSS の代わりに、下限と上限を置き、渡した幅で描いたことにする
  const style = document.createElement("style");
  style.textContent = ".nd-panel { min-width: 280px; max-width: 600px; }";
  document.head.append(style);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ width: Math.min(600, Number.parseFloat(widthVar()) || DEFAULT) }) as DOMRect);
});
afterEach(() => {
  unmountAll();
  document.head.replaceChildren();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

function Panel({ kind, onTab = () => {} }: { kind: PanelKind; onTab?: (search: string) => void }) {
  const width = usePanelWidth();
  const search = `?panel=${kind}`;
  return (
    <SidePanel key={kind} kind={kind} stay width={width(kind)} tabs={panelTabs(search, search)} onTab={onTab} onClose={() => {}}>
      中身
    </SidePanel>
  );
}
const open = (kind: PanelKind) => {
  unmountAll();
  return render(<Panel kind={kind} />).host.querySelector<HTMLElement>('[role="separator"]')!;
};
const press = (target: HTMLElement, key: string) => act(() => void target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

describe("補助パネルの幅", () => {
  it("左の矢印で広がり、右で狭まり、Home・End で下限と上限、ダブルクリックで既定に戻る", () => {
    const divider = open("queue");
    const after = (key: string) => {
      press(divider, key);
      return widthVar();
    };
    expect([after("ArrowLeft"), after("ArrowRight"), after("Home"), after("ArrowRight"), after("End"), after("ArrowRight")]).toEqual(["376px", "360px", "280px", "280px", "600px", "584px"]);
    act(() => void divider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(widthVar()).toBe("");
  });

  it("読み上げに、名前・向き・下限・上限・描いている幅を伝える", () => {
    window.localStorage.setItem(PANEL_WIDTH_KEY, JSON.stringify({ progress: 9999 }));
    const divider = open("run");
    const names = ["aria-label", "aria-orientation", "aria-controls", "aria-valuemin", "aria-valuemax", "aria-valuenow", "aria-valuetext", "tabindex"];
    expect(names.map((name) => divider.getAttribute(name))).toEqual(["補助パネルの幅", "vertical", "side-panel", "280", "600", "600", "600 px", "0"]);
    expect(document.getElementById("side-panel")).not.toBeNull();
  });

  it("進捗と実行の詳細の幅と、承認資料と判断資料の幅を、別々に覚える", () => {
    press(open("queue"), "ArrowLeft");
    const widths = () => (["queue", "run", "approval", "question"] as const).map((kind) => (open(kind), widthVar()));
    expect(widths()).toEqual(["376px", "376px", "", ""]);
    press(open("approval"), "End");
    expect(widths()).toEqual(["376px", "376px", "600px", "600px"]);
  });

  it.each(["{", "null", '{"progress":"1"}', '{"progress":1e999}'])("壊れた値 %s は、既定の幅にする", (value) => {
    window.localStorage.setItem(PANEL_WIDTH_KEY, value);
    open("queue");
    expect(widthVar()).toBe("");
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

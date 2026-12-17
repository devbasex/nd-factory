// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PANEL_WIDTH_KEY, usePanelWidth } from "../src/screens/local/panel-width.ts";
import { type PanelKind, SidePanel, withSeenPanel } from "../src/screens/local/side-panel.tsx";
import { render, unmountAll } from "./support/render.tsx";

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

function Panel({ kind }: { kind: PanelKind }) {
  const width = usePanelWidth();
  return (
    <SidePanel key={kind} kind={kind} stay width={width(kind)} onClose={() => {}}>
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

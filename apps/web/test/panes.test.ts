// @vitest-environment jsdom
import { createDockview, type DockviewApi } from "dockview-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropPosition, fitPanes, moveToPane, openPane, paneAt, paneOf, sizesOf } from "../src/screens/frame/panes.ts";
import type { LayoutForm, PaneId } from "../src/ui/panels.ts";

// 4 つのペインを本物の Dockview に置き、出来た並びと大きさを見る（docs/nd-factory/panel-layout.md の「ペインとパネル」「大きさ」）
let api: DockviewApi;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const element = document.createElement("div");
  document.body.append(element);
  api = createDockview(element, { createComponent: () => ({ element: document.createElement("div"), init: () => {} }) });
  // 1024 px の窓からアクティビティバーを除いた幅
  api.layout(976, 700);
});
afterEach(() => {
  api.dispose();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

const open = (pane: PaneId, id: string, form: LayoutForm = "desktop") => api.addPanel({ id, component: id, position: { referenceGroup: openPane(api, pane, form) } });
/** ペインの並びの木。branch は子の配列、leaf は名前 */
type Tree = string | Tree[];
type Node = { type: string; data: unknown };
const treeOf = (node: Node): Tree => (node.type === "leaf" ? (node.data as { id: string }).id : (node.data as Node[]).map(treeOf));
const tree = () => treeOf(api.toJSON().grid.root);
const WANTED = { side: 270, sub: 360, terminal: undefined };

describe("ペインを出す", () => {
  it.each([
    ["side", "main", "terminal", "sub"],
    ["sub", "terminal", "side", "main"],
    ["terminal", "sub", "main", "side"],
  ] as const)("どの順に出しても（%s・%s・%s・%s）、サブペインは右に上から下まで、ターミナルペインはメインペインの下だけに出る", (...order) => {
    for (const pane of order) open(pane, `in-${pane}`);
    expect(tree()).toEqual(["side", ["main", "terminal"], "sub"]);
  });

  it("最後のパネルを動かすとペインが消え、戻すと同じ所に出る", () => {
    for (const pane of ["side", "main", "sub"] as const) open(pane, `in-${pane}`);
    moveToPane(api, [api.getPanel("in-sub")!], "terminal");
    expect(tree()).toEqual(["side", ["main", "terminal"]]);
    moveToPane(api, [api.getPanel("in-main")!], "sub");
    expect(paneOf(api, "main")).toBeUndefined();
    moveToPane(api, [api.getPanel("in-sub")!], "main");
    expect(tree()).toEqual(["side", "main", "sub"]);
  });

  it("2 列の形では、サイドバーのほかはどれも 1 つのペインに足す", () => {
    for (const pane of ["side", "main", "sub", "terminal"] as const) open(pane, `in-${pane}`, "tablet");
    expect(tree()).toEqual(["side", "main"]);
  });
});

describe("ペインの大きさ", () => {
  it("1024 px では、サブペインから縮めて下限の幅で並べ、はみ出さない", () => {
    for (const pane of ["side", "main", "sub", "terminal"] as const) open(pane, `in-${pane}`);
    fitPanes(api, WANTED);
    expect((["side", "main", "sub"] as const).map((id) => paneOf(api, id)!.width)).toEqual([232, 464, 280]);
    // ターミナルペインの初めの高さは、中央の 35%
    expect(sizesOf(api)).toEqual({ sub: 280, terminal: 245 });
  });

  it("広ければ覚えた大きさへ戻し、残りをメインペインにする", () => {
    api.layout(1872, 700);
    for (const pane of ["side", "main", "sub", "terminal"] as const) open(pane, `in-${pane}`);
    fitPanes(api, { side: 300, sub: 420, terminal: 150 });
    expect((["side", "main", "sub"] as const).map((id) => paneOf(api, id)!.width)).toEqual([300, 1152, 420]);
    expect(paneOf(api, "terminal")!.height).toBe(150);
  });

  it("隣が無く、場所を埋めているペインの大きさは覚えない", () => {
    open("side", "in-side");
    open("sub", "in-sub");
    fitPanes(api, WANTED);
    expect(paneOf(api, "sub")!.width).toBe(706);
    expect(sizesOf(api)).toEqual({});
  });
});

describe("落とす位置", () => {
  const at = (x: number, y: number) => ({ x, y, width: 400, height: 400 });

  it("出ていないペインの側の端から 25% の範囲だけを、そのペインへの行き先にする", () => {
    open("main", "in-main");
    expect([dropPosition(api, "main", at(301, 200)), dropPosition(api, "main", at(299, 200))]).toEqual(["right", "center"]);
    expect([dropPosition(api, "main", at(200, 301)), dropPosition(api, "main", at(200, 299))]).toEqual(["bottom", "center"]);
    // 右下の角では、近い方の端にする
    expect([dropPosition(api, "main", at(390, 350)), dropPosition(api, "main", at(350, 390))]).toEqual(["right", "bottom"]);
    expect([paneAt("main", "right"), paneAt("main", "bottom"), paneAt("main", "center")]).toEqual(["sub", "terminal", "main"]);
    // 何も出ない側の端は、そのペインのタブ
    expect([dropPosition(api, "main", at(5, 200)), dropPosition(api, "main", at(200, 5))]).toEqual(["center", "center"]);
  });

  it("4 つとも出ていれば、どの端でもそのペインのタブにする", () => {
    for (const pane of ["side", "main", "sub", "terminal"] as const) open(pane, `in-${pane}`);
    for (const pane of ["main", "sub", "terminal"] as const) {
      for (const [x, y] of [[5, 200], [395, 200], [200, 5], [200, 395]] as const) expect(dropPosition(api, pane, at(x, y))).toBe("center");
    }
  });

  it("メインペインが空なら、ほかのペインのメインペインの側の端で出す", () => {
    open("sub", "in-sub");
    open("terminal", "in-terminal");
    expect([dropPosition(api, "sub", at(5, 200)), dropPosition(api, "terminal", at(200, 5))]).toEqual(["left", "top"]);
    expect([paneAt("sub", "left"), paneAt("terminal", "top")]).toEqual(["main", "main"]);
  });
});

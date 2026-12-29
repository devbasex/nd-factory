// @vitest-environment jsdom
import { createDockview, type DockviewApi } from "dockview-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dropPosition, fitPanes, moveToPane, openPane, paneAt, paneOf, reshape, sizesOf, terminalBox, wideAt } from "../src/screens/frame/panes.ts";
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

const open = (pane: PaneId, id: string, { form = "desktop", wide = false }: { form?: LayoutForm; wide?: boolean } = {}) => api.addPanel({ id, component: id, position: { referenceGroup: openPane(api, pane, form, wide) } });
const move = (id: string, pane: PaneId, wide = false) => moveToPane([api.getPanel(id)!], openPane(api, pane, "desktop", wide));
/** ペインの並びの木。branch は子の配列、leaf は名前 */
type Tree = string | Tree[];
type Node = { type: string; data: unknown };
const treeOf = (node: Node): Tree => (node.type === "leaf" ? (node.data as { id: string }).id : (node.data as Node[]).map(treeOf));
const tree = () => treeOf(api.toJSON().grid.root);
const WANTED = { side: 270, sub: 360, terminal: undefined, wide: false };
const ALL = ["side", "main", "sub", "terminal"] as const;
const ORDERS = [
  ["side", "main", "terminal", "sub"],
  ["sub", "terminal", "side", "main"],
  ["terminal", "sub", "main", "side"],
  ["main", "sub", "side", "terminal"],
] as const;

describe("ペインを出す", () => {
  it.each(ORDERS)("どの順に出しても（%s・%s・%s・%s）、サブペインは右に上から下まで、ターミナルペインはメインペインの下だけに出る", (...order) => {
    for (const pane of order) open(pane, `in-${pane}`);
    expect(tree()).toEqual(["side", ["main", "terminal"], "sub"]);
  });

  it("最後のパネルを動かすとペインが消え、戻すと同じ所に出る", () => {
    for (const pane of ["side", "main", "sub"] as const) open(pane, `in-${pane}`);
    move("in-sub", "terminal");
    expect(tree()).toEqual(["side", ["main", "terminal"]]);
    move("in-main", "sub");
    expect(paneOf(api, "main")).toBeUndefined();
    move("in-sub", "main");
    expect(tree()).toEqual(["side", "main", "sub"]);
  });

  it.each(ORDERS)("広げた形では、どの順に出しても（%s・%s・%s・%s）、ターミナルペインが、横に並べたメインペインとサブペインの下に出る", (...order) => {
    for (const pane of order) open(pane, `in-${pane}`, { wide: true });
    expect(tree()).toEqual(["side", [["main", "sub"], "terminal"]]);
  });

  it("広げた形でメインペインかサブペインが空なら、残った方が上の段の幅いっぱいに広がり、開き直すと同じ所に戻る", () => {
    for (const pane of ALL) open(pane, `in-${pane}`, { wide: true });
    for (const [gone, left] of [["sub", "main"], ["main", "sub"]] as const) {
      api.removePanel(api.getPanel(`in-${gone}`)!);
      fitPanes(api, { ...WANTED, wide: true });
      expect(tree()).toEqual(["side", [left, "terminal"]]);
      expect([paneOf(api, left)!.width, paneOf(api, "terminal")!.width]).toEqual([706, 706]);
      open(gone, `in-${gone}`, { wide: true });
      expect(tree()).toEqual(["side", [["main", "sub"], "terminal"]]);
    }
  });

  it("2 列の形では、広げた形を選んでいても、サイドバーのほかはどれも 1 つのペインに足す", () => {
    for (const pane of ["side", "main", "sub", "terminal"] as const) open(pane, `in-${pane}`, { form: "tablet", wide: true });
    expect(tree()).toEqual(["side", "main"]);
  });
});

describe("ターミナルペインの形", () => {
  const NARROW_TREE = ["side", ["main", "terminal"], "sub"];
  const WIDE_TREE = ["side", [["main", "sub"], "terminal"]];

  it("広げて戻しても、ペインもパネルも作り直さず、フォーカスのあるパネルも変えない", () => {
    for (const pane of ALL) open(pane, `in-${pane}`);
    api.getPanel("in-main")!.api.setActive();
    const [groups, elements] = [new Set(api.groups), ALL.map((pane) => paneOf(api, pane)!.element)];
    const removed = vi.fn();
    api.onDidRemovePanel(removed);
    for (const [wide, expected] of [[true, WIDE_TREE], [false, NARROW_TREE], [true, WIDE_TREE]] as const) {
      reshape(api, wide);
      expect(tree()).toEqual(expected);
    }
    expect(new Set(api.groups)).toEqual(groups);
    expect(ALL.map((pane) => paneOf(api, pane)!.element)).toEqual(elements);
    expect(removed).not.toHaveBeenCalled();
    expect(api.activePanel?.id).toBe("in-main");
  });

  it("サイドバーを畳んでいても、メインペインが空でも替えられ、サイドバーは左端に戻る", () => {
    for (const pane of ALL) open(pane, `in-${pane}`);
    api.removePanel(api.getPanel("in-side")!);
    reshape(api, true);
    open("side", "in-side", { wide: true });
    expect(tree()).toEqual(WIDE_TREE);
    api.removePanel(api.getPanel("in-main")!);
    reshape(api, false);
    expect(tree()).toEqual(["side", "terminal", "sub"]);
    reshape(api, true);
    expect(tree()).toEqual(["side", ["sub", "terminal"]]);
  });

  it("1024 px で広げても、どのペインも下限の大きさを割らず、ターミナルペインがサイドバーの右から右端まで出る", () => {
    for (const pane of ALL) open(pane, `in-${pane}`, { wide: true });
    fitPanes(api, { ...WANTED, wide: true, terminal: 2000 });
    expect(ALL.map((id) => paneOf(api, id)!.width)).toEqual([232, 464, 280, 744]);
    expect([paneOf(api, "main")!.height, paneOf(api, "sub")!.height, paneOf(api, "terminal")!.height]).toEqual([120, 120, 580]);
  });
});

describe("落とした後のターミナルペインの枠", () => {
  // 落とすパネルを動かして形を替え、枠の大きさと、出来たターミナルペインの大きさを比べる
  it.each([
    ["ターミナル", "in-terminal", true],
    ["ターミナル", "in-terminal", false],
    ["サブペインに 1 つだけのタブ", "in-sub", true],
    ["サブペインに 1 つだけのタブ", "in-sub", false],
    ["メインペインに 1 つだけのタブ", "in-main", true],
    ["メインペインに 1 つだけのタブ", "in-main", false],
  ] as const)("%s（%s）を、広げた形 = %s になる端へ落とすときの枠は、落とした後のターミナルペインと同じ位置と大きさになる", (_name, id, wide) => {
    for (const pane of ALL) open(pane, `in-${pane}`, { wide: !wide });
    const wanted = { ...WANTED, wide };
    const box = terminalBox(api, wanted, [api.getPanel(id)!]);
    reshape(api, wide);
    move(id, "terminal", wide);
    fitPanes(api, wanted);
    const { width, height } = paneOf(api, "terminal")!;
    const side = paneOf(api, "side")!.width;
    expect(box).toEqual({ left: side, top: 700 - height, width, height });
  });

  it("ターミナルペインが出ていなくても、覚えた高さで示す", () => {
    for (const pane of ["side", "main", "sub"] as const) open(pane, `in-${pane}`);
    open("main", "extra");
    const boxOf = (wide: boolean) => terminalBox(api, { side: 232, sub: 280, terminal: 200, wide }, [api.getPanel("extra")!]);
    expect(boxOf(true)).toEqual({ left: 232, top: 500, width: 744, height: 200 });
    expect(boxOf(false)).toEqual({ left: 232, top: 500, width: 464, height: 200 });
  });
});

describe("ペインの大きさ", () => {
  it("1024 px では、サブペインから縮めて下限の幅で並べ、はみ出さない", () => {
    for (const pane of ["side", "main", "sub", "terminal"] as const) open(pane, `in-${pane}`);
    fitPanes(api, WANTED);
    expect((["side", "main", "sub"] as const).map((id) => paneOf(api, id)!.width)).toEqual([232, 464, 280]);
    // ターミナルペインの初めの高さは、中央の 35%
    expect(sizesOf(api, false)).toEqual({ sub: 280, terminal: 245 });
  });

  it("広ければ覚えた大きさへ戻し、残りをメインペインにする", () => {
    api.layout(1872, 700);
    for (const pane of ["side", "main", "sub", "terminal"] as const) open(pane, `in-${pane}`);
    fitPanes(api, { side: 300, sub: 420, terminal: 150, wide: false });
    expect((["side", "main", "sub"] as const).map((id) => paneOf(api, id)!.width)).toEqual([300, 1152, 420]);
    expect(paneOf(api, "terminal")!.height).toBe(150);
  });

  it("隣が無く、場所を埋めているペインの大きさは覚えない", () => {
    open("side", "in-side");
    open("sub", "in-sub");
    fitPanes(api, WANTED);
    expect(paneOf(api, "sub")!.width).toBe(706);
    expect(sizesOf(api, false)).toEqual({});
  });

  it("広げた形では、上の段を埋めているサブペインの幅は覚えず、ターミナルペインの高さは覚える", () => {
    for (const pane of ["side", "sub", "terminal"] as const) open(pane, `in-${pane}`, { wide: true });
    fitPanes(api, { ...WANTED, wide: true, terminal: 210 });
    expect(sizesOf(api, true)).toEqual({ terminal: 210 });
    open("main", "in-main", { wide: true });
    fitPanes(api, { ...WANTED, wide: true, terminal: 210 });
    expect(sizesOf(api, true)).toEqual({ sub: 280, terminal: 210 });
  });
});

describe("落とす位置", () => {
  const at = (id: PaneId, x: number, y: number, wide = false) => dropPosition(api, id, { x, y, width: 400, height: 400 }, wide);

  it("隣のペインに入る端から 25% の範囲だけを、そのペインへの行き先にする", () => {
    open("main", "in-main");
    expect([at("main", 301, 200), at("main", 299, 200)]).toEqual(["right", "center"]);
    expect([at("main", 200, 301), at("main", 200, 299)]).toEqual(["bottom", "center"]);
    // 右下の角では、近い方の端にする
    expect([at("main", 390, 350), at("main", 350, 390)]).toEqual(["right", "bottom"]);
    expect([paneAt("main", "right"), paneAt("main", "bottom"), paneAt("main", "center")]).toEqual(["sub", "terminal", "main"]);
    // 何も出ない側の端は、そのペインのタブ
    expect([at("main", 5, 200), at("main", 200, 5)]).toEqual(["center", "center"]);
  });

  it.each([false, true])("4 つとも出ていれば（広げた形 = %s）、メインペインとサブペインの下の端だけがターミナルペインに入り、ほかの端はそのペインのタブにする", (wide) => {
    for (const pane of ALL) open(pane, `in-${pane}`, { wide });
    for (const pane of ["main", "sub", "terminal"] as const) {
      for (const [x, y] of [[5, 200], [395, 200], [200, 5], [200, 299]] as const) expect(at(pane, x, y, wide)).toBe("center");
    }
    expect([at("main", 200, 301, wide), at("sub", 200, 301, wide), at("terminal", 200, 395, wide)]).toEqual(["bottom", "bottom", "center"]);
    expect([paneAt("main", "bottom"), paneAt("sub", "bottom")]).toEqual(["terminal", "terminal"]);
  });

  it("サブペインの下の端は広げた形に、メインペインの下の端はメインペインの下だけの形にし、ほかでは形を替えない", () => {
    expect([wideAt("sub", "bottom"), wideAt("main", "bottom")]).toEqual([true, false]);
    expect([wideAt("terminal", "center"), wideAt("terminal", "top"), wideAt("main", "center"), wideAt("main", "right"), wideAt("sub", "left")]).toEqual(Array(5).fill(undefined));
  });

  it("メインペインが空なら、ほかのペインのメインペインの側の端で出す", () => {
    open("sub", "in-sub");
    open("terminal", "in-terminal");
    expect([at("sub", 5, 200), at("terminal", 200, 5)]).toEqual(["left", "top"]);
    expect([paneAt("sub", "left"), paneAt("terminal", "top")]).toEqual(["main", "main"]);
    // 広げた形では、ターミナルペインの上はサブペインなので、サブペインの左だけで出す
    expect([at("sub", 5, 200, true), at("terminal", 200, 5, true)]).toEqual(["left", "center"]);
  });

  it("サブペインが空なら、広げた形ではメインペインの右の端だけで出し、ターミナルペインの右の端では出さない", () => {
    for (const pane of ["main", "terminal"] as const) open(pane, `in-${pane}`);
    expect([at("main", 395, 200), at("terminal", 395, 200)]).toEqual(["right", "right"]);
    expect([at("main", 395, 200, true), at("terminal", 395, 200, true)]).toEqual(["right", "center"]);
  });
});

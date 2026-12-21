// @vitest-environment jsdom
import { createDockview, type DockviewApi } from "dockview-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INITIAL_LAYOUT, PANEL_KINDS, PANEL_WIDTH_DEFAULT } from "../src/ui/panels.ts";
import { SIDE_WIDTH } from "../src/ui/side-width.ts";
import tokens from "../src/ui/tokens.json" with { type: "json" };

// 初めの配置を本物の Dockview に置き、出来た並びを見る（docs/nd-factory/panel-layout.md の「初めの配置」）
let api: DockviewApi | null = null;
// jsdom は大きさを測らないので、Dockview が見張る ResizeObserver は何も知らせない作り物で足りる
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  api?.dispose();
  api = null;
  document.body.replaceChildren();
});

function placeInitialLayout(): DockviewApi {
  const element = document.createElement("div");
  document.body.append(element);
  api = createDockview(element, { createComponent: () => ({ element: document.createElement("div"), init: () => {} }) });
  for (const panel of INITIAL_LAYOUT) api.addPanel(panel);
  return api;
}

// 組の左から右への並び。初めの配置は横の 1 段なので、根の子の順がそのまま左から右になる
function groupsLeftToRight(dockview: DockviewApi): string[][] {
  const root = dockview.toJSON().grid.root;
  expect(root.type).toBe("branch");
  return (root.data as { type: string; data: { views: string[] } }[]).map((node) => {
    expect(node.type).toBe("leaf");
    return node.data.views;
  });
}

describe("初めの配置", () => {
  it("左から、セッション・会話・補助パネルの 3 つの組を 1 つずつ並べる", () => {
    const dockview = placeInitialLayout();
    expect(groupsLeftToRight(dockview)).toEqual([["session"], ["chat"], ["side"]]);
  });

  it("左のセッションと右の補助パネルは、今の既定の幅で始める", () => {
    const sizes = INITIAL_LAYOUT.map(({ id, initialWidth }) => [id, initialWidth]);
    expect(sizes).toEqual([["chat", undefined], ["session", SIDE_WIDTH.default], ["side", PANEL_WIDTH_DEFAULT]]);
    expect(tokens.size.panel.$value).toBe(`${PANEL_WIDTH_DEFAULT}px`);
  });

  it("置くパネルは、どれもパネルの種類の表にある", () => {
    for (const panel of INITIAL_LAYOUT) expect(PANEL_KINDS).toHaveProperty(panel.component);
  });
});

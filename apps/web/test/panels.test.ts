// @vitest-environment jsdom
import { createDockview, type DockviewApi } from "dockview-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHAT_MIN_WIDTH, chatPanelId, initialLayout, isPanelKind, isPanelOf, isSideKind, type LayoutForm, minWidthOf, PANEL_KINDS, sessionOfPanel, shownSideKind, SIDE_KINDS } from "../src/ui/panels.ts";
import { PANEL_WIDTH, SIDE_WIDTH } from "../src/ui/side-width.ts";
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

function placeInitialLayout(form?: LayoutForm): DockviewApi {
  const element = document.createElement("div");
  document.body.append(element);
  api = createDockview(element, { createComponent: () => ({ element: document.createElement("div"), init: () => {} }) });
  for (const panel of initialLayout(undefined, form)) api.addPanel(panel);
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
  it("左から、サイドバー・会話の組（ページ）・進捗の 3 つの組を 1 つずつ並べる", () => {
    const dockview = placeInitialLayout();
    expect(groupsLeftToRight(dockview)).toEqual([["side"], ["page"], ["progress"]]);
  });

  it("左のサイドバーと右の進捗は、今の既定の幅で始める", () => {
    const sizes = initialLayout().map(({ id, initialWidth }) => [id, initialWidth]);
    expect(sizes).toEqual([["page", undefined], ["side", SIDE_WIDTH.default], ["progress", PANEL_WIDTH.default]]);
    expect(tokens.size.panel.$value).toBe(`${PANEL_WIDTH.default}px`);
  });

  it("覚えたサイドバーと会話の横のパネルの幅を、初めの大きさに引き継ぐ", () => {
    const sizes = initialLayout({ session: 320, dock: 420 }).map(({ id, initialWidth }) => [id, initialWidth]);
    expect(sizes).toEqual([["page", undefined], ["side", 320], ["progress", 420]]);
  });

  it("会話は欄が 400 px（と左右の余白）、進捗は 280 px、サイドバーは今の分割線の下限より狭くしない", () => {
    expect(Object.fromEntries(initialLayout().map(({ id, minimumWidth }) => [id, minimumWidth]))).toEqual({ page: CHAT_MIN_WIDTH + 64, side: SIDE_WIDTH.min, progress: PANEL_WIDTH.min });
    expect([tokens.size.chat.min.$value, tokens.size["panel-min"].$value]).toEqual([`${CHAT_MIN_WIDTH}px`, `${PANEL_WIDTH.min}px`]);
  });

  it("2 列の形では、サイドバーと、進捗を選んでいないタブに持つ会話の組の 2 つだけを並べる", () => {
    const dockview = placeInitialLayout("tablet");
    expect(groupsLeftToRight(dockview)).toEqual([["side"], ["page", "progress"]]);
    expect(dockview.getPanel("page")!.group.activePanel!.id).toBe("page");
    expect(initialLayout({ session: 320, dock: 420 }, "tablet").find(({ id }) => id === "side")!.initialWidth).toBe(320);
  });

  it("2 列の形の下限は、640 px からアクティビティバーを除いた幅に並ぶ", () => {
    const activity = Number.parseInt(tokens.size.activity.$value, 10);
    expect(minWidthOf("side", "tablet") + minWidthOf("chat", "tablet")).toBeLessThanOrEqual(640 - activity);
    expect(minWidthOf("chat", "desktop")).toBe(CHAT_MIN_WIDTH + 64);
  });

  it("設定のパネルは、640〜1023 px でも開ける種類にする", () => {
    expect(PANEL_KINDS.settings.widths).toEqual(["tablet", "desktop"]);
  });

  it("置くパネルは、どれもパネルの種類の表にある", () => {
    for (const panel of initialLayout()) expect(PANEL_KINDS).toHaveProperty(panel.component);
  });
});

describe("サイドバーの中身", () => {
  it("セッション・承認待ち・作業場所・検索の順に並べ、ほかの種類は含めない", () => {
    expect(SIDE_KINDS).toEqual(["session", "approvals", "workspace", "search"]);
    expect([isSideKind("workspace"), isSideKind("chat"), isSideKind("side"), isSideKind("terminal"), isSideKind(null)]).toEqual([true, false, false, false, false]);
  });

  it("どの中身も、別の組へ動かしたパネルとして開ける", () => {
    expect(SIDE_KINDS.filter(isPanelKind)).toEqual(SIDE_KINDS);
  });

  it("選んだ中身を出し、それを別の組へ動かしていれば残りの初めの 1 つを、すべて動かしていれば何も出さない", () => {
    expect(shownSideKind("search", [])).toBe("search");
    expect(shownSideKind("search", ["session"])).toBe("search");
    expect(shownSideKind("search", ["search"])).toBe("session");
    expect(shownSideKind("session", ["session", "approvals", "workspace"])).toBe("search");
    expect(shownSideKind("session", SIDE_KINDS)).toBeNull();
  });
});

describe("チャットのタブの id", () => {
  it("セッションの会話ごとの id にし、id から同じ会話を引く。チャットのタブの id でなければ null", () => {
    const ids = { machine_id: "mch_1", container_id: "dev-0", session_id: "organizer-1" };
    expect(chatPanelId(ids)).toBe("chat:mch_1/dev-0/organizer-1");
    expect(sessionOfPanel(chatPanelId(ids))).toEqual(ids);
    expect(sessionOfPanel("page")).toBeNull();
    expect(sessionOfPanel("chat:mch_1/dev-0")).toBeNull();
  });

  it("チャットのタブは会話を指す id、文書のタブは文書を指す id、ほかの種類は種類と同じ id を正しい id とする", () => {
    expect(isPanelOf("chat", "chat:mch_1/dev-0/organizer-1")).toBe(true);
    expect(isPanelOf("chat", "chat")).toBe(false);
    expect(isPanelOf("page", "page")).toBe(true);
    expect(isPanelOf("documents", "documents")).toBe(true);
    expect(isPanelOf("document", "document:prj_1?doc=doc_1")).toBe(true);
    expect(isPanelOf("document", "document")).toBe(false);
    expect(isPanelOf("progress", "chat:mch_1/dev-0/organizer-1")).toBe(false);
  });
});

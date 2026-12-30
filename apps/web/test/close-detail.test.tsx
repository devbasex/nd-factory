// @vitest-environment jsdom
import { act } from "react";
import { type Location, type NavigateFunction, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { documentUrlOf, urlTextOf } from "../src/screens/documents/document-url.ts";
import { type DockPanels, idsOfPath, useDockPanels } from "../src/screens/frame/dock-places.ts";
import { createPanelDock } from "../src/screens/frame/panel-dock.ts";
import { usePanelHosts } from "../src/screens/frame/panel-hosts.tsx";
import { PanelLayout } from "../src/screens/frame/panel-layout.tsx";
import { type DetailPanelId, detailPanelId, type LayoutForm } from "../src/ui/panels.ts";
import { render, unmountAll } from "./support/render.tsx";

// 承認待ちの詳細を閉じて、依頼でないタブへ移る操作（PanelDock.closeDetail）。パネルの場所は、本物の枠と同じ useDockPanels が覚える

const TALK = "/m/mch_1/c/dev-0/sessions/organizer-1";
const CHAT = "chat:mch_1/dev-0/organizer-1";
const DOC = "/p/prj_1/docs?doc=doc_1";
const DOC_ID = "document:prj_1?doc=doc_1";
const urlOf = (n: number) => `/approvals?item=approval%3Aa${n}`;
const [A1, A2] = [detailPanelId("approval:a1"), detailPanelId("approval:a2")];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => (queueMicrotask(run), 0));
});
afterEach(() => {
  unmountAll();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function open(start: string, form: LayoutForm = "desktop") {
  const dock = createPanelDock();
  let [location, go, panels] = [] as unknown as [Location, NavigateFunction, DockPanels];
  function Layout() {
    const hosts = usePanelHosts();
    location = useLocation();
    go = useNavigate();
    panels = useDockPanels(true);
    const url = documentUrlOf(urlTextOf(location));
    const documentUrl = url === null || url.id === null ? null : { ...url, id: url.id };
    const { talk } = panels.places;
    // 枠と同じく、ページに描くかは URL のルートだけで決める
    const page = documentUrl === null && location.pathname !== "/approvals" && idsOfPath(location.pathname) === null;
    const body = () => <main tabIndex={-1} />;
    return (
      <PanelLayout
        form={form}
        hosts={hosts}
        dock={dock}
        sideOpen
        sideKind="session"
        widths={{ session: 270, dock: 360 }}
        panels={panels}
        session={talk === null ? null : idsOfPath(talk)}
        documentUrl={documentUrl}
        onDocumentClosed={() => {}}
        page={page}
        pageTitle="ホーム"
        bodies={{ chat: body, nameOf: () => null, currentOf: (ids) => ids, linksKnown: true, hasDraft: () => false, document: body, detailTitleOf: () => null }}
        onSideWidth={() => {}}
        routedOpen={{ settings: false, help: false }}
        focus="talk"
        onFocus={() => {}}
        onCloseRouted={() => {}}
        onRoutedShown={() => {}}
        onDetailShown={() => {}}
        fileLabels={new Map()}
        onPlaced={() => {}}
      />
    );
  }
  render(<Layout />, {}, start);
  const api = dock.state.api!;
  const bodyOf = (id: string) => api.getPanel(id)!.view.content.element;
  return {
    api,
    dock,
    url: () => `${location.pathname}${location.search}`,
    details: () => Object.keys(panels.places.details),
    ids: () => api.panels.map(({ id }) => id),
    // 開いたタブを固定し、次に開いた中身と入れ替えない
    visit: (to: string, id: string) => {
      act(() => void go(to));
      act(() => dock.pinPanel(id));
    },
    move: (id: string, pane: "right" | "below") => act(() => api.getPanel(id)!.api.moveTo({ group: api.addGroup({ direction: pane }) })),
    select: (id: string) => act(() => api.getPanel(id)!.api.setActive()),
    /** パネルの中のボタンにフォーカスを置く */
    focusIn: (id: string) => {
      const button = document.createElement("button");
      bodyOf(id).append(button);
      act(() => button.focus());
      return button;
    },
    isFocusIn: (id: string) => bodyOf(id).contains(document.activeElement),
    close: async (id: DetailPanelId) => {
      let left: DetailPanelId | null = null;
      await act(async () => void (left = dock.closeDetail(id)));
      return left;
    },
  };
}

describe("承認待ちの詳細を閉じる", () => {
  it("固定したタブを閉じ、同じペインの会話へ URL とフォーカスを移す", async () => {
    const view = open(TALK);
    view.visit(urlOf(1), A1);
    view.focusIn(A1);
    expect(await view.close(A1)).toBeNull();
    expect(view.ids()).not.toContain(A1);
    expect(view.details()).toEqual([]);
    expect(view.url()).toBe(TALK);
    expect(view.isFocusIn(CHAT)).toBe(true);
  });

  it("ほかのペインにある、見ていない詳細を閉じても、URL とフォーカスを動かさない", async () => {
    const view = open(TALK);
    view.visit(urlOf(1), A1);
    view.move(A1, "right");
    view.select(CHAT);
    const button = view.focusIn(CHAT);
    expect(await view.close(A1)).toBeNull();
    expect(view.ids()).not.toContain(A1);
    expect(view.url()).toBe(TALK);
    expect(view.api.activePanel?.id).toBe(CHAT);
    expect(document.activeElement).toBe(button);
  });

  it.each(["desktop", "tablet"] as const)("%s で、前に見ていたタブがほかの依頼でも、同じペインの会話を見せる", async (form) => {
    const view = open(TALK, form);
    view.visit(urlOf(2), A2);
    view.visit(urlOf(1), A1);
    view.focusIn(A1);
    expect(await view.close(A1)).toBeNull();
    expect(view.url()).toBe(TALK);
    expect(view.api.activePanel?.id).toBe(CHAT);
    expect(view.isFocusIn(CHAT)).toBe(true);
    expect(view.details()).toEqual([A2]);
  });

  it("固定していないほかの依頼の詳細を、一緒に閉じない", async () => {
    const view = open(TALK);
    view.visit(urlOf(1), A1);
    view.visit(urlOf(2), A2);
    act(() => view.api.getPanel(A2)!.api.updateParameters({ preview: true }));
    view.select(A1);
    await view.close(A1);
    expect(view.ids()).toContain(A2);
    expect(view.details()).toEqual([A2]);
  });

  it("同じペインにほかの依頼の詳細しか残らなければ、その id を返し、ほかのペインの会話へ移る", async () => {
    const view = open(TALK);
    view.visit(urlOf(2), A2);
    view.visit(urlOf(1), A1);
    view.move(A2, "right");
    act(() => view.api.getPanel(A1)!.api.moveTo({ group: view.api.getPanel(A2)!.group }));
    view.select(A1);
    view.focusIn(A1);
    expect(await view.close(A1)).toBe(A2);
    expect(view.url()).toBe(TALK);
    expect(view.isFocusIn(CHAT)).toBe(true);
  });

  it("前に出ていない詳細を閉じたら、前に出ているほかの依頼を替えず、id も返さない", async () => {
    const view = open(TALK);
    view.visit(urlOf(1), A1);
    view.visit(urlOf(2), A2);
    expect(await view.close(A1)).toBeNull();
    expect(view.url()).toBe(urlOf(2));
    expect(view.api.activePanel?.id).toBe(A2);
  });

  it("見ていないペインで前に出ている詳細を閉じると、そのペインでは、前に見ていたほかの依頼でなく文書を見せる", async () => {
    const view = open(TALK);
    view.visit(DOC, DOC_ID);
    view.move(DOC_ID, "right");
    const { group } = view.api.getPanel(DOC_ID)!;
    view.visit(urlOf(2), A2);
    view.visit(urlOf(1), A1);
    for (const id of [A2, A1]) act(() => view.api.getPanel(id)!.api.moveTo({ group }));
    view.select(CHAT);
    expect(await view.close(A1)).toBeNull();
    expect(group.activePanel?.id).toBe(DOC_ID);
    expect(view.api.activePanel?.id).toBe(CHAT);
    expect(view.url()).toBe(TALK);
  });

  it("文書のほかに見るタブが無ければ、文書へ移る", async () => {
    const view = open(DOC);
    view.visit(urlOf(1), A1);
    view.focusIn(A1);
    await view.close(A1);
    expect(view.url()).toBe(DOC);
    expect(view.isFocusIn(DOC_ID)).toBe(true);
  });

  it("依頼の詳細しか開いていなければ、一覧へ移り、フォーカスを開いたページのタブに置く", async () => {
    const view = open(urlOf(2));
    act(() => view.dock.pinPanel(A2));
    view.visit(urlOf(1), A1);
    view.focusIn(A1);
    expect(await view.close(A1)).toBe(A2);
    expect(view.url()).toBe("/");
    expect(view.api.activePanel?.id).toBe("page");
    expect(document.activeElement?.querySelector('[data-layout-panel="page"]')).not.toBeNull();
  });

  it("フォーカスが詳細の外にあれば、URL だけを移す", async () => {
    const view = open(TALK);
    view.visit(urlOf(1), A1);
    const outside = document.body.appendChild(document.createElement("button"));
    outside.focus();
    await view.close(A1);
    expect(view.url()).toBe(TALK);
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("開いていない詳細と、配置を描いていない幅では何もしない", async () => {
    const view = open(TALK);
    expect(await view.close(A1)).toBeNull();
    expect(view.url()).toBe(TALK);
    expect(createPanelDock().closeDetail(A1)).toBeNull();
  });
});

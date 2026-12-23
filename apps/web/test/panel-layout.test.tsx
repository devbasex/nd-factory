// @vitest-environment jsdom
import { act } from "react";
import { type NavigateFunction, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { documentUrlOf, urlTextOf } from "../src/screens/documents/document-url.ts";
import { type DockPanels, isSessionPath, NO_PLACES } from "../src/screens/frame/dock-places.ts";
import { keptLayout } from "../src/screens/frame/kept-layout.ts";
import { createPanelDock } from "../src/screens/frame/panel-dock.ts";
import { usePanelHosts } from "../src/screens/frame/panel-hosts.tsx";
import { PanelLayout } from "../src/screens/frame/panel-layout.tsx";
import type { LayoutForm } from "../src/ui/panels.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// 2 列の形（docs/nd-factory/panel-layout.md の「幅ごとの形」）の、パネルを足す所・「⋯」の項目・ドロップ。自由に分けられる形の動かし方は e2e/panel-layout.spec.ts が見る

const SESSION = { machine_id: "mch_1", container_id: "dev-0", session_id: "organizer-1" };
const TALK = "/m/mch_1/c/dev-0/sessions/organizer-1";
const CHAT = "chat:mch_1/dev-0/organizer-1";
const at = (pathname: string) => ({ pathname, search: "", state: null, key: "" });

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  unmountAll();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Shown = { waiting?: boolean; settings?: boolean };

/** 会話を開いた配置を描く。show は、横のパネルと設定を開く。go は、URL を移す */
function open(form: LayoutForm, start = TALK) {
  const dock = createPanelDock();
  let go: NavigateFunction = () => {};
  function Layout({ waiting = false, settings = false }: Shown) {
    const hosts = usePanelHosts();
    const location = useLocation();
    go = useNavigate();
    const documentUrl = documentUrlOf(urlTextOf(location));
    const talk = isSessionPath(location.pathname);
    const places = { ...NO_PLACES, talk: talk ? TALK : null, progress: talk ? at(TALK) : null, waiting: waiting ? at("/approvals") : null };
    const panels: DockPanels = { places, offer: () => {}, close: () => {}, togglePin: () => {}, leave: () => {}, restore: () => {} };
    return (
      <PanelLayout
        form={form}
        hosts={hosts}
        dock={dock}
        sideOpen
        sideKind="session"
        widths={{ session: 270, dock: 360 }}
        onCloseSide={() => {}}
        onReturnSide={() => {}}
        onMovedSide={() => {}}
        panels={panels}
        session={talk ? SESSION : null}
        documentUrl={documentUrl}
        page={!talk && documentUrl === null}
        pageTitle="ホーム"
        bodies={{ chat: () => null, nameOf: () => null, document: () => null, documentList: () => null }}
        onSideWidth={() => {}}
        settingsOpen={settings}
        focus="talk"
        onFocus={() => {}}
        onCloseSettings={() => {}}
        onSettingsShown={() => {}}
        onPlaced={() => {}}
      />
    );
  }
  const { host, rerender } = render(<Layout />, {}, start);
  const api = dock.state.api!;
  return {
    api,
    dock,
    host,
    // 左から右への組と、中のタブ。api.groups は作った順なので、組の木から読む
    groups: () => (api.toJSON().grid.root.data as { data: { views: string[] } }[]).map((node) => node.data.views),
    show: (shown: Shown) => rerender(<Layout {...shown} />),
    go: (to: string) => act(() => void go(to)),
  };
}

/** id のパネル（既定は会話）のある組の「⋯」を開き、出た項目の印を返す */
function menuOf(host: HTMLElement, id = CHAT): (string | undefined)[] {
  const group = host.querySelector(`[data-layout-panel="${id}"]`)!.closest(".dv-groupview")!;
  click(group.querySelector(".nd-layout-menu button"));
  return [...group.querySelectorAll<HTMLElement>("[data-control]")].map((item) => item.dataset["control"]);
}

describe("2 列の形", () => {
  it("会話を開くと、サイドバーと、会話と進捗のタブを並べた組の 2 つになる", () => {
    const { groups, api } = open("tablet");
    expect(groups()).toEqual([["side"], [CHAT, "progress"]]);
    expect(api.getPanel(CHAT)!.api.isVisible).toBe(true);
  });

  it("問い合わせ・設定・文書を開くと、右の組のタブに足し、組を増やさない", () => {
    const { groups, show, go } = open("tablet");
    show({ waiting: true, settings: true });
    expect(groups()).toEqual([["side"], [CHAT, "progress", "settings", "waiting"]]);
    go("/p/prj_1/docs?doc=doc_1");
    expect(groups()).toHaveLength(2);
    expect(groups()[1]).toEqual(expect.arrayContaining([CHAT, "documents", "document:prj_1?doc=doc_1"]));
  });

  it("文書だけを開いた所から会話を開いても、文書と同じ組のタブに足す", () => {
    const { groups, go } = open("tablet", "/p/prj_1/docs?doc=doc_1");
    go(TALK);
    expect(groups()).toHaveLength(2);
    expect(groups()[1]).toEqual(expect.arrayContaining([CHAT, "document:prj_1?doc=doc_1"]));
  });

  it("「⋯」に、分ける項目と別の組へ移す項目を出さず、閉じる項目は出す", () => {
    const items = menuOf(open("tablet").host);
    expect(items).toContain("close");
    expect(items.filter((item) => item?.startsWith("split-") || item === "move-to")).toEqual([]);
  });

  it("サイドバーの「⋯」に、中身を別の組へ動かす項目を出さない。自由に分けられる形では出す", () => {
    const items = menuOf(open("tablet").host, "side");
    expect(items).toContain("close");
    expect(items.filter((item) => item === "detach" || item === "move-to")).toEqual([]);
    unmountAll();
    expect(menuOf(open("desktop").host, "side")).toEqual(expect.arrayContaining(["detach", "move-to"]));
  });

  it("自由に分けられる形では、進捗を別の組に置き、分ける項目を出す", () => {
    const { groups, host, show, api } = open("desktop");
    expect(groups()).toEqual([["side"], [CHAT], ["progress"]]);
    show({ settings: true });
    act(() => api.getPanel(CHAT)!.api.setActive());
    expect(menuOf(host)).toEqual(expect.arrayContaining(["split-right", "split-bottom", "move-to"]));
  });

  it("初めの配置に戻しても、2 つの組のまま、開いていた会話を残す", () => {
    const { groups, dock } = open("tablet");
    act(() => dock.reset());
    expect(groups()).toEqual([["side"], [CHAT, "progress"]]);
    expect(keptLayout(() => window.localStorage, "desktop")).toBeNull();
  });
});

describe("2 列の形のドロップ", () => {
  // jsdom は大きさを測らず DragEvent も持たないので、どの箱も 400 x 400 とし、座標を持つ MouseEvent を Dockview へ渡す
  const drag = (element: Element, type: string, x = 0) =>
    act(() => void element.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 200 }), { dataTransfer: { setData: () => {}, setDragImage: () => {}, items: [], types: [] } })));
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", (done: FrameRequestCallback) => (done(0), 0));
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 400));
  });
  /** 進捗のタブを、to の右の端へ落とす */
  const dropProgress = (host: HTMLElement, to: Element) => {
    const tab = host.querySelector('[data-layout-panel="progress"]')!.closest(".dv-tab")!;
    drag(tab, "dragstart");
    for (const type of ["dragenter", "dragover", "drop"]) drag(to, type, 390);
    drag(tab, "dragend");
  };
  const contentOf = (host: HTMLElement, id: string) => host.querySelector(`[data-layout-panel="${id}"]`)!.closest(".dv-groupview")!.querySelector(".dv-content-container")!;
  const tabOf = (host: HTMLElement, id: string) => host.querySelector(`[data-layout-panel="${id}"]`)!.closest(".dv-tab")!;

  it("組の端へ落としても分けない。自由に分けられる形では、同じ操作で分ける", () => {
    const two = open("tablet");
    dropProgress(two.host, contentOf(two.host, CHAT));
    expect(two.groups()).toEqual([["side"], [CHAT, "progress"]]);
    unmountAll();
    const free = open("desktop");
    act(() => free.api.getPanel("progress")!.api.moveTo({ group: free.api.getPanel(CHAT)!.group, position: "center" }));
    expect(free.groups()).toHaveLength(2);
    dropProgress(free.host, contentOf(free.host, CHAT));
    expect(free.groups()).toHaveLength(3);
  });

  it("サイドバーのタブの列へ落としても移さない", () => {
    const { host, groups } = open("tablet");
    dropProgress(host, tabOf(host, "side"));
    expect(groups()).toEqual([["side"], [CHAT, "progress"]]);
  });

  it("同じ組のタブの列へ落とすと、タブの順を変えられる", () => {
    const { host, groups, show } = open("tablet");
    show({ settings: true });
    expect(groups()[1]).toEqual([CHAT, "progress", "settings"]);
    dropProgress(host, tabOf(host, "settings"));
    expect(groups()[1]).toEqual([CHAT, "settings", "progress"]);
  });
});

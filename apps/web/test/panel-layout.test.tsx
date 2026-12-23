// @vitest-environment jsdom
import { act } from "react";
import { createPortal } from "react-dom";
import { type NavigateFunction, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { documentUrlOf, urlTextOf } from "../src/screens/documents/document-url.ts";
import { type DockPanels, type DockPlaces, isSessionPath, NO_PLACES, restored } from "../src/screens/frame/dock-places.ts";
import { keptLayout } from "../src/screens/frame/kept-layout.ts";
import { createPanelDock } from "../src/screens/frame/panel-dock.ts";
import { usePanelHosts } from "../src/screens/frame/panel-hosts.tsx";
import { PanelLayout } from "../src/screens/frame/panel-layout.tsx";
import type { LayoutForm } from "../src/ui/panels.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// 2 列の形（docs/nd-factory/panel-layout.md の「幅ごとの形」）の、パネルを足す所・「⋯」の項目・ドロップと、形の切り替え。自由に分けられる形の動かし方は e2e/panel-layout.spec.ts が見る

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

type Shown = { waiting?: boolean; settings?: boolean; progress?: boolean; form?: LayoutForm };

/** 会話を開いた配置を描く。show は、横のパネルと設定を開き、形を替える。go は、URL を移す */
function open(first: LayoutForm, start = TALK) {
  const dock = createPanelDock();
  let go: NavigateFunction = () => {};
  let pinned = false;
  function Layout({ waiting = false, settings = false, progress = true, form = first }: Shown) {
    const hosts = usePanelHosts();
    const location = useLocation();
    go = useNavigate();
    const documentUrl = documentUrlOf(urlTextOf(location));
    const talk = isSessionPath(location.pathname);
    const places: DockPlaces = { ...NO_PLACES, pinned, talk: talk ? location.pathname : null, progress: talk && progress ? at(location.pathname) : null, waiting: waiting ? at("/approvals") : null };
    const panels: DockPanels = { places, offer: () => {}, close: () => {}, togglePin: () => {}, leave: () => {}, restore: (kept, carried) => void (pinned = restored(places, kept, carried).pinned) };
    return (
      <>
      <PanelLayout
        key={form}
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
        session={talk ? { ...SESSION, session_id: location.pathname.split("/").at(-1)! } : null}
        documentUrl={documentUrl}
        page={!talk && documentUrl === null}
        pageTitle="ホーム"
        bodies={{ chat: () => <main tabIndex={-1} />, nameOf: () => null, document: () => null, documentList: () => null }}
        onSideWidth={() => {}}
        settingsOpen={settings}
        focus="talk"
        onFocus={() => {}}
        onCloseSettings={() => {}}
        onSettingsShown={() => {}}
        onPlaced={() => {}}
      />
      {createPortal(<input name="answer" />, hosts.waiting)}
      </>
    );
  }
  const { host, rerender } = render(<Layout />, {}, start);
  // 形を替えると Dockview を作り直すので、そのたびに読む
  const now = () => dock.state.api!;
  return {
    get api() {
      return now();
    },
    pin: () => void (pinned = true),
    isPinned: () => pinned,
    dock,
    host,
    // 左から右への組と、中のタブ。api.groups は作った順なので、組の木から読む
    groups: () => (now().toJSON().grid.root.data as { data: { views: string[] } }[]).map((node) => node.data.views),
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

describe("幅が 1024 px を跨いで形が替わったとき", () => {
  const OTHER = "/m/mch_1/c/dev-0/sessions/organizer-2";
  const OTHER_CHAT = "chat:mch_1/dev-0/organizer-2";
  // 配置は大きさがあるときだけ覚えるので、窓の大きさを持たせる
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1280);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  });
  /** 覚えた配置の組の木。大きさとタブの順を含む */
  const tree = () => keptLayout(() => window.localStorage, "desktop")?.grid.root;
  /** 会話を 2 つの組に並べ、進捗を会話の下に置く。初めの配置とは違う組の木 */
  async function arranged() {
    const shown = open("desktop");
    act(() => shown.api.getPanel(CHAT)!.api.updateParameters({ preview: false }));
    shown.go(OTHER);
    act(() => shown.api.getPanel(OTHER_CHAT)!.api.moveTo({ group: shown.api.getPanel(CHAT)!.group, position: "right" }));
    act(() => shown.api.getPanel("progress")!.api.moveTo({ group: shown.api.getPanel(CHAT)!.group, position: "bottom" }));
    // Dockview は、配置の変化をまとめて後で知らせる
    await act(async () => {});
    return shown;
  }

  it("2 列の形へ替えると、開いているパネルをすべて右の組のタブにする", async () => {
    const shown = await arranged();
    shown.show({ form: "tablet", waiting: true });
    expect(shown.groups()).toHaveLength(2);
    expect(shown.groups()[0]).toEqual(["side"]);
    expect([...shown.groups()[1]!].sort()).toEqual([CHAT, OTHER_CHAT, "progress", "waiting"].sort());
    expect(shown.api.activePanel?.id).toBe(OTHER_CHAT);
  });

  it("2 列の形で何も開かずに戻すと、覚えた組の木を変えない", async () => {
    const shown = await arranged();
    const before = tree();
    expect(before).toBeDefined();
    shown.show({ form: "tablet" });
    await act(async () => {});
    expect(tree()).toEqual(before);
    shown.show({ form: "desktop" });
    await act(async () => {});
    expect(tree()).toEqual(before);
  });

  it("2 列の形で開いたパネルは、戻したときに右の組のタブに足し、組を増やさない", async () => {
    const shown = open("desktop");
    await act(async () => {});
    shown.show({ form: "tablet" });
    shown.go("/p/prj_1/docs?doc=doc_1");
    shown.show({ form: "tablet", waiting: true });
    shown.show({ form: "desktop", waiting: true });
    expect(shown.groups()).toHaveLength(3);
    expect(shown.groups().slice(0, 2)).toEqual([["side"], [CHAT]]);
    expect(shown.groups()[2]).toEqual(expect.arrayContaining(["documents", "document:prj_1?doc=doc_1", "waiting"]));
  });

  it("1024 px 以上で閉じた会話は、2 列の形に前に覚えた配置があっても開き直さない", async () => {
    const shown = await arranged();
    shown.show({ form: "tablet" });
    await act(async () => {});
    shown.show({ form: "desktop" });
    act(() => shown.api.removePanel(shown.api.getPanel(CHAT)!));
    shown.show({ form: "tablet" });
    expect(shown.api.getPanel(CHAT)).toBeUndefined();
    expect(shown.api.getPanel(OTHER_CHAT)).toBeDefined();
  });

  it("固定した進捗は、形を替えても固定したまま", async () => {
    const shown = open("desktop");
    await act(async () => {});
    shown.pin();
    shown.show({ form: "tablet" });
    expect(shown.isPinned()).toBe(true);
  });

  it("問い合わせの欄にあったフォーカスは、どちらの形でも同じ欄に残す", () => {
    const shown = open("desktop");
    shown.show({ waiting: true });
    act(() => shown.api.getPanel("waiting")!.api.setActive());
    // 選んでいないタブの中身は文書の外にあるので、選んだ後に探す
    const field = document.querySelector<HTMLInputElement>('[name="answer"]')!;
    act(() => field.focus());
    for (const form of ["tablet", "desktop"] as const) {
      shown.show({ form, waiting: true });
      expect(document.activeElement, form).toBe(field);
      expect(shown.api.activePanel?.id, form).toBe("waiting");
    }
  });

  it("会話にあったフォーカスは、作り直した同じ会話の本文へ移す", () => {
    const shown = open("desktop");
    const main = () => shown.api.getPanel(CHAT)!.group.element.querySelector("main")!;
    act(() => main().focus());
    for (const form of ["tablet", "desktop"] as const) {
      shown.show({ form });
      expect(document.activeElement, form).toBe(main());
    }
  });
});

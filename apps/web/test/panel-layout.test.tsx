// @vitest-environment jsdom
import type { DockviewApi } from "dockview-react";
import { act } from "react";
import { createPortal } from "react-dom";
import { type NavigateFunction, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { documentUrlOf, urlTextOf } from "../src/screens/documents/document-url.ts";
import { type DockPanels, type DockPlaces, isSessionPath, NO_PLACES, restored } from "../src/screens/frame/dock-places.ts";
import { keepLayout, keepSizes, keptLayout } from "../src/screens/frame/kept-layout.ts";
import { createPanelDock } from "../src/screens/frame/panel-dock.ts";
import { usePanelHosts } from "../src/screens/frame/panel-hosts.tsx";
import { PanelLayout } from "../src/screens/frame/panel-layout.tsx";
import { moveToPane, openPane } from "../src/screens/frame/panes.ts";
import { closeTerminalPanel, openTerminalPanel, restoreTerminals, terminalPlacement } from "../src/screens/local/terminal-panels.ts";
import type { LayoutForm, PaneId, SessionIds, TerminalPanelId } from "../src/ui/panels.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// 2 列の形（docs/nd-factory/panel-layout.md の「幅ごとの形」）の、パネルを足す所・「⋯」の項目・ドロップと、形の切り替え。4 つのペインの形の「⋯」での動かし方は panels-app.test.tsx、ドラッグは e2e/panel-layout.spec.ts が見る

const SESSION = { machine_id: "mch_1", container_id: "dev-0", session_id: "organizer-1" };
const TALK = "/m/mch_1/c/dev-0/sessions/organizer-1";
const CHAT = "chat:mch_1/dev-0/organizer-1";
const DETAIL = "waiting:approval:a1";
const at = (pathname: string) => ({ pathname, search: "", state: null, key: "" });

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // Dockview はつまんだタブの写しに、計算した style を 1 つずつ写す。jsdom では遅いので空にする
  vi.stubGlobal("getComputedStyle", () => document.createElement("div").style);
});
afterEach(() => {
  unmountAll();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Shown = { waiting?: boolean; settings?: boolean; progress?: boolean; form?: LayoutForm; flags?: ReadonlyMap<string, boolean> };

/** 会話を開いた配置を描く。show は、横のパネルと設定を開き、形を替える。go は、URL を移す */
function open(first: LayoutForm, start = TALK) {
  const dock = createPanelDock();
  let go: NavigateFunction = () => {};
  let pinned = false;
  function Layout({ waiting = false, settings = false, progress = true, form = first, flags = new Map() }: Shown) {
    const hosts = usePanelHosts();
    const location = useLocation();
    go = useNavigate();
    const url = documentUrlOf(urlTextOf(location));
    const documentUrl = url === null || url.id === null ? null : { ...url, id: url.id };
    const talk = isSessionPath(location.pathname);
    const onWaiting = location.pathname === "/approvals";
    const places: DockPlaces = { ...NO_PLACES, pinned, url: onWaiting ? DETAIL : null, talk: talk ? location.pathname : onWaiting ? start : null, progress: talk && progress ? at(location.pathname) : null, details: waiting ? { [DETAIL]: at("/approvals") } : {} };
    const panels: DockPanels = { places, offer: () => {}, reopen: () => {}, close: () => {}, drop: () => {}, togglePin: () => {}, leave: () => {}, restore: (kept, carried) => void (pinned = restored(places, kept, carried).pinned) };
    return (
      <FeatureFlagsContext value={flags}>
      <PanelLayout
        key={form}
        form={form}
        hosts={hosts}
        dock={dock}
        sideOpen
        sideKind="session"
        widths={{ session: 270, dock: 360 }}
        panels={panels}
        session={talk ? { ...SESSION, session_id: location.pathname.split("/").at(-1)! } : null}
        documentUrl={documentUrl}
        onDocumentClosed={() => {}}
        page={!talk && !onWaiting && documentUrl === null}
        pageTitle="ホーム"
        bodies={{ chat: () => <main tabIndex={-1}><textarea name="draft" /></main>, nameOf: () => null, currentOf: (ids) => ids, linksKnown: true, hasDraft: () => false, document: () => null, detailTitleOf: () => null }}
        onSideWidth={() => {}}
        routedOpen={{ settings, help: false }}
        focus="talk"
        onFocus={() => {}}
        onCloseRouted={() => {}}
        onRoutedShown={() => {}}
        onDetailShown={() => {}}
        fileLabels={new Map()}
        onPlaced={() => {}}
      />
      {createPortal(<input name="answer" />, hosts.dock(DETAIL))}
      </FeatureFlagsContext>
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

/** id のパネルを、人が動かしたのと同じに、ペインのタブにする */
const moveTo = (api: DockviewApi, id: string, pane: PaneId) => act(() => moveToPane([api.getPanel(id)!], openPane(api, pane, "desktop", false)));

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

  it("承認待ちの詳細・設定・文書を開くと、右のペインのタブに足し、ペインを増やさない", () => {
    const { groups, show, go } = open("tablet");
    show({ waiting: true, settings: true });
    expect(groups()).toEqual([["side"], [CHAT, "progress", "settings", DETAIL]]);
    go("/p/prj_1/docs?doc=doc_1");
    expect(groups()).toHaveLength(2);
    expect(groups()[1]).toEqual(expect.arrayContaining([CHAT, "document:prj_1?doc=doc_1"]));
  });

  it("文書だけを開いた所から会話を開いても、文書と同じ組のタブに足す", () => {
    const { groups, go } = open("tablet", "/p/prj_1/docs?doc=doc_1");
    go(TALK);
    expect(groups()).toHaveLength(2);
    expect(groups()[1]).toEqual(expect.arrayContaining([CHAT, "document:prj_1?doc=doc_1"]));
  });

  it.each(["tablet", "desktop"] as const)("文書はプレビューのタブで開いて次の文書と入れ替わり、固定した文書と承認待ちの詳細は残る（%s）", (form) => {
    const { api, dock, go, show } = open(form);
    show({ waiting: true });
    const docs = () => api.panels.filter((panel) => panel.api.component === "document").map(({ id, params }) => [id, params?.["preview"]]);
    const idOf = (n: number) => `document:prj_1?doc=doc_${n}`;
    go("/p/prj_1/docs?doc=doc_1");
    expect(docs()).toEqual([[idOf(1), true]]);
    go("/p/prj_1/docs?doc=doc_2");
    expect(docs()).toEqual([[idOf(2), true]]);
    // 版を替えても、同じタブのプレビューのまま
    go("/p/prj_1/docs?doc=doc_2&ref=commit:abc");
    expect(docs()).toEqual([[idOf(2), true]]);
    // 開く前に届いたダブルクリックは、開くときに固定する
    act(() => dock.pinPanel(idOf(3)));
    go("/p/prj_1/docs?doc=doc_3");
    expect(docs()).toEqual([[idOf(3), false]]);
    go("/p/prj_1/docs?doc=doc_4");
    expect(docs()).toEqual([[idOf(3), false], [idOf(4), true]]);
    expect(api.getPanel(DETAIL)).toBeDefined();
    expect(api.getPanel(CHAT)).toBeDefined();
  });

  it("形を替えると、前の形で固定した文書は固定のまま、プレビューの文書はプレビューのまま引き継ぐ", () => {
    const shown = open("desktop", "/p/prj_1/docs?doc=doc_1");
    act(() => shown.dock.pinPanel("document:prj_1?doc=doc_1"));
    shown.go("/p/prj_1/docs?doc=doc_2");
    shown.show({ form: "tablet" });
    expect(shown.api.panels.filter((panel) => panel.api.component === "document").map(({ params }) => params?.["preview"])).toEqual([false, true]);
  });

  it("「⋯」に、別のペインへ移す項目を出さず、閉じる項目は出す", () => {
    const items = menuOf(open("tablet").host);
    expect(items).toContain("close");
    expect(items.filter((item) => item?.startsWith("split-") || item?.startsWith("move-to"))).toEqual([]);
  });

  it.each(["tablet", "desktop"] as const)("サイドバーだけは、タブの列も「⋯」も出さず、中身の題を領域の名前にする（%s）", (form) => {
    const { api, host } = open(form);
    expect(api.groups.filter(({ header }) => header.hidden).map(({ id }) => id)).toEqual(["side"]);
    const side = host.querySelector('[data-layout-panel="side"]')!.closest(".dv-groupview")!;
    expect(side.querySelector(".nd-layout-menu, .dv-default-tab-action")).toBeNull();
    expect(side.getAttribute("aria-label")).toBe("セッション");
  });

  it("タブの列を出し、サイドバーを最大化した前の配置を覚えていても、列を出さず、ほかのペインも見せる", () => {
    const { api } = open("desktop");
    act(() => {
      const side = api.getPanel("side")!.group;
      side.header.hidden = false;
      side.api.maximize();
    });
    keepLayout(() => window.localStorage, "desktop", api.toJSON());
    unmountAll();
    const again = open("desktop").api;
    expect(again.getPanel("side")!.group.header.hidden).toBe(true);
    expect(again.hasMaximizedGroup()).toBe(false);
  });

  it("4 つのペインの形では、進捗をサブペインに置き、出ていないペインも行き先に出す。分ける項目は出さない", () => {
    const { groups, host, show, api } = open("desktop");
    expect(groups()).toEqual([["side"], [CHAT], ["progress"]]);
    show({ settings: true });
    act(() => api.getPanel(CHAT)!.api.setActive());
    expect(menuOf(host)).toEqual(["move-to-sub", "move-to-terminal", "maximize", "close", "reset"]);
  });

  it("初めの配置に戻しても、2 つのペインのまま、開いていた会話を残す", () => {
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

  it("ペインの端へ落としても動かさない。4 つのペインの形では、同じ操作で出ていないペインを出す", () => {
    const two = open("tablet");
    dropProgress(two.host, contentOf(two.host, CHAT));
    expect(two.groups()).toEqual([["side"], [CHAT, "progress"]]);
    unmountAll();
    const free = open("desktop");
    act(() => free.api.getPanel("progress")!.api.moveTo({ group: free.api.getPanel(CHAT)!.group, position: "center" }));
    expect(free.groups()).toHaveLength(2);
    dropProgress(free.host, contentOf(free.host, CHAT));
    expect(free.groups()).toEqual([["side"], [CHAT], ["progress"]]);
    // 出ているペインの側の端は、そのペインのタブになる
    dropProgress(free.host, contentOf(free.host, CHAT));
    expect(free.groups()).toEqual([["side"], [CHAT, "progress"]]);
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

// 中継が切り替えた会話（#1962）。chains は、つながる会話の ID の並び（古い順）
describe("つながる会話のタブ", () => {
  const idsOf = (session_id: string): SessionIds => ({ ...SESSION, session_id });
  const pathOf = (id: string) => TALK.replace("organizer-1", id);
  const panelOf = (id: string) => CHAT.replace("organizer-1", id);

  function openChained(start: string, first: readonly (readonly string[])[], drafts: readonly string[] = [], known = true) {
    const dock = createPanelDock();
    let go: NavigateFunction = () => {};
    let path = "";
    const drawn = new Map<string, boolean>();
    function Layout({ chains, known = true, form = "desktop" }: { chains: readonly (readonly string[])[]; known?: boolean; form?: LayoutForm }) {
      const hosts = usePanelHosts();
      const location = useLocation();
      go = useNavigate();
      path = location.pathname;
      const id = path.split("/").at(-1)!;
      const panels: DockPanels = { places: { ...NO_PLACES, talk: path }, offer: () => {}, reopen: () => {}, close: () => {}, drop: () => {}, togglePin: () => {}, leave: () => {}, restore: () => {} };
      return (
        <PanelLayout
          key={form}
          form={form}
          hosts={hosts}
          dock={dock}
          sideOpen
          sideKind="session"
          widths={{ session: 270, dock: 360 }}
          panels={panels}
          session={idsOf(id)}
          documentUrl={null}
          onDocumentClosed={() => {}}
          page={false}
          pageTitle="ホーム"
          bodies={{
            chat: (ids, owner) => (drawn.set(ids.session_id, owner), (<textarea data-chat={ids.session_id} />)),
            nameOf: () => null,
            currentOf: (ids) => idsOf(chains.find((chain) => chain.includes(ids.session_id))?.at(-1) ?? ids.session_id),
            linksKnown: known,
            hasDraft: (ids) => drafts.includes(ids.session_id),
            document: () => null,
           
            detailTitleOf: () => null,
          }}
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
    const { host, rerender } = render(<Layout chains={first} known={known} />, {}, pathOf(start));
    // 形を替えると Dockview を作り直すので、そのたびに読む
    const now = () => dock.state.api!;
    return {
      get api() {
        return now();
      },
      dock,
      host,
      drawn,
      path: () => path,
      tabs: () => now().panels.filter((panel) => panel.api.component === "chat").map((panel) => panel.id),
      isPinned: (id: string) => now().getPanel(panelOf(id))!.params?.["preview"] === false,
      pin: (id: string) => act(() => now().getPanel(panelOf(id))!.api.updateParameters({ preview: false })),
      link: (chains: readonly (readonly string[])[]) => rerender(<Layout chains={chains} />),
      reshape: (form: LayoutForm, chains: readonly (readonly string[])[]) => rerender(<Layout chains={chains} form={form} />),
      go: (id: string) => act(() => void go(pathOf(id))),
      field: (id: string) => host.querySelector<HTMLTextAreaElement>(`[data-chat="${id}"]`),
    };
  }

  it("切り替わる前の会話のタブがあれば、今の会話の URL でも前の会話の URL でもそのタブへ移り、タブを足さない", () => {
    const { tabs, go, pin, api, drawn } = openChained("old", [["old", "new"]]);
    pin("old");
    go("other");
    expect(tabs()).toEqual([panelOf("old"), panelOf("other")]);
    for (const id of ["new", "other", "old"]) go(id);
    expect(tabs()).toEqual([panelOf("old"), panelOf("other")]);
    expect(api.activePanel?.id).toBe(panelOf("old"));
    go("new");
    expect(api.activePanel?.id).toBe(panelOf("old"));
    // URL が今の会話を指していても、このタブが URL の会話を描く
    expect(drawn.get("old")).toBe(true);
  });

  it("一覧で選ぶと、切り替わる前に開いたタブへ移り、URL は今の会話を指す", () => {
    const { tabs, go, pin, dock, path } = openChained("old", [["old", "new"]]);
    pin("old");
    go("other");
    let moved = false;
    act(() => void (moved = dock.focusSession(idsOf("new"))));
    expect(moved).toBe(true);
    expect(path()).toBe(pathOf("new"));
    expect(tabs()).toEqual([panelOf("old"), panelOf("other")]);
  });

  it("開いている間に切り替わっても、タブも URL もそのままで、欄の書きかけと固定と位置が残る", () => {
    const { tabs, link, field, go, pin, isPinned, path } = openChained("old", [["old"]]);
    pin("old");
    go("other");
    go("old");
    const before = field("old")!;
    before.value = "書きかけ";
    link([["old", "new"]]);
    expect(path()).toBe(pathOf("old"));
    go("new");
    expect(tabs()).toEqual([panelOf("old"), panelOf("other")]);
    expect(isPinned("old")).toBe(true);
    expect(field("old")).toBe(before);
    expect(field("old")!.value).toBe("書きかけ");
  });

  it("つながらない（並んで動いている）会話は、別のタブで開く", () => {
    const { tabs, go, pin } = openChained("old", [["old"], ["parallel"]]);
    pin("old");
    go("parallel");
    expect(tabs()).toEqual([panelOf("old"), panelOf("parallel")]);
  });

  it("形を替えて引き継いだタブが、覚えた配置のタブの続きなら、1 つにまとめる", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1280);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
    const chains = [["old", "new"]];
    const shown = openChained("old", chains);
    shown.pin("old");
    // Dockview は、配置の変化をまとめて後で知らせる
    await act(async () => {});
    shown.reshape("tablet", chains);
    // 2 列の形で前の会話のタブを閉じ、今の会話を開く。1024 px 以上の配置には、前の会話のタブが残っている
    shown.go("other");
    act(() => shown.api.removePanel(shown.api.getPanel(panelOf("old"))!));
    shown.go("new");
    expect(shown.tabs()).toContain(panelOf("new"));
    expect(shown.tabs()).not.toContain(panelOf("old"));
    shown.reshape("desktop", chains);
    expect(shown.tabs().filter((id) => id !== panelOf("other"))).toEqual([panelOf("old")]);
    expect(shown.api.activePanel?.id).toBe(panelOf("old"));
  });

  it("つながる会話のタブを閉じると、URL が今の会話を指していても、残ったタブへ移る", () => {
    const { tabs, go, pin, host, path } = openChained("other", [["old", "new"]]);
    pin("other");
    go("old");
    go("new");
    click(host.querySelector(`[data-layout-panel="${panelOf("old")}"] .dv-default-tab-action`));
    expect(tabs()).toEqual([panelOf("other")]);
    expect(path()).toBe(pathOf("other"));
  });

  it.each([
    { name: "開いているタブの続きなら、ほかのプレビューのタブを残す", chains: [["old", "new"]], left: ["old", "other"] },
    { name: "開いているタブの続きでなければ、プレビューのタブと入れ替える", chains: [], left: ["old", "new"] },
  ])("一覧が届く前に開いた会話が、$name", ({ chains, left }) => {
    const { tabs, pin, go, api } = openChained("old", []);
    pin("old");
    go("other");
    const kept = api.toJSON();
    expect(tabs()).toEqual([panelOf("old"), panelOf("other")]);
    unmountAll();
    window.localStorage.clear();
    keepLayout(() => window.localStorage, "desktop", kept);
    const second = openChained("new", [], [], false);
    expect(second.tabs()).toHaveLength(3);
    second.link(chains);
    expect(second.tabs()).toEqual(left.map(panelOf));
  });

  /** ids の会話のタブを並べた配置を保存し、開き直す。pinned は固定したもの */
  function reopened(ids: readonly string[], pinned: readonly string[], drafts: readonly string[] = []) {
    const first = openChained(ids[0]!, []);
    for (const id of ids) {
      first.go(id);
      first.pin(id);
    }
    expect(first.tabs()).toEqual(ids.map(panelOf));
    for (const id of ids) act(() => first.api.getPanel(panelOf(id))!.api.updateParameters({ preview: !pinned.includes(id) }));
    const kept = first.api.toJSON();
    unmountAll();
    window.localStorage.clear();
    keepLayout(() => window.localStorage, "desktop", kept);
    // 一覧が届くまでは、つながりが分からない
    const second = openChained(ids.at(-1)!, [], drafts);
    expect(second.tabs()).toEqual(ids.map(panelOf));
    second.link([["old", "new"]]);
    return second;
  }

  it.each([
    { name: "固定したタブを残す", pinned: ["new"], drafts: [], left: "new" },
    { name: "どちらも固定なら左のタブを残す", pinned: ["old", "new"], drafts: [], left: "old" },
    { name: "書きかけのあるタブを、固定した左のタブより先に残す", pinned: ["old", "new"], drafts: ["new"], left: "new" },
  ])("保存した配置に 2 つあれば 1 つにまとめ、$name", ({ pinned, drafts, left }) => {
    const { tabs, api } = reopened(["old", "new"], pinned, drafts);
    expect(tabs()).toEqual([panelOf(left)]);
    expect(api.activePanel?.id).toBe(panelOf(left));
  });

  it("どちらにも書きかけがあれば、捨てずに両方を残す", () => {
    expect(reopened(["old", "new"], ["old", "new"], ["old", "new"]).tabs()).toEqual([panelOf("old"), panelOf("new")]);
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
  /** 会話を 2 つのペインに並べ、進捗を会話の下のターミナルペインに置く。初めの配置とは違う並び */
  async function arranged() {
    const shown = open("desktop");
    act(() => shown.api.getPanel(CHAT)!.api.updateParameters({ preview: false }));
    shown.go(OTHER);
    moveTo(shown.api, "progress", "terminal");
    moveTo(shown.api, OTHER_CHAT, "sub");
    // Dockview は、配置の変化をまとめて後で知らせる
    await act(async () => {});
    return shown;
  }

  it("2 列の形へ替えると、開いているパネルをすべて右のペインのタブにする", async () => {
    const shown = await arranged();
    shown.show({ form: "tablet", waiting: true });
    expect(shown.groups()).toHaveLength(2);
    expect(shown.groups()[0]).toEqual(["side"]);
    expect([...shown.groups()[1]!].sort()).toEqual([CHAT, OTHER_CHAT, "progress", DETAIL].sort());
    expect(shown.api.activePanel?.id).toBe(OTHER_CHAT);
  });

  it("2 列の形で何も開かずに戻すと、覚えたペインの並びを変えない", async () => {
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

  it("2 列の形で開いたパネルは、戻したときに、その種類の出現場所に足す", async () => {
    const shown = open("desktop");
    await act(async () => {});
    shown.show({ form: "tablet" });
    shown.go("/p/prj_1/docs?doc=doc_1");
    shown.show({ form: "tablet", waiting: true });
    shown.show({ form: "desktop", waiting: true });
    expect(shown.groups()).toHaveLength(2);
    expect(shown.groups()[1]).toEqual(expect.arrayContaining([CHAT, "document:prj_1?doc=doc_1", DETAIL]));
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

  it("承認待ちの詳細の欄にあったフォーカスは、どちらの形でも同じ欄に残す", () => {
    const shown = open("desktop");
    shown.show({ waiting: true });
    act(() => shown.api.getPanel(DETAIL)!.api.setActive());
    // 選んでいないタブの中身は文書の外にあるので、選んだ後に探す
    const field = document.querySelector<HTMLInputElement>('[name="answer"]')!;
    act(() => field.focus());
    for (const form of ["tablet", "desktop"] as const) {
      shown.show({ form, waiting: true });
      expect(document.activeElement, form).toBe(field);
      expect(shown.api.activePanel?.id, form).toBe(DETAIL);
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

describe("システムメッセージの履歴", () => {
  const MESSAGES = "messages";
  const ON = new Map([["message_history", true]]);
  const openMessages = (view: ReturnType<typeof open>) => act(() => view.dock.openMessages());

  it.each([
    ["desktop", [["side"], [CHAT], ["progress", MESSAGES]]],
    ["tablet", [["side"], [CHAT, "progress", MESSAGES]]],
  ] as const)("%s の形では、開く場所が決まり、もう 1 度開いても増えずに前へ出る", (form, expected) => {
    const view = open(form);
    view.show({ flags: ON });
    openMessages(view);
    expect(view.groups()).toEqual(expected);
    act(() => view.api.getPanel("progress")!.api.setActive());
    openMessages(view);
    expect(view.groups()).toEqual(expected);
    expect(view.api.getPanel(MESSAGES)!.api.isActive).toBe(true);
  });

  it("別のペインへ動かして閉じると、次はそこに開く", () => {
    const view = open("desktop");
    view.show({ flags: ON });
    openMessages(view);
    moveTo(view.api, MESSAGES, "main");
    const tab = view.host.querySelector(`[data-layout-panel="${MESSAGES}"]`)!;
    click(tab.querySelector(".dv-default-tab-action"));
    expect(view.api.getPanel(MESSAGES)).toBeUndefined();
    openMessages(view);
    expect(view.api.getPanel(MESSAGES)!.group.id).toBe("main");
  });

  it("トグルを読み終えて Off なら外し、読み終えるまでは残す", () => {
    const view = open("desktop");
    openMessages(view);
    expect(view.api.getPanel(MESSAGES)).toBeDefined();
    view.show({ flags: new Map([["message_history", false]]) });
    expect(view.api.getPanel(MESSAGES)).toBeUndefined();
  });
});

describe("読み込み直した後のターミナル（docs/nd-factory/terminal-panel-reload.md）", () => {
  it("記録したペインと並びに戻し、前に出ていたタブを選ぶ。URL の会話は隠さず、フォーカスも移さない。1 つのペインで出す幅では、ペインの記録を変えない", () => {
    const view = open("desktop");
    const kept = (number: number, pane: PaneId, isFront: boolean) => ({ ...SESSION, number, pane, isFront, terminal_id: `trm_${number}` });
    const client = { call: async () => ({ kind: "aborted" }) } as never;
    act(() => restoreTerminals(client, [kept(3, "terminal", false), kept(1, "terminal", true), kept(4, "terminal", false), kept(2, "sub", true), kept(5, "main", true)]));
    const titles = (pane: PaneId) => view.api.groups.find(({ id }) => id === pane)!.panels.map((panel) => panel.title);
    const front = (pane: PaneId) => view.api.groups.find(({ id }) => id === pane)!.activePanel!;
    expect(titles("terminal")).toEqual(["ターミナル 3", "ターミナル 1", "ターミナル 4"]);
    expect([front("terminal").title, front("sub").title, front("main").id]).toEqual(["ターミナル 1", "ターミナル 2", CHAT]);
    expect([view.api.activePanel?.id, document.activeElement]).toEqual([CHAT, document.body]);
    const id = front("sub").id as TerminalPanelId;
    view.show({ form: "tablet" });
    expect(terminalPlacement(id).pane).toBe("sub");
    view.show({ form: "desktop" });
    expect(view.api.getPanel(id)!.group.id).toBe("sub");
    // 動かすと、記録も変わる
    moveTo(view.api, id, "terminal");
    view.show({});
    expect(terminalPlacement(id).pane).toBe("terminal");
    for (const panel of view.api.panels.filter((one) => one.id.startsWith("terminal:"))) act(() => closeTerminalPanel(panel.id as TerminalPanelId));
  });
});

describe("ターミナルペインの形（docs/nd-factory/panel-layout.md の「ターミナルペインの形」）", () => {
  // 1024 px の窓からアクティビティバーを除いた配置の大きさ
  const [WIDTH, HEIGHT] = [976, 700];
  const SHELL = /^terminal:/;
  /** jsdom は並べないので、Dockview が style に書いた位置と大きさを、外側から重ねて箱にする */
  function boxOf(element: Element): DOMRect {
    const box = new DOMRect(0, 0, WIDTH, HEIGHT);
    const views: HTMLElement[] = [];
    for (let at = element.closest<HTMLElement>(".dv-view"); at !== null; at = at.parentElement?.closest<HTMLElement>(".dv-view") ?? null) views.unshift(at);
    const px = (value: string) => (value.endsWith("px") ? Number.parseFloat(value) : undefined);
    for (const { style } of views) {
      box.x += px(style.left) ?? 0;
      box.y += px(style.top) ?? 0;
      box.width = px(style.width) ?? box.width;
      box.height = px(style.height) ?? box.height;
    }
    return box;
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubGlobal("requestAnimationFrame", (done: FrameRequestCallback) => (done(0), 0));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(WIDTH);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(HEIGHT);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) { return boxOf(this).width; });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return boxOf(this).height; });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) { return boxOf(this); });
  });
  const shells: TerminalPanelId[] = [];
  const closeShells = () => {
    for (const id of shells.splice(0)) act(() => closeTerminalPanel(id));
  };
  afterEach(() => {
    closeShells();
    vi.useRealTimers();
  });

  type View = ReturnType<typeof open>;
  const paneBox = ({ api }: View, id: PaneId) => {
    const group = api.groups.find((one) => one.id === id);
    if (group === undefined) return null;
    const { x, y, width, height } = boxOf(group.element);
    return { left: x, top: y, width, height };
  };
  /** ターミナルを開き、そのパネルの id を返す */
  function openShell({ api }: View): TerminalPanelId {
    act(() => openTerminalPanel(SESSION));
    const id = api.panels.findLast((panel) => SHELL.test(panel.id))!.id as TerminalPanelId;
    shells.push(id);
    return id;
  }
  const fire = (element: Element, type: string, x = 0, y = 0) =>
    act(() => void element.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }), { dataTransfer: { setData: () => {}, setDragImage: () => {}, items: [], types: [] } })));
  /** id のタブを、ペインの左上からの割合 x・y の所へ運ぶ。離す前に見るものを look で読む */
  function drag(view: View, id: string, pane: PaneId, x: number, y: number, look: () => void = () => {}): void {
    const tab = view.host.querySelector(`[data-layout-panel="${id}"]`)!.closest(".dv-tab")!;
    const body = view.api.groups.find((group) => group.id === pane)!.element.querySelector(".dv-content-container")!;
    const box = boxOf(body);
    const at = [box.x + box.width * x, box.y + box.height * y] as const;
    fire(tab, "dragstart");
    for (const type of ["dragenter", "dragover"]) fire(body, type, ...at);
    look();
    fire(body, "drop", ...at);
    fire(tab, "dragend");
    // Dockview は、つまんだタブの値を dragend の後のタイマーで片付ける
    act(() => void vi.runAllTimers());
  }
  const widen = (view: View, id: string) => drag(view, id, "sub", 0.5, 0.9);
  const narrow = (view: View, id: string) => drag(view, id, "main", 0.5, 0.9);
  const homeOfPanel = ({ api }: View, id: string) => api.getPanel(id)!.group.id;
  const NARROW_BOX = { left: 232, top: 455, width: 464, height: 245 };
  const WIDE_BOX = { ...NARROW_BOX, width: 744 };

  it("ターミナルのタブをサブペインの下の端へ落とすと右端まで広がって 2 つのペインの下に出て、メインペインの下の端へ落とすと元に戻る", () => {
    const view = open("desktop");
    const shell = openShell(view);
    expect(paneBox(view, "terminal")).toEqual(NARROW_BOX);
    widen(view, shell);
    expect(paneBox(view, "terminal")).toEqual(WIDE_BOX);
    expect([paneBox(view, "main"), paneBox(view, "sub")]).toEqual([{ left: 232, top: 0, width: 464, height: 455 }, { left: 696, top: 0, width: 280, height: 455 }]);
    narrow(view, shell);
    expect([paneBox(view, "terminal"), paneBox(view, "sub")]).toEqual([NARROW_BOX, { left: 696, top: 0, width: 280, height: HEIGHT }]);
    expect(homeOfPanel(view, shell)).toBe("terminal");
  });

  it.each([["出ている", true], ["出ていない", false]] as const)("ターミナルペインが%sとき、ほかのペインのタブも、下の端へ落とした側の形のターミナルペインに入る", (_name, shown) => {
    const view = open("desktop");
    view.show({ settings: true });
    if (shown) openShell(view);
    widen(view, "settings");
    expect([homeOfPanel(view, "settings"), paneBox(view, "terminal")]).toEqual(["terminal", WIDE_BOX]);
    // 設定をメインペインに戻してから、メインペインの下の端へ落とす
    drag(view, "settings", "main", 0.5, 0.5);
    expect([homeOfPanel(view, "settings"), paneBox(view, "terminal")]).toEqual(["main", shown ? WIDE_BOX : null]);
    narrow(view, "settings");
    expect([homeOfPanel(view, "settings"), paneBox(view, "terminal")]).toEqual(["terminal", NARROW_BOX]);
  });

  it("下の端より上へ落とすと落とした先のペインのタブになり、ターミナルペインの上へ落としたときと「⋯」で移したときは形を替えない", () => {
    const view = open("desktop");
    view.show({ settings: true });
    widen(view, openShell(view));
    for (const pane of ["sub", "main"] as const) {
      drag(view, "settings", pane, 0.5, 0.7);
      expect([homeOfPanel(view, "settings"), paneBox(view, "terminal")]).toEqual([pane, WIDE_BOX]);
    }
    drag(view, "settings", "terminal", 0.5, 0.9);
    expect([homeOfPanel(view, "settings"), paneBox(view, "terminal")]).toEqual(["terminal", WIDE_BOX]);
    drag(view, "settings", "main", 0.5, 0.5);
    act(() => view.api.getPanel("settings")!.api.setActive());
    const items = menuOf(view.host, "settings");
    // 形を替える項目は無い
    expect(items).toEqual(["move-to-sub", "move-to-terminal", "maximize", "close", "reset"]);
    click(view.host.querySelector('[data-control="move-to-terminal"]'));
    expect([homeOfPanel(view, "settings"), paneBox(view, "terminal")]).toEqual(["terminal", WIDE_BOX]);
  });

  it("下の端の上にいる間は、落とした後のターミナルペインと同じ位置と大きさの枠に、形の名前を示す。端から離れると引っ込める", () => {
    const view = open("desktop");
    const shell = openShell(view);
    const frame = view.host.querySelector<HTMLElement>(".nd-drop-frame")!;
    const shown = () => (frame.hidden ? null : { name: frame.textContent, box: Object.fromEntries((["left", "top", "width", "height"] as const).map((side) => [side, Number.parseFloat(frame.style[side])])) });
    expect(shown()).toBeNull();
    drag(view, shell, "sub", 0.5, 0.9, () => expect(shown()).toEqual({ name: "ターミナルペイン（右端まで）", box: WIDE_BOX }));
    expect(paneBox(view, "terminal")).toEqual(WIDE_BOX);
    // 進捗だけだったサブペインは消え、サイドバーが覚えた幅に戻り、残りがメインペインとその下のターミナルペインになる
    const alone = { ...NARROW_BOX, left: 270, width: 706 };
    drag(view, "progress", "main", 0.5, 0.9, () => expect(shown()).toEqual({ name: "ターミナルペイン（メインペインの下だけ）", box: alone }));
    expect(paneBox(view, "terminal")).toEqual(alone);
    drag(view, "progress", "main", 0.5, 0.5, () => expect(shown()).toBeNull());
  });

  it("閉じて開き直しても、読み込み直しても、選んだ形と大きさに戻る", async () => {
    // 人が境目で決めた高さを覚えている
    keepSizes(() => window.localStorage, { terminal: 180 });
    const again = open("desktop");
    const wide = { left: 232, top: 520, width: 744, height: 180 };
    const shell = openShell(again);
    widen(again, shell);
    expect(paneBox(again, "terminal")).toEqual(wide);
    act(() => again.api.removePanel(again.api.getPanel("progress")!));
    expect(paneBox(again, "main")).toEqual({ left: 270, top: 0, width: 706, height: 520 });
    again.show({ progress: false });
    again.show({ progress: true });
    expect([paneBox(again, "sub"), paneBox(again, "terminal")]).toEqual([{ left: 696, top: 0, width: 280, height: 520 }, wide]);
    act(() => closeTerminalPanel(shell));
    expect([paneBox(again, "terminal"), paneBox(again, "sub")]).toEqual([null, { left: 696, top: 0, width: 280, height: HEIGHT }]);
    openShell(again);
    expect(paneBox(again, "terminal")).toEqual(wide);
    // ターミナルのほかのタブも置いた形で、読み込み直す
    drag(again, "progress", "terminal", 0.5, 0.5);
    drag(again, "progress", "main", 0.9, 0.5);
    await act(async () => {});
    unmountAll();
    // 読み込み直すと、開いているターミナルの一覧はメモリごと消える
    closeShells();
    const last = open("desktop");
    expect([paneBox(last, "main"), paneBox(last, "sub")]).toEqual([{ left: 232, top: 0, width: 464, height: HEIGHT }, { left: 696, top: 0, width: 280, height: HEIGHT }]);
    openShell(last);
    expect(paneBox(last, "terminal")).toEqual(wide);
  });

  it("形を替えても、会話の書きかけと、ターミナルの描き先の中身を作り直さず、プレビューのタブも固定しない", () => {
    const view = open("desktop");
    const shell = openShell(view);
    view.go("/p/prj_1/docs?doc=doc_1");
    moveTo(view.api, "document:prj_1?doc=doc_1", "sub");
    act(() => view.api.getPanel("document:prj_1?doc=doc_1")!.api.updateParameters({ preview: true }));
    act(() => view.api.getPanel(CHAT)!.api.setActive());
    const draft = view.host.querySelector<HTMLTextAreaElement>('[name="draft"]')!;
    draft.value = "書きかけ";
    const output = document.createElement("pre");
    output.textContent = "$ npm test";
    view.api.getPanel(shell)!.group.element.querySelector(".nd-slot [data-panel-host], .nd-slot > *")!.append(output);
    for (const change of [widen, narrow]) {
      change(view, shell);
      expect(view.host.querySelector('[name="draft"]')).toBe(draft);
      expect(draft.value).toBe("書きかけ");
      expect(view.api.getPanel(shell)!.group.element.contains(output)).toBe(true);
      expect(view.api.getPanel("document:prj_1?doc=doc_1")!.params?.["preview"]).toBe(true);
    }
  });

  it("「初めの配置に戻す」で、メインペインの下だけの形に戻り、次に開くターミナルもその形で出る", () => {
    const view = open("desktop");
    const shell = openShell(view);
    widen(view, shell);
    act(() => view.dock.reset());
    expect([paneBox(view, "terminal"), homeOfPanel(view, shell)]).toEqual([NARROW_BOX, "terminal"]);
    act(() => closeTerminalPanel(shell));
    openShell(view);
    expect(paneBox(view, "terminal")).toEqual(NARROW_BOX);
  });

  it("広げた形でサブペインが空なら、メインペインの右の端で上の段に現れ、ターミナルペインの右の端では現れない", () => {
    const view = open("desktop");
    view.show({ settings: true });
    widen(view, openShell(view));
    drag(view, "progress", "main", 0.5, 0.5);
    expect(paneBox(view, "sub")).toBeNull();
    expect(paneBox(view, "main")).toMatchObject({ left: 270, width: 706 });
    drag(view, "settings", "terminal", 0.95, 0.5);
    expect([paneBox(view, "sub"), homeOfPanel(view, "settings")]).toEqual([null, "terminal"]);
    drag(view, "progress", "main", 0.95, 0.4);
    expect([paneBox(view, "sub"), paneBox(view, "terminal")]).toEqual([{ left: 696, top: 0, width: 280, height: 455 }, WIDE_BOX]);
  });

  it("広げた形を選んだ後でも 2 列の形は 2 つのペインのままで、1024 px 以上に戻すと広げた形に戻る", async () => {
    const view = open("desktop");
    const shell = openShell(view);
    widen(view, shell);
    await act(async () => {});
    view.show({ form: "tablet" });
    expect(view.groups()).toEqual([["side"], expect.arrayContaining([CHAT, "progress", shell])]);
    expect(view.groups()).toHaveLength(2);
    view.show({ form: "desktop" });
    expect(paneBox(view, "terminal")).toEqual(WIDE_BOX);
  });
});

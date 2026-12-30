// @vitest-environment jsdom
import { act } from "react";
import { type Location, type NavigateFunction, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { documentUrlOf, urlTextOf } from "../src/screens/documents/document-url.ts";
import { type DockPanels, type DockPlaces, isSessionPath, NO_PLACES } from "../src/screens/frame/dock-places.ts";
import { createPanelDock } from "../src/screens/frame/panel-dock.ts";
import { usePanelHosts } from "../src/screens/frame/panel-hosts.tsx";
import { PanelLayout } from "../src/screens/frame/panel-layout.tsx";
import type { SessionFiles } from "../src/screens/local/editor-connection.ts";
import { closeOpenFile, openFilesOf } from "../src/screens/local/editor-open-files.ts";
import type { LayoutForm, RoutedKind, TalkTarget } from "../src/ui/panels.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// タブを選ぶか閉じたときに移る URL と、枠へ知らせること（docs/nd-factory/panel-layout.md の「URL と戻る」）。期待値は、PanelLayout を分ける前の動きを写した

const TALK = "/m/mch_1/c/dev-0/sessions/organizer-1";
const OTHER = "/m/mch_1/c/dev-0/sessions/organizer-2";
const CHAT = "chat:mch_1/dev-0/organizer-1";
const OTHER_CHAT = "chat:mch_1/dev-0/organizer-2";
const DETAIL = "waiting:approval:a1";
const HOME = "/";
const docPath = (n: number) => `/p/prj_1/docs?doc=doc_${n}`;
const docId = (n: number) => `document:prj_1?doc=doc_${n}`;
const placeOf = (pathname: string, search = "") => ({ pathname, search, state: null, key: "" });
const idsAt = (pathname: string) => ({ machine_id: "mch_1", container_id: "dev-0", session_id: pathname.split("/").at(-1)! });

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
const forgets: (() => void)[] = [];
afterEach(() => {
  unmountAll();
  for (const forget of forgets.splice(0)) forget();
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

/** start の URL で配置を描く。URL は、本物の枠と同じくルーターから読む */
function open(start: string, { form = "desktop", waiting = false }: { form?: LayoutForm; waiting?: boolean } = {}) {
  const dock = createPanelDock();
  const calls = { closed: [] as string[], left: [] as [string, string | null][], focused: [] as string[], routed: [] as [RoutedKind, TalkTarget][], documents: [] as string[] };
  let location!: Location;
  let go: NavigateFunction = () => {};
  function Layout({ focus }: { focus: "talk" | RoutedKind }) {
    const hosts = usePanelHosts();
    location = useLocation();
    go = useNavigate();
    const url = documentUrlOf(urlTextOf(location));
    const documentUrl = url === null || url.id === null ? null : { ...url, id: url.id };
    const talk = isSessionPath(location.pathname);
    const onEditor = location.search.includes("panel=editor");
    const places: DockPlaces = { ...NO_PLACES, url: onEditor ? "files:dev-0" : location.search.includes("panel=progress") ? "progress" : null, talk: talk ? location.pathname : null, progress: talk ? placeOf(location.pathname, "?panel=progress") : null, details: waiting ? { [DETAIL]: placeOf("/approvals") } : {} };
    const panels: DockPanels = { places, offer: () => {}, reopen: () => {}, close: (id) => void calls.closed.push(id), drop: () => {}, togglePin: () => {}, leave: (path, next) => void calls.left.push([path, next]), restore: () => {} };
    return (
      <PanelLayout
        form={form}
        hosts={hosts}
        dock={dock}
        sideOpen
        sideKind="session"
        widths={{ session: 270, dock: 360 }}
        panels={panels}
        session={talk ? idsAt(location.pathname) : null}
        documentUrl={documentUrl}
        onDocumentClosed={(id) => void calls.documents.push(id)}
        page={!talk && documentUrl === null}
        pageTitle="ホーム"
        bodies={{ chat: () => <main tabIndex={-1} />, nameOf: ({ session_id }) => (session_id === "organizer-1" ? "進行役" : null), currentOf: (ids) => ids, linksKnown: true, hasDraft: () => false, document: () => null, detailTitleOf: () => null }}
        onSideWidth={() => {}}
        routedOpen={{ settings: true, help: false }}
        focus={focus}
        onFocus={(target) => void calls.focused.push(target)}
        onCloseRouted={(kind, next) => void calls.routed.push([kind, next])}
        onRoutedShown={() => {}}
        onDetailShown={() => {}}
        fileLabels={new Map()}
        onPlaced={() => {}}
      />
    );
  }
  const { host, rerender } = render(<Layout focus="talk" />, {}, start);
  const api = dock.state.api!;
  const tab = (id: string) => host.querySelector(`[data-layout-panel="${id}"]`)!;
  return {
    api,
    calls,
    at: () => ({ url: `${location.pathname}${location.search}`, state: location.state as unknown }),
    go: (to: string) => act(() => void go(to)),
    focusOn: (focus: "talk" | RoutedKind) => rerender(<Layout focus={focus} />),
    select: (id: string) => act(() => api.getPanel(id)!.api.setActive()),
    pin: (id: string) => act(() => api.getPanel(id)!.api.updateParameters({ preview: false })),
    close: (id: string) => click(tab(id).querySelector(".dv-default-tab-action")),
    press: (id: string, key: string) => act(() => void tab(id).closest(".dv-tab")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))),
    ids: () => api.panels.map((panel) => panel.id),
    titles: () => Object.fromEntries(api.panels.map((panel) => [panel.id, panel.title])),
  };
}

const LIST = { url: HOME, state: { showList: true } };
const FOCUS_MOVED = { panelFocus: true };
const BY_FOCUS = { stay: true, byFocus: true };

describe("タブを閉じた後の URL", () => {
  it("URL の会話を閉じると、残った会話へ移り、最後の 1 つを閉じると一覧へ移る", () => {
    const view = open(TALK);
    view.pin(CHAT);
    view.go(OTHER);
    view.close(OTHER_CHAT);
    expect(view.at()).toEqual({ url: TALK, state: null });
    expect(view.calls.left).toEqual([[OTHER, TALK]]);
    view.press(CHAT, "Delete");
    expect(view.at()).toEqual(LIST);
    expect(view.calls.left.at(-1)).toEqual([TALK, null]);
    expect(view.ids()).not.toContain(CHAT);
  });

  it("URL の指していない会話を閉じても、URL を変えない", () => {
    const view = open(TALK);
    view.pin(CHAT);
    view.go(OTHER);
    view.close(CHAT);
    expect(view.at().url).toBe(OTHER);
    expect(view.ids()).not.toContain(CHAT);
  });

  it("URL の文書を閉じると、残った文書か会話へ移り、何も無ければ一覧へ移る", () => {
    const view = open(docPath(1));
    view.pin(docId(1));
    view.go(docPath(2));
    view.close(docId(2));
    expect(view.at()).toEqual({ url: docPath(1), state: FOCUS_MOVED });
    view.go(TALK);
    view.go(docPath(1));
    view.close(docId(1));
    expect(view.at()).toEqual({ url: TALK, state: null });
    expect(view.calls.documents).toEqual([docId(2), docId(1)]);
    const alone = open(docPath(1));
    alone.close(docId(1));
    expect(alone.at()).toEqual(LIST);
  });

  it("詳細のタブを閉じる操作は枠へ渡し、ページのタブは Delete でも閉じない", () => {
    const view = open(HOME, { waiting: true });
    view.press(DETAIL, "Backspace");
    expect(view.calls.closed).toEqual([DETAIL]);
    view.press("page", "Delete");
    expect(view.ids()).toContain("page");
  });

  it.each([
    { name: "会話", start: TALK, next: idsAt(TALK) },
    { name: "文書", start: docPath(1), next: { to: docPath(1), state: FOCUS_MOVED } },
    { name: "ページ", start: HOME, next: "page" },
  ])("設定のタブを閉じると、前に見ていた$nameを次に見るものとして枠へ渡す", ({ start, next }) => {
    const view = open(start);
    view.focusOn("settings");
    view.close("settings");
    expect(view.calls.routed).toEqual([["settings", next]]);
  });

  it("設定を見ている間に最後の会話を閉じると、案内のページを置き、設定を選んだままにする", () => {
    const view = open(TALK);
    view.focusOn("settings");
    view.go(HOME);
    view.close(CHAT);
    expect(view.ids()).toContain("page");
    expect(view.api.activePanel?.id).toBe("settings");
  });
});

describe("タブを選んだときの URL", () => {
  it("文書と会話の間は URL を置き換え、進捗へは会話の URL に印を付けて移る", () => {
    const view = open(TALK);
    view.go(docPath(1));
    view.select(CHAT);
    expect(view.at()).toEqual({ url: TALK, state: null });
    view.select(docId(1));
    expect(view.at()).toEqual({ url: docPath(1), state: FOCUS_MOVED });
    view.select(CHAT);
    view.select("progress");
    expect(view.at()).toEqual({ url: `${TALK}?panel=progress`, state: BY_FOCUS });
  });

  it("2 列の形で、同じペインの進捗から会話へ戻ると、URL も会話にする", () => {
    const view = open(TALK, { form: "tablet" });
    view.select("progress");
    expect(view.at().url).toBe(`${TALK}?panel=progress`);
    view.select(CHAT);
    expect(view.at()).toEqual({ url: TALK, state: BY_FOCUS });
  });

  it("設定とページの間は URL を変えず、選んだものを枠へ知らせる", () => {
    const view = open(HOME);
    view.select("settings");
    expect(view.calls.focused).toEqual(["settings"]);
    view.focusOn("settings");
    view.select("page");
    expect(view.calls.focused).toEqual(["settings", "page"]);
    expect(view.at().url).toBe(HOME);
  });
});

it("タブの題は、会話の名前・種類の名前・ページの題にする", () => {
  const view = open(TALK, { waiting: true });
  view.pin(CHAT);
  view.go(OTHER);
  expect(view.titles()).toEqual({ side: "セッション", [CHAT]: "進行役", [OTHER_CHAT]: "セッション", progress: "進捗", settings: "設定", [DETAIL]: "承認待ちの詳細" });
  view.go(HOME);
  expect(view.titles()["page"]).toBe("ホーム");
});

describe("ファイルのタブ", () => {
  /** 作業場所のファイルを、いつも同じ中身で答える偽の接続で開く */
  async function openFile(path: string) {
    const files = {
      place: { machine_id: "mch_1", session_id: "dev-0" },
      getState: () => ({ opened: true, linked: true, others: [], changed: new Set<string>() }),
      subscribe: () => () => {},
      listen: () => {},
      mark: () => {},
      set onForget(forget: () => void) {
        forgets.push(forget);
      },
      request: () => Promise.resolve({ ok: true, content: "a", sha256: "0" }),
    };
    const store = openFilesOf(files as unknown as SessionFiles);
    await act(() => store.open({ target: { path, line: null, issue: null }, preview: false, talk: TALK }, { issue: null, candidates: [{ path, place: "main" }] }));
    return store.list().find((file) => file.path === path)!.id;
  }

  it("開くとタブを足して前に出し、選ぶと URL をエディターにする。閉じると隣のタブの URL へ移る", async () => {
    const view = open(TALK);
    const id = await openFile("a.md");
    expect(view.api.activePanel?.id).toBe(id);
    view.select(CHAT);
    view.select(id);
    expect(view.at()).toEqual({ url: `${TALK}?panel=editor`, state: BY_FOCUS });
    act(() => closeOpenFile(id));
    expect(view.ids()).not.toContain(id);
    expect(view.at()).toEqual({ url: TALK, state: BY_FOCUS });
  });

  it("文書を見ている間に、そのタブの「×」で閉じても、URL を変えない", async () => {
    const view = open(TALK);
    const id = await openFile("a.md");
    view.go(docPath(1));
    view.close(id);
    expect(view.ids()).not.toContain(id);
    expect(view.at().url).toBe(docPath(1));
  });
});

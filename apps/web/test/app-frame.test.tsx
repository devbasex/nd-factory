import type { EditorFileReply, EditorFileRequest } from "@nd-factory/core/editor-files";
import { act, use, useState } from "react";
import { type NavigateFunction, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocumentListContext, urlTextOf } from "../src/screens/documents/document-url.ts";
import { DetailTabContext } from "../src/screens/frame/detail-tab.ts";
import { FileSearchContext } from "../src/screens/frame/file-search.ts";
import { PanelDockContext } from "../src/screens/frame/panel-dock.ts";
import type { SidePane } from "../src/screens/frame/side-pane.ts";
import { forgetSessionFiles, type SessionFiles } from "../src/screens/local/editor-connection.ts";
import { openFilesOf } from "../src/screens/local/editor-open-files.ts";
import { usePlace } from "../src/screens/shared/place.tsx";
import { AppFrame, type AppFrameProps } from "../src/ui/app-frame.tsx";
import type { FrameSessions } from "../src/ui/frame/frame-chat.tsx";
import type { FrameDocuments } from "../src/ui/frame/frame-documents.tsx";
import type { RoutedPanels } from "../src/ui/frame/frame-routed.tsx";
import { PANELS_MEDIA, type SideKindId } from "../src/ui/panels.ts";
import { PageTitleContext } from "../src/ui/top-bar.tsx";
import { render, unmountAll, until } from "./support/render.tsx";

// 枠（src/ui/app-frame.tsx）が、URL と幅に応じて、どの領域に何を描き、サイドバーを何に替えるか。
// 現状固定テスト（#2967）。期待値は、枠を領域ごとに分ける前の出力である。見え方とつまむ操作は e2e（frame.spec.ts・dock-panels.spec.ts など）が見る

const TALK = "/m/mch_1/c/ses_1/sessions/claude-1";
const DOC = "/p/prj_1/docs?doc=doc_1";
const DOC_LIST = "/p/prj_1/docs";
const RUN = `${TALK}?panel=run&repo=acme/app&name=%231`;
const TEST = `${TALK}?panel=test&repo=acme/app&id=t1`;
const NO_ROUTED: RoutedPanels = { bodies: { settings: null, help: null }, focus: "talk", onFocus: () => {}, onClose: () => {} };

/** ファイルのタブの置き場を片付ける口 */
const forgets: (() => void)[] = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(() => {
  unmountAll();
  for (const forget of forgets.splice(0)) forget();
  forgetSessionFiles();
  window.localStorage.clear();
  Reflect.deleteProperty(window, "matchMedia");
  vi.unstubAllGlobals();
});

/** パネルの配置で描く幅（1024 px 以上）にする。jsdom は matchMedia を持たない */
function widen(): void {
  const matchMedia = (query: string) => ({ matches: query === PANELS_MEDIA, media: query, addEventListener: () => {}, removeEventListener: () => {} });
  Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true, writable: true });
}

type Shown = { start: string; side?: { open: boolean; kind: SideKindId }; props?: Partial<AppFrameProps>; routed?: Partial<Omit<RoutedPanels, "bodies">> & { bodies?: Partial<RoutedPanels["bodies"]> } };

/** 枠を描く。中身はどれも、自分が何かと、渡された値だけを出す */
function open({ start, side = { open: true, kind: "session" }, props = {}, routed = {} }: Shown) {
  const shows: SideKindId[] = [];
  const chosen: string[] = [];
  const seen: { list: Parameters<FrameDocuments["list"]>[0] | null; files: Parameters<FrameSessions["files"]>[0] | null } = { list: null, files: null };
  const at: { go: NavigateFunction; url: string; state: unknown; openList: ((to: string) => boolean) | null; search: { open: () => void; take: () => boolean } | null; dock: boolean; gone: () => void; named: (title: string | null) => void } = { go: () => {}, url: "", state: null, openList: null, search: null, dock: false, gone: () => {}, named: () => {} };

  function Probe({ name }: { name: string }) {
    const place = usePlace();
    const tab = use(DetailTabContext);
    if (tab !== null) Object.assign(at, tab);
    return <p data-probe={name} data-title={use(PageTitleContext)}>{`${place.pathname}${place.search}`}</p>;
  }
  function Contexts() {
    at.openList = use(DocumentListContext);
    at.search = use(FileSearchContext);
    at.dock = use(PanelDockContext) !== null;
    return null;
  }
  const sessions = (page: boolean): FrameSessions => ({
    page,
    render: (ids) => <Probe name={`chat ${ids.session_id}`} />,
    waiting: () => <Probe name="waiting" />,
    run: (path) => <Probe name={`run ${path}`} />,
    test: (path) => <Probe name={`test ${path}`} />,
    detailTitleOf: () => null,
    waitingList: () => <Probe name="waitingList" />,
    files: (given) => {
      seen.files = given;
      return <Probe name={`files ${given.kind}`} />;
    },
    file: (id, name) => <Probe name={`file ${id.split(":")[0]} ${name}`} />,
    terminal: ({ id }) => <Probe name={`terminal ${id}`} />,
    nameOf: () => "決済の改修",
    currentOf: (ids) => ids,
    linksKnown: true,
    hasScenarios: () => false,
    hasDraft: () => false,
    pageTitle: "ページ",
  });
  function Frame({ given }: { given: Shown["routed"] }) {
    const location = useLocation();
    at.go = useNavigate();
    at.url = urlTextOf(location);
    at.state = location.state;
    const [pane, setPane] = useState(side);
    const sidePane: SidePane = {
      ...pane,
      width: 270,
      setWidth: () => {},
      toggle: () => {},
      show: (kind) => {
        shows.push(kind);
        setPane({ open: true, kind });
      },
    };
    const isDocument = location.pathname === "/p/prj_1/docs";
    const documents: FrameDocuments = {
      current: isDocument ? at.url : null,
      choice: { open: ({ to }) => void chosen.push(to) },
      render: (projectId) => <Probe name={`document ${projectId}`} />,
      list: (list) => {
        seen.list = list;
        return <Probe name="documentList" />;
      },
    };
    const isPage = !isDocument && !location.pathname.startsWith("/m/") && location.pathname !== "/approvals";
    return (
      <AppFrame
        view="main"
        teams={null}
        search={null}
        help={null}
        waiting={null}
        newSession={null}
        side={<Probe name="sessions" />}
        bar={null}
        banner={<p data-probe="banner" />}
        toasts={<Contexts />}
        activity={<nav />}
        sidePane={sidePane}
        sessions={sessions(isPage)}
        documents={documents}
        routed={{ ...NO_ROUTED, ...given, bodies: { ...NO_ROUTED.bodies, ...given?.bodies } }}
        {...props}
      >
        <Probe name="page" />
      </AppFrame>
    );
  }
  const { host, rerender } = render(<Frame given={routed} />, {}, start);
  const namesIn = (part: string) => [...host.querySelectorAll<HTMLElement>(`${part} [data-probe]`)].map(({ dataset }) => dataset["probe"]);
  return {
    host,
    at,
    seen,
    shows,
    chosen,
    /** サイドバーに出している中身（いつも残すセッションの一覧を除く） */
    side: () => namesIn(".nd-side").filter((name) => name !== "sessions"),
    /** サイドバーの外に描いた中身 */
    body: () => [...host.querySelectorAll<HTMLElement>("[data-probe]")].filter((one) => one.closest(".nd-side") === null).map(({ dataset }) => dataset["probe"]!).sort(),
    /** 読み飛ばしの行き先（#main）を持つ欄ごとの中身。1 つだけになる */
    main: () => [...host.querySelectorAll("#main")].map((one) => one.querySelector<HTMLElement>("[data-probe]:not([data-probe=banner])")?.dataset["probe"]),
    /** ページの題（h1）を持つ中身 */
    titled: () => [...host.querySelectorAll<HTMLElement>('[data-probe][data-title="true"]')].map(({ dataset }) => dataset["probe"]).filter((name) => name !== "sessions"),
    place: (name: string) => host.querySelector(`[data-probe="${name}"]`)?.textContent,
    /** そのパネルのタブを、中ボタンで押して閉じる */
    close: (id: string) => act(() => void host.querySelector(`[data-layout-panel="${id}"]`)!.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }))),
    go: (to: string) => act(() => void at.go(to)),
    route: (next: Shown["routed"]) => rerender(<Frame given={next} />),
  };
}

/** パネルの配置を読み込み、name の中身を描くまで待つ */
async function openWide(shown: Shown, name: string) {
  widen();
  const frame = open(shown);
  await until(() => expect(frame.body()).toContain(name));
  return frame;
}

/** セッション ses_1 のファイルを 1 つ開く */
async function openFile(): Promise<void> {
  const files = {
    place: { machine_id: "mch_1", session_id: "ses_1" },
    getState: () => ({ opened: true, linked: true, others: [], changed: new Set<string>() }),
    subscribe: () => () => {},
    listen: () => {},
    mark: () => {},
    set onForget(forget: () => void) {
      forgets.push(forget);
    },
    request: async ({ op }: EditorFileRequest) => (op === "read" ? { ok: true, content: "1", sha256: "0" } : { ok: true }) as EditorFileReply,
  };
  await act(async () => openFilesOf(files as unknown as SessionFiles).open({ target: { path: "a.ts", line: null, issue: null }, preview: false, talk: TALK }, { issue: null, candidates: [{ path: "a.ts", place: "main" }] }));
}

describe("1 つずつ出す幅の枠", () => {
  it("パネルの配置の口を渡さず、URL の指す中身だけを本文に描く", () => {
    const frame = open({ start: TALK, props: { activity: null } });
    expect([frame.body(), frame.main(), frame.titled()]).toEqual([["banner", "page"], ["page"], ["page"]]);
    expect([frame.at.dock, frame.at.search, frame.at.openList]).toEqual([false, null, null]);
  });

  it("設定を指す間だけ、ページの代わりに設定を描く", () => {
    const settings = <p data-probe="settings" />;
    const frame = open({ start: "/settings", props: { activity: null }, routed: { bodies: { settings }, focus: "settings" } });
    expect([frame.body(), frame.main()]).toEqual([["banner", "settings"], ["settings"]]);
    frame.route({ bodies: { settings }, focus: "talk" });
    expect([frame.body(), frame.main()]).toEqual([["banner", "page"], ["page"]]);
  });

  it("アクティビティバーの無い幅では、一覧の URL を開いてもサイドバーを替えず、選んだ中身も描かない", () => {
    const frame = open({ start: "/approvals", side: { open: true, kind: "approvals" }, props: { activity: null } });
    frame.go(DOC_LIST);
    expect([frame.shows, frame.chosen, frame.side()]).toEqual([[], [], []]);
  });
});

describe("パネルの配置で描く幅の枠の本文", () => {
  it("ページのルートでは、ページだけを本文に描く", async () => {
    const frame = await openWide({ start: "/" }, "page");
    expect([frame.body(), frame.main(), frame.titled(), frame.at.dock]).toEqual([["banner", "page"], ["page"], ["page"], true]);
  });

  it("会話の URL では会話を本文に描き、ページは描かない。ページへ移ると描き直す", async () => {
    const frame = await openWide({ start: TALK }, "chat claude-1");
    expect([frame.body(), frame.main()]).toEqual([["banner", "chat claude-1"], ["chat claude-1"]]);
    frame.go("/");
    await until(() => expect(frame.main()).toEqual(["page"]));
  });

  it("文書の URL では、文書を本文に描く", async () => {
    const frame = await openWide({ start: DOC }, "document prj_1");
    expect([frame.body(), frame.main(), frame.titled()]).toEqual([["banner", "document prj_1"], ["document prj_1"], ["document prj_1"]]);
  });

  it("会話を渡さない枠では、会話の URL でもページを描く", async () => {
    const frame = await openWide({ start: TALK, props: { sessions: undefined } as Partial<AppFrameProps> }, "page");
    expect([frame.body(), frame.main()]).toEqual([["banner", "page"], ["page"]]);
  });

  it("読んでから文書を決める URL では、ページに描く", async () => {
    const frame = await openWide({ start: "/p/prj_1/docs?ref=pr:1" }, "page");
    expect([frame.body(), frame.main()]).toEqual([["banner", "page"], ["page"]]);
  });
});

describe("詳細のタブ", () => {
  it("承認待ちの詳細だけを開くと、詳細を本文にし、その行の場所を渡す", async () => {
    const frame = await openWide({ start: "/approvals?item=approval:a1" }, "waiting");
    expect([frame.body(), frame.main(), frame.titled()]).toEqual([["banner", "waiting"], ["waiting"], ["waiting"]]);
    expect(frame.place("waiting")).toBe("/approvals?item=approval:a1");
  });

  it.each([
    ["実行", RUN, `run ${TALK}`],
    ["受け入れテスト", TEST, `test ${TALK}`],
  ])("%s の詳細は、会話の横に描き、本文は会話のままにする", async (_name, start, detail) => {
    const frame = await openWide({ start }, detail);
    expect([frame.body(), frame.main()]).toEqual([["banner", "chat claude-1", detail].sort(), ["chat claude-1"]]);
  });

  it("会話を閉じて実行の詳細だけが残ると、詳細を本文にする", async () => {
    const detail = `run ${TALK}`;
    const frame = await openWide({ start: RUN }, detail);
    frame.close("chat:mch_1/ses_1/claude-1");
    await until(() => expect(frame.main()).toEqual([detail]));
    expect(frame.body()).toEqual(["banner", detail]);
  });

  it("中身が題を知らせると、タブの題になる", async () => {
    const frame = await openWide({ start: "/approvals?item=approval:a1" }, "waiting");
    act(() => frame.at.named("設計の承認"));
    expect(frame.host.querySelector('[data-layout-panel="waiting:approval:a1"]')?.textContent).toContain("設計の承認");
  });

  it("行が無いと知らされた詳細は、URL がほかへ移ってから外す", async () => {
    const frame = await openWide({ start: "/approvals?item=approval:a1" }, "waiting");
    act(() => frame.at.gone());
    expect(frame.body()).toContain("waiting");
    frame.go(TALK);
    await until(() => expect(frame.body()).toEqual(["banner", "chat claude-1"]));
  });
});

describe("設定とヘルプのパネル", () => {
  const bodies = { settings: <p data-probe="settings" />, help: <p data-probe="help" /> };

  it("URL が指すパネルだけが、本文と帯を持つ", async () => {
    const frame = await openWide({ start: "/settings", routed: { bodies: { settings: bodies.settings }, focus: "settings" } }, "settings");
    expect([frame.main(), frame.host.querySelectorAll("[data-probe=banner]").length, frame.titled()]).toEqual([["settings"], 1, []]);
  });

  it("別のタブの後ろに隠れると、設定は描かず、ヘルプは残す", async () => {
    const frame = await openWide({ start: "/", routed: { bodies, focus: "settings" } }, "settings");
    frame.route({ bodies, focus: "help" });
    await until(() => expect(frame.main()).toEqual(["help"]));
    expect(frame.body()).not.toContain("settings");
    frame.route({ bodies, focus: "settings" });
    await until(() => expect(frame.main()).toEqual(["settings"]));
  });
});

describe("サイドバーの中身", () => {
  it("承認待ちの一覧の URL を開くと、サイドバーを承認待ちの一覧に替え、本文は案内のページにする", async () => {
    const frame = await openWide({ start: "/approvals" }, "page");
    expect([frame.shows, frame.side(), frame.place("waitingList")]).toEqual([["approvals"], ["waitingList"], "/approvals"]);
    expect(frame.main()).toEqual(["page"]);
  });

  it("文書の一覧の URL を開くと、その一覧を選んでサイドバーを文書の一覧に替え、見ていた会話を残す", async () => {
    const frame = await openWide({ start: TALK }, "chat claude-1");
    frame.go(DOC_LIST);
    expect([frame.shows, frame.chosen, frame.side()]).toEqual([["documents"], [DOC_LIST], ["documentList"]]);
    expect(frame.body()).toEqual(["banner", "chat claude-1"]);
    expect(frame.seen.list?.talk?.session_id).toBe("claude-1");
  });

  it.each(["approvals", "documents", "workspace", "search"] as const)("畳んだサイドバーの %s は描かない", async (kind) => {
    const frame = await openWide({ start: TALK, side: { open: false, kind } }, "chat claude-1");
    expect([frame.side(), frame.seen]).toEqual([[], { list: null, files: null }]);
  });

  it.each(["workspace", "search"] as const)("%s を出すと、今見ている会話のファイルを描く", async (kind) => {
    const frame = await openWide({ start: TALK, side: { open: true, kind } }, "chat claude-1");
    expect([frame.side(), frame.seen.files?.kind, frame.seen.files?.talk?.session_id]).toEqual([[`files ${kind}`], kind, "claude-1"]);
  });

  it("文書の一覧の口は、一覧の URL だけをサイドバーで開き、URL は変えない", async () => {
    const frame = await openWide({ start: TALK }, "chat claude-1");
    const opened = [DOC_LIST, DOC, "/p/prj_1/docs?ref=pr:1", "/settings"].map((to) => {
      let isOpened: boolean | undefined;
      act(() => void (isOpened = frame.at.openList!(to)));
      return isOpened;
    });
    expect(opened).toEqual([true, false, false, false]);
    expect([frame.chosen, frame.shows, frame.at.url]).toEqual([[DOC_LIST], ["documents"], TALK]);
  });

  it("検索の口は、サイドバーの検索を出し、開くたびに 1 度だけフォーカスを受けさせる", async () => {
    const frame = await openWide({ start: TALK }, "chat claude-1");
    expect(frame.at.search!.take()).toBe(false);
    act(() => frame.at.search!.open());
    expect([frame.shows, frame.side(), frame.at.search!.take(), frame.at.search!.take()]).toEqual([["search"], ["files search"], true, false]);
    act(() => frame.at.search!.open());
    expect(frame.at.search!.take()).toBe(true);
  });
});

describe("最後に見た文書", () => {
  const documents = { open: true, kind: "documents" } as const;

  it("会話へ移っても覚え、文書のタブを閉じると忘れる", async () => {
    const frame = await openWide({ start: DOC, side: documents }, "document prj_1");
    frame.go(TALK);
    await until(() => expect(frame.body()).toContain("chat claude-1"));
    expect(frame.seen.list?.seen?.to).toBe(DOC);
    frame.close("document:prj_1?doc=doc_1");
    await until(() => expect(frame.seen.list?.seen).toBeNull());
  });

  it("URL が指す文書の版を替えると、フォーカスを動かさずに URL を置き換える", async () => {
    const frame = await openWide({ start: DOC, side: documents }, "document prj_1");
    act(() => frame.seen.list!.onVersion(`${DOC}&ref=v2`));
    expect([frame.at.url, frame.at.state]).toEqual([`${DOC}&ref=v2`, { keepsFocus: true }]);
  });

  it("URL がほかを指す間に版を替えると、URL は変えない", async () => {
    const frame = await openWide({ start: DOC, side: documents }, "document prj_1");
    frame.go(TALK);
    act(() => frame.seen.list!.onVersion(`${DOC}&ref=v2`));
    act(() => frame.seen.list!.onVersion(DOC_LIST));
    expect(frame.at.url).toBe(TALK);
  });
});

describe("ファイルのタブ", () => {
  it("開いているファイルが無いのにエディターの URL を開くと、リポジトリのツリーを出し、URL を会話にする", async () => {
    const frame = await openWide({ start: `${TALK}?panel=editor` }, "chat claude-1");
    expect([frame.shows, frame.side(), frame.at.url, frame.at.state]).toEqual([["workspace"], ["files workspace"], TALK, { stay: true }]);
  });

  it("開いたファイルを会話の前に出しても、会話を開いている間は、ファイルを本文にしない", async () => {
    await openFile();
    const frame = await openWide({ start: `${TALK}?panel=editor`, side: { open: true, kind: "workspace" } }, "file editor 決済の改修");
    expect([frame.shows, frame.body(), frame.main(), frame.at.url]).toEqual([[], ["file editor 決済の改修"], [], `${TALK}?panel=editor`]);
  });

  it("会話を閉じてファイルのタブだけが残ると、ファイルを本文にする", async () => {
    await openFile();
    const frame = await openWide({ start: `${TALK}?panel=editor` }, "file editor 決済の改修");
    frame.close("chat:mch_1/ses_1/claude-1");
    await until(() => expect(frame.main()).toEqual(["file editor 決済の改修"]));
    expect(frame.body()).toEqual(["banner", "file editor 決済の改修"]);
  });

  it("ツリーから、今見ている会話のエディターの URL へ移る", async () => {
    await openFile();
    const frame = await openWide({ start: TALK, side: { open: true, kind: "workspace" } }, "chat claude-1");
    act(() => frame.seen.files!.openEditor());
    expect([frame.at.url, frame.at.state]).toEqual([`${TALK}?panel=editor`, { stay: true }]);
  });
});

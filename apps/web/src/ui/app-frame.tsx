import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useLocation, useNavigate } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { DocumentListContext, documentUrlOf, KEEP_FOCUS, type OpenDocumentUrl, urlTextOf } from "../screens/documents/document-url.ts";
import { useMedia } from "../screens/documents/media.ts";
import { usePanelHosts } from "../screens/frame/panel-hosts.tsx";
import { idsOfPath, isWaitingList, lastDetail, lastDetailTab, openDetailTabs, sideListPlace, useDockPanels } from "../screens/frame/dock-places.ts";
import { FileSearchContext, type FileSearchEntry } from "../screens/frame/file-search.ts";
import { createPanelDock, PanelDockContext, showSideKind } from "../screens/frame/panel-dock.ts";
import { useFileLabels } from "../screens/local/editor-file-label.tsx";
import { lastSeenFile, useOpenFiles } from "../screens/local/editor-open-files.ts";
import { withoutPanel, withPanel } from "../screens/local/side-panel.tsx";
import { PlaceContext } from "../screens/shared/place.tsx";
import { FrameBody } from "./frame/frame-body.tsx";
import { chatBodies, type FrameSessions } from "./frame/frame-chat.tsx";
import { documentBodies, type FrameDocuments } from "./frame/frame-documents.tsx";
import { FrameFile } from "./frame/frame-file.tsx";
import { FrameHeader, type FrameHeaderProps } from "./frame/frame-header.tsx";
import { FrameHosts } from "./frame/frame-hosts.tsx";
import { FrameRun } from "./frame/frame-run.tsx";
import { FrameRouted, type RoutedPanels } from "./frame/frame-routed.tsx";
import { FrameSide, type FrameSideProps } from "./frame/frame-side.tsx";
import { FrameWaiting } from "./frame/frame-waiting.tsx";
import { byRoutedKind, containerOfFiles, type DetailTabId, type EditorPanelId, isSessionFilesId, isTalkDetailId, isTestPanelId, PANELS_MEDIA, ROUTED_KINDS, STACKED_MEDIA } from "./panels.ts";
import { PageTitleContext } from "./top-bar.tsx";

// 枠の領域（ヘッダー・サイドバー・設定とヘルプ・チャットのタブ・文書のパネル・承認待ちの詳細・実行の詳細・ファイルのタブ）は frame/ に 1 領域 1 ファイルで置き、受け取る値の型も領域のファイルが持つ。
// このファイルは、領域の置き場所と、領域をまたぐ状態（幅・描き先・フォーカス）だけを持つ

export type AppFrameProps = FrameHeaderProps & FrameSideProps & {
  // スマートフォンの幅で出すもの。list は左の列（一覧）も、main はページだけを出す
  view: "list" | "main";
  // 下端の帯。出す値が無ければ null
  bar: ReactNode;
  banner?: ReactNode;
  // トーストの置き場。「ほか N 件」からパネルを開けるよう、パネルの配置の口の中に描く
  toasts?: ReactNode;
  // 設定とヘルプのパネル（docs/nd-factory/panel-layout.md の「設定のパネル」・docs/nd-factory/help.md の「開き方」）。
  // パネルの配置で描かない幅では、URL がそのパネルを指す間だけ children の代わりに描く
  routed?: RoutedPanels | null;
  sessions?: FrameSessions;
  documents?: FrameDocuments;
  children: ReactNode;
};

// 枠。上のヘッダー・左の列・ページ・下端の帯を置く。幅ごとの並べ方は CSS が変え、広い幅（PANELS_MEDIA）では左の列・ページ・文書・会話の横のパネルをパネルの配置に描く（web-navigation.md の「ナビゲーション」）
export function AppFrame(props: AppFrameProps) {
  // 領域だけが使う値はここで取り出さず、props のまま領域へ渡す。領域に値を足すときは、その領域のファイルだけを変える
  const { view, sidePane, activity, bar, banner, toasts, routed = null, sessions, documents, children } = props;
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const paneled = useMedia(PANELS_MEDIA);
  const form = useMedia(STACKED_MEDIA) ? "tablet" : "desktop";
  const hosts = usePanelHosts();
  const [dock] = useState(createPanelDock);
  const tabbed = paneled && sessions !== undefined;
  const panels = useDockPanels(tabbed, sessions?.hasScenarios);
  const dockPanels = useMemo(() => ({ ...panels, hosts }), [panels, hosts]);
  const shownDock = paneled ? dock : null;
  // パネルの配置が描き先を付け終えたか。付ける前の描き先は文書の外にあるので、それまで中身を描かない
  const [placed, setPlaced] = useState(false);
  // 知らせの帯は、URL が指すパネルの本文の上に出す。同じペインの選んでいないタブは文書から外れるので、隠れたパネルに出すと見えない
  const routedFocused = routed !== null && routed.focus !== "talk";
  // 設定のパネルが見えているか。URL が会話を指している間の設定（前に開いた URL のまま残した中身）は、見えている間だけ描く。
  // 見えないパネルは描かず（docs/nd-factory/panel-layout.md の「見えないパネル」）、隠れた設定が自分の操作の続きで URL を移すなどの動きをしない。
  // 会話のタブの部品は隠れている間も残り、つながらない間も戻れば同じ会話を出す
  // ヘルプは読むだけなので、隠れている間も残し、読んでいた文書と位置を保つ
  const [routedShown, setRoutedShown] = useState(() => byRoutedKind(() => true));
  const body = (
    <FrameBody owner={!routedFocused} banner={banner}>
      {children}
    </FrameBody>
  );
  const drawn = !paneled || placed;
  // パネルの配置では、会話はチャットのタブが、文書は文書のパネルが、承認待ち・問い合わせは承認待ちの詳細のパネルが描くので、ページにはほかのルートだけを描く
  const openUrlOf = (to: string): OpenDocumentUrl | null => {
    const url = documentUrlOf(to);
    return url === null || url.id === null ? null : { ...url, id: url.id };
  };
  const documentUrl = paneled && documents !== undefined && documents.current !== null ? openUrlOf(documents.current) : null;
  // 今の URL が文書のルートなら、その読み方。文書を指さない URL は、サイドバーの文書の一覧を開く
  const here = tabbed ? documentUrlOf(urlTextOf(location)) : null;
  const documentList = here !== null && !here.names;
  // 最後に見た文書。サイドバーの文書の一覧で、この行に印を付ける。key は、それを見た URL の履歴の値で、閉じた文書を同じ URL から覚え直さない
  const [seen, setSeen] = useState<{ key: string | null; url: OpenDocumentUrl | null }>({ key: null, url: null });
  const opened = here === null ? null : openUrlOf(here.to);
  if (opened !== null && seen.key !== location.key) setSeen({ key: location.key, url: opened });
  const waitingList = isWaitingList(location);
  // 承認待ちと文書の一覧の URL は、覚えた配置のままサイドバーに出す。会話も承認待ちの詳細も文書も開いていなければ、ページに一覧から選ぶ案内を出す。
  // 読んでから文書を決める URL は、決まるまでページに出す
  const nothingOpen = panels.places.talk === null && lastDetail(panels.places) === null && seen.url === null;
  const page = !tabbed || sessions.page || here?.settles === true || ((waitingList || documentList) && nothingOpen);
  const talk = panels.places.talk === null ? null : idsOfPath(panels.places.talk);
  // ページの描き先が、パネルの配置に付いているか。会話・文書・承認待ちの詳細を開いている間はページのタブを外すので、ほかのルートへ移るたびに、付け直すまで描かない。
  // 設定かヘルプのパネルにフォーカスがある間は、会話のペインも文書のパネルも空なら案内のページを置くので、付いていれば描く
  const [pagePlaced, setPagePlaced] = useState(false);
  const pageOpen = page || routedFocused;
  if (!pageOpen && pagePlaced) setPagePlaced(false);
  const pageBody = !pageOpen || (paneled && !pagePlaced) ? null : body;
  // 詳細のタブ（承認待ちの詳細・実行の詳細・受け入れテストの詳細）の題（中身が読めたもの）と、ファイルのタブも含めて見えているか。見えたことの無いタブは中身を描かず、依頼も読まない
  const [detailTitles, setDetailTitles] = useState<Readonly<Partial<Record<DetailTabId, string | null>>>>({});
  const [detailShown, setDetailShown] = useState<Readonly<Partial<Record<DetailTabId | EditorPanelId, boolean>>>>({});
  const bodies = { ...chatBodies(sessions, banner, dockPanels, detailTitles), ...documentBodies(documents, banner, talk) };
  // 承認待ちの一覧は、サイドバーに出している間だけ描いて読む。アクティビティバーの無い幅では、選んだ中身を使わない
  const listShown = activity !== null && sidePane.open && sidePane.kind === "approvals";
  const listPlace = sideListPlace(panels.places);
  // 承認待ちの一覧の URL を開くたびに、サイドバーをその一覧に替える。配置を描く幅では、最大化したペインの後ろのサイドバーを見せられるよう、配置を結んでから替える
  const opensList = activity !== null && waitingList && drawn;
  useEffect(() => {
    if (opensList) showSideKind(shownDock, sidePane, "approvals");
  }, [opensList, location.key]);
  // 文書の一覧も同じく、サイドバーに出している間だけ描いて読み、文書を指さない R22 の URL を開くたびに、サイドバーをその一覧に替える
  const documentChoice = documents?.choice;
  const documentsShown = activity !== null && sidePane.open && sidePane.kind === "documents";
  const openDocumentList = (to: string): boolean => {
    const url = documentUrlOf(to);
    // Pull Request の版は、その文書も開くので、URL を開く
    if (url === null || url.names || url.settles) return false;
    documentChoice?.open(url);
    showSideKind(shownDock, sidePane, "documents");
    return true;
  };
  const listOpener = useRef(openDocumentList);
  listOpener.current = openDocumentList;
  const [openList] = useState(() => (to: string) => listOpener.current(to));
  const opensDocuments = activity !== null && documentList && drawn;
  useEffect(() => {
    if (!opensDocuments) return;
    documentChoice?.open(here!);
    showSideKind(shownDock, sidePane, "documents");
  }, [opensDocuments, location.key]);
  // 印の付いた文書を、同じタブのまま一覧で選んだ版に替える。URL がその文書を指していれば、URL の版も置き換える。フォーカスは一覧に残し、隠れている文書を前に出さない
  const retarget = (to: string) => {
    const url = openUrlOf(to);
    if (url === null) return;
    if (opened?.id === url.id) return void navigate(to, { replace: true, state: KEEP_FOCUS });
    dock.retargetDocument(url.id, to);
  };
  // 今見ている会話のセッションのエディターの URL へ移る。どのファイルのタブを出すかは、開いているファイルの置き場が決める
  const openEditor = () => {
    const [pathname, search] = [panels.places.talk, withPanel("", { panel: "editor" })];
    if (pathname !== null && (pathname !== location.pathname || search !== location.search)) void navigate({ pathname, search }, { state: { stay: true } });
  };
  const openFiles = useOpenFiles();
  const fileLabels = useFileLabels(openFiles.rows, bodies.nameOf);
  // エディターの URL を開いたのに、そのセッションで開いているファイルが無ければ、リポジトリのツリーを出し、URL を会話にする
  const filesUrl = tabbed && drawn && activity !== null && panels.places.url !== null && isSessionFilesId(panels.places.url) ? panels.places.url : null;
  useEffect(() => {
    if (filesUrl === null || lastSeenFile(openFiles.rows, containerOfFiles(filesUrl)) !== undefined) return;
    showSideKind(shownDock, sidePane, "workspace");
    void navigate({ pathname: location.pathname, search: withoutPanel(location.search) }, { replace: true, state: { stay: true } });
  }, [filesUrl, location.key]);
  // 会話も詳細も文書も無いときに、読み飛ばしの行き先と帯を持つファイルのタブ
  const mainFile = pageOpen || documentUrl !== null || talk !== null || lastDetailTab(panels.places) !== null ? undefined : openFiles.rows.find(({ id }) => detailShown[id] === true)?.id;
  // リポジトリのツリーと検索も、サイドバーに出している間だけ描いて、セッションの接続を使う
  const files = activity !== null && sidePane.open && (sidePane.kind === "workspace" || sidePane.kind === "search") ? (sessions?.files({ kind: sidePane.kind, talk, openEditor }) ?? null) : null;
  // サイドバーの検索の名前の欄を開く口。開くたびに作り直し、出したままの検索の部品にも、フォーカスの求めを届ける
  const showSearch = useRef(() => {});
  showSearch.current = () => showSideKind(shownDock, sidePane, "search");
  const [fileSearch, setFileSearch] = useState<FileSearchEntry>(() => {
    const entryOf = (asked: boolean): FileSearchEntry => {
      let isAsked = asked;
      return {
        open() {
          showSearch.current();
          setFileSearch(entryOf(true));
        },
        take() {
          const taken = isAsked;
          isAsked = false;
          return taken;
        },
      };
    };
    return entryOf(false);
  });
  return (
    <PanelDockContext value={shownDock}>
    <FileSearchContext value={activity === null ? null : fileSearch}>
    <DocumentListContext value={activity === null ? null : openList}>
    <div className="nd-frame" data-view={view} data-side={sidePane.open ? "open" : "closed"}>
      <a className="nd-skip" href="#main">
        {t("app.skipToMain")}
      </a>
      <FrameHeader {...props} />
      {activity}
      {
        // サイドバーと会話（と会話の横のパネル）を描き先へ描き、描き先を幅に応じて枠かパネルの配置へ付ける（screens/frame/panel-hosts.tsx）
        <>
          <FrameHosts
            paneled={paneled}
            form={form}
            hosts={hosts}
            dock={dock}
            sidePane={sidePane}
            sessions={sessions}
            routed={routed}
            onRoutedShown={(kind, shown) => setRoutedShown((before) => ({ ...before, [kind]: shown }))}
            fileLabels={fileLabels}
            onDetailShown={(id, shown) => setDetailShown((before) => (shown || before[id] !== undefined ? { ...before, [id]: shown } : before))}
            panels={panels}
            session={talk}
            page={page}
            documentUrl={documentUrl}
            onDocumentClosed={(id) => setSeen((before) => (before.url?.id === id ? { ...before, url: null } : before))}
            bodies={bodies}
            onPlaced={(kind) => {
              setPlaced(true);
              if (kind === "page") setPagePlaced(true);
            }}
          />
          {drawn ? (
            <>
              {createPortal(
                <FrameSide sidePane={sidePane} sessions={hosts.session} approvals={hosts.approvals} documents={hosts.documents} files={files} paneled={paneled} />,
                hosts.side,
              )}
              {createPortal(props.side, hosts.session)}
              {listShown
                ? createPortal(
                    <PlaceContext value={listPlace}>
                      <PageTitleContext value={false}>{sessions?.waitingList()}</PageTitleContext>
                    </PlaceContext>,
                    hosts.approvals,
                  )
                : null}
              {documentsShown ? createPortal(<PageTitleContext value={false}>{documents?.list({ talk, seen: seen.url, onVersion: retarget })}</PageTitleContext>, hosts.documents) : null}
              {paneled || !routedFocused ? createPortal(<PageTitleContext value={!routedFocused}>{pageBody}</PageTitleContext>, hosts.page) : null}
              {(tabbed ? openDetailTabs(panels.places) : []).map(({ id, place }) => {
                const shown = detailShown[id];
                if (shown === undefined) return null;
                const props = {
                  place,
                  owner: !pageOpen && documentUrl === null && talk === null && lastDetailTab(panels.places)?.id === id,
                  pointed: panels.places.url === id,
                  titleFree: !routedFocused,
                  shown,
                  banner,
                  onTitle: (title: string | null) => setDetailTitles((before) => ({ ...before, [id]: title })),
                  onGone: () => panels.close(id),
                };
                const detail = isTalkDetailId(id) ? (
                  <FrameRun {...props}>{isTestPanelId(id) ? sessions?.test(place.pathname) : sessions?.run(place.pathname)}</FrameRun>
                ) : (
                  <FrameWaiting {...props} onEdit={() => dock.pinPanel(id)}>
                    {sessions?.waiting()}
                  </FrameWaiting>
                );
                return createPortal(detail, hosts.dock(id), id);
              })}
              {(tabbed ? openFiles.rows : []).map(({ id }) =>
                // 隠れたタブは描かない。読んでいた位置とカーソルは、置き場が持つ
                detailShown[id] === true
                  ? createPortal(
                      <FrameFile owner={mainFile === id} banner={banner}>
                        {sessions?.file(id, fileLabels.get(id)?.session ?? null)}
                      </FrameFile>,
                      hosts.dock(id),
                      id,
                    )
                  : null,
              )}
              {ROUTED_KINDS.map((kind) => {
                const body = routed?.bodies[kind] ?? null;
                const focused = routed?.focus === kind;
                if (body === null || !(focused || (paneled && (kind === "help" || routedShown[kind])))) return null;
                return createPortal(<FrameRouted kind={kind} body={body} focused={focused} banner={banner} />, hosts[kind], kind);
              })}
            </>
          ) : null}
        </>
      }
      {bar === null ? null : <footer className="nd-bar">{bar}</footer>}
    </div>
    {toasts}
    </DocumentListContext>
    </FileSearchContext>
    </PanelDockContext>
  );
}

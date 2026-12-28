import { type ReactNode, useMemo, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import { DocumentListContext } from "../screens/documents/document-url.ts";
import { useMedia } from "../screens/documents/media.ts";
import { FileSearchContext } from "../screens/frame/file-search.ts";
import { OpenTerminalContext } from "../screens/frame/open-terminal.ts";
import { createPanelDock, PanelDockContext } from "../screens/frame/panel-dock.ts";
import { TerminalHostContext, usePanelHosts } from "../screens/frame/panel-hosts.tsx";
import { chatBodies, type FrameSessions } from "./frame/frame-chat.tsx";
import { FrameDetailTabs, useTabStates } from "./frame/frame-detail-tabs.tsx";
import { documentBodies, type FrameDocuments } from "./frame/frame-documents.tsx";
import { useFileSearch } from "./frame/frame-file-search.ts";
import { FrameFileTabs, useFileTabs } from "./frame/frame-file-tabs.tsx";
import { FrameHeader, type FrameHeaderProps } from "./frame/frame-header.tsx";
import { FrameHosts, usePlacedHosts } from "./frame/frame-hosts.tsx";
import { FrameRoutedTabs, type RoutedPanels } from "./frame/frame-routed.tsx";
import { FrameTerminals, useOpenTerminal } from "./frame/frame-terminals.tsx";
import { FramePage } from "./frame/frame-page.tsx";
import { useFramePlaces } from "./frame/frame-places.ts";
import { FrameSideContents, useSideLists } from "./frame/frame-side-contents.tsx";
import type { FrameSideProps } from "./frame/frame-side.tsx";
import { byRoutedKind, PANELS_MEDIA, STACKED_MEDIA } from "./panels.ts";

// 枠の領域（ヘッダー・サイドバー・設定とヘルプ・チャットのタブ・文書のパネル・承認待ちの詳細・実行の詳細・ファイルのタブ）は frame/ に 1 領域 1 ファイルで置き、受け取る値の型も領域のファイルが持つ。
// このファイルは、領域の置き場所と、領域をまたぐ状態（幅・描き先・フォーカス）だけを持つ。1 つの領域だけの状態は、その領域のファイルのフックが持つ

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
  const paneled = useMedia(PANELS_MEDIA);
  const form = useMedia(STACKED_MEDIA) ? "tablet" : "desktop";
  const hosts = usePanelHosts();
  const [dock] = useState(createPanelDock);
  const shownDock = paneled ? dock : null;
  const { tabbed, panels, talk, here, seen, retarget, onClosed, documentUrl, page, routedFocused, pageOpen, alone } = useFramePlaces({ paneled, dock, sessions, documents, routed });
  const { places } = panels;
  const dockPanels = useMemo(() => ({ ...panels, hosts }), [panels, hosts]);
  // 設定のパネルが見えているか。会話のタブの部品は隠れている間も残り、つながらない間も戻れば同じ会話を出す
  const [routedShown, setRoutedShown] = useState(() => byRoutedKind(() => true));
  const { drawn, pageDrawn, onPlaced } = usePlacedHosts(paneled, pageOpen);
  const tabs = useTabStates();
  const bodies = { ...chatBodies(sessions, banner, dockPanels, tabs.titles), ...documentBodies(documents, banner, talk) };
  const hasActivity = activity !== null;
  const ready = hasActivity && drawn;
  const openList = useSideLists({ dock: shownDock, sidePane, ready, here, choice: documents?.choice });
  const files = useFileTabs({ dock: shownDock, sidePane, places, ready: tabbed && ready, nameOf: bodies.nameOf });
  const fileSearch = useFileSearch(shownDock, sidePane);
  const openTerminal = useOpenTerminal(paneled, talk, sessions);
  return (
    <PanelDockContext value={shownDock}>
    <FileSearchContext value={hasActivity ? fileSearch : null}>
    <OpenTerminalContext value={openTerminal}>
    <DocumentListContext value={hasActivity ? openList : null}>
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
            fileLabels={files.labels}
            onDetailShown={tabs.onShown}
            panels={panels}
            session={talk}
            page={page}
            documentUrl={documentUrl}
            onDocumentClosed={onClosed}
            bodies={bodies}
            onPlaced={onPlaced}
          />
          {drawn ? (
            <>
              <FrameSideContents
                side={props.side}
                sidePane={sidePane}
                hosts={hosts}
                paneled={paneled}
                chosen={hasActivity}
                places={places}
                sessions={sessions}
                documents={documents}
                openEditor={files.openEditor}
                talk={talk}
                seen={seen}
                onVersion={retarget}
              />
              {/* 知らせの帯は、URL が指すパネルの本文の上に出す。同じペインの選んでいないタブは文書から外れるので、隠れたパネルに出すと見えない */}
              {paneled || !routedFocused ? (
                <FramePage host={hosts.page} owner={!routedFocused} drawn={pageDrawn} banner={banner}>
                  <TerminalHostContext value={{ hostOf: hosts.dock, onShown: (id) => tabs.onShown(id, true) }}>{children}</TerminalHostContext>
                </FramePage>
              ) : null}
              {tabbed ? (
                <>
                  <FrameDetailTabs shown={tabs.shown} onTitle={tabs.onTitle} hosts={hosts} dock={dock} panels={panels} sessions={sessions} alone={alone} titleFree={!routedFocused} banner={banner} />
                  <FrameFileTabs hosts={hosts} places={places} rows={files.rows} labels={files.labels} shown={tabs.shown} sessions={sessions} alone={alone} banner={banner} />
                </>
              ) : null}
              <FrameRoutedTabs hosts={hosts} routed={routed} paneled={paneled} shown={routedShown} banner={banner} />
            </>
          ) : null}
          {/* 狭い幅で開いた端末を、初めて広げてパネルの配置を読み込む間も作り直さない。見えたことの無いタブは描かないので、drawn を待たない */}
          <FrameTerminals hosts={hosts} shown={tabs.shown} sessions={sessions} />
        </>
      }
      {bar === null ? null : <footer className="nd-bar">{bar}</footer>}
    </div>
    {toasts}
    </DocumentListContext>
    </OpenTerminalContext>
    </FileSearchContext>
    </PanelDockContext>
  );
}

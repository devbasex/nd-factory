import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { matchPath, useLocation } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { documentUrlOf } from "../screens/documents/document-url.ts";
import { useMedia } from "../screens/documents/media.ts";
import { usePanelHosts } from "../screens/frame/panel-hosts.tsx";
import { isSessionPath, isWaitingList, sideListPlace, useDockPanels } from "../screens/frame/dock-places.ts";
import { createPanelDock, PanelDockContext, showSideKind } from "../screens/frame/panel-dock.ts";
import { PlaceContext } from "../screens/shared/place.tsx";
import { FrameBody } from "./frame/frame-body.tsx";
import { chatBodies, type FrameSessions } from "./frame/frame-chat.tsx";
import { documentBodies, type FrameDocuments } from "./frame/frame-documents.tsx";
import { FrameHeader, type FrameHeaderProps } from "./frame/frame-header.tsx";
import { FrameHosts } from "./frame/frame-hosts.tsx";
import { FrameSettings, type SettingsPanel } from "./frame/frame-settings.tsx";
import { FrameSide, type FrameSideProps } from "./frame/frame-side.tsx";
import { FrameWaiting } from "./frame/frame-waiting.tsx";
import { PANELS_MEDIA, STACKED_MEDIA, shownSideKind, SIDE_KINDS, type SideKindId } from "./panels.ts";
import { PageTitleContext } from "./top-bar.tsx";

// 枠の領域（ヘッダー・サイドバー・設定・チャットのタブ・文書のパネル・問い合わせのパネル）は frame/ に 1 領域 1 ファイルで置き、受け取る値の型も領域のファイルが持つ。
// このファイルは、領域の置き場所と、領域をまたぐ状態（幅・描き先・フォーカス）だけを持つ

const NONE_MOVED: readonly SideKindId[] = [];

export type AppFrameProps = FrameHeaderProps & FrameSideProps & {
  // スマートフォンの幅で出すもの。list は左の列（一覧）も、main はページだけを出す
  view: "list" | "main";
  // 下端の帯。出す値が無ければ null
  bar: ReactNode;
  banner?: ReactNode;
  // 設定のパネル（docs/nd-factory/panel-layout.md の「設定のパネル」）。パネルの配置で描かない幅では、URL が設定を指す間だけ children の代わりに描く
  settings?: SettingsPanel | null;
  sessions?: FrameSessions;
  documents?: FrameDocuments;
  children: ReactNode;
};

// 枠。上のヘッダー・左の列・ページ・下端の帯を置く。幅ごとの並べ方は CSS が変え、広い幅（PANELS_MEDIA）では左の列・ページ・文書・会話の横のパネルをパネルの配置に描く（web-navigation.md の「ナビゲーション」）
export function AppFrame(props: AppFrameProps) {
  // 領域だけが使う値はここで取り出さず、props のまま領域へ渡す。領域に値を足すときは、その領域のファイルだけを変える
  const { view, sidePane, activity, bar, banner, settings = null, sessions, documents, children } = props;
  const { t } = useI18n();
  const location = useLocation();
  // ドラッグの途中の幅は枠だけが持ち、離したときに覚える。フロントの中身を、動かすたびに描き直さない
  const [dragging, setDragging] = useState<number | null>(null);
  const width = dragging ?? sidePane.width;
  const paneled = useMedia(PANELS_MEDIA);
  const form = useMedia(STACKED_MEDIA) ? "tablet" : "desktop";
  const hosts = usePanelHosts();
  const [dock] = useState(createPanelDock);
  const tabbed = paneled && sessions !== undefined;
  const panels = useDockPanels(tabbed);
  const dockPanels = useMemo(() => ({ ...panels, hosts }), [panels, hosts]);
  // 別の組へ動かしたサイドバーの中身。配置（Dockview）が持つ値の写しで、変わるたびに受け取る。パネルの配置で描かない幅では、どの中身もサイドバーに出す
  const [movedSide, setMovedSide] = useState<readonly SideKindId[]>([]);
  const moved = paneled ? movedSide : NONE_MOVED;
  const sideKind = shownSideKind(sidePane.kind, moved);
  const dockContext = useMemo(() => (paneled ? { ...dock, moved } : null), [paneled, dock, moved]);
  const focusIcon = (kind: SideKindId) => requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-activity-item="${kind}"]`)?.focus());
  // サイドバーを畳み、フォーカスをアクティビティバーの今の中身のアイコンへ移す
  const closeSide = () => {
    sidePane.toggle();
    focusIcon(sideKind ?? sidePane.kind);
  };
  // 動かした中身をサイドバーへ戻し、初めの 1 つを出す
  const returnSide = (kinds: readonly SideKindId[]) => {
    dock.returnMoved(kinds);
    sidePane.show(kinds[0]!);
    focusIcon(kinds[0]!);
  };
  // パネルの配置が描き先を付け終えたか。付ける前の描き先は文書の外にあるので、それまで中身を描かない
  const [placed, setPlaced] = useState(false);
  // 知らせの帯は、URL が指すパネルの本文の上に出す。同じ組の選んでいないタブは文書から外れるので、隠れたパネルに出すと見えない
  const settingsFocused = settings?.focus === "settings";
  // 設定のパネルが見えているか。URL が会話を指している間の設定（前に開いた URL のまま残した中身）は、見えている間だけ描く。
  // 見えないパネルは描かず（docs/nd-factory/panel-layout.md の「見えないパネル」）、隠れた設定が自分の操作の続きで URL を移すなどの動きをしない。
  // 会話のタブの部品は隠れている間も残り、つながらない間も戻れば同じ会話を出す
  const [settingsShown, setSettingsShown] = useState(true);
  const body = (
    <FrameBody owner={!settingsFocused} banner={banner}>
      {children}
    </FrameBody>
  );
  const drawn = !paneled || placed;
  // パネルの配置では、会話はチャットのタブが、文書は文書のパネルが、承認待ち・問い合わせは問い合わせのパネルが描くので、ページにはほかのルートだけを描く
  const documentUrl = paneled && documents !== undefined && documents.current !== null ? documentUrlOf(documents.current) : null;
  const waitingList = isWaitingList(location);
  // 承認待ちの一覧の URL は、覚えた配置のままサイドバーに出す。会話も問い合わせのパネルも開いていなければ、ページに一覧から選ぶ案内を出す
  const page = !tabbed || sessions.page || (waitingList && panels.places.talk === null && panels.places.waiting === null);
  const talk = panels.places.talk === null ? undefined : matchPath(routePath("R17"), panels.places.talk)?.params;
  // ページの描き先が、パネルの配置に付いているか。会話・文書・問い合わせを開いている間はページのタブを外すので、ほかのルートへ移るたびに、付け直すまで描かない。
  // 設定のパネルにフォーカスがある間は、会話の組も文書のパネルも空なら案内のページを置くので、付いていれば描く
  const [pagePlaced, setPagePlaced] = useState(false);
  const pageOpen = page || settingsFocused;
  if (!pageOpen && pagePlaced) setPagePlaced(false);
  const pageBody = !pageOpen || (paneled && !pagePlaced) ? null : body;
  const bodies = { ...chatBodies(sessions, banner, dockPanels), ...documentBodies(documents, banner) };
  // 問い合わせのパネルに描く場所。会話の資料を出している間は、その会話の部品が同じ描き先へ描く
  const waitingPlace = tabbed && panels.places.waiting !== null && !isSessionPath(panels.places.waiting.pathname) ? panels.places.waiting : null;
  // 承認待ちの一覧は、サイドバーか動かした先のパネルに出している間だけ描いて読む。アクティビティバーの無い幅では、選んだ中身を使わない
  const listShown = activity !== null && (moved.includes("approvals") || (sidePane.open && sideKind === "approvals"));
  const listPlace = sideListPlace(tabbed ? (panels.places.waiting ?? location) : location);
  // 承認待ちの一覧の URL を開くたびに、サイドバーをその一覧に替える。配置を描く幅では、動かした先のタブへ移れるよう、配置を結んでから替える
  const opensList = activity !== null && waitingList && drawn;
  useEffect(() => {
    if (opensList) showSideKind(dockContext, sidePane, "approvals");
  }, [opensList, location.key]);
  return (
    <PanelDockContext value={dockContext}>
    <div className="nd-frame" data-view={view} data-side={sidePane.open ? "open" : "closed"} style={{ "--nd-side-width": `${width}px` } as CSSProperties}>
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
            sideKind={sideKind}
            sessions={sessions}
            settings={settings}
            onSettingsShown={setSettingsShown}
            onCloseSide={closeSide}
            onReturnSide={returnSide}
            onMovedSide={setMovedSide}
            panels={panels}
            session={talk === undefined ? null : { machine_id: talk["machineId"]!, container_id: talk["containerId"]!, session_id: talk["sessionId"]! }}
            page={page}
            documentUrl={documentUrl}
            bodies={bodies}
            onPlaced={(kind) => {
              setPlaced(true);
              if (kind === "page") setPagePlaced(true);
            }}
          />
          {drawn ? (
            <>
              {createPortal(
                <FrameSide sidePane={sidePane} shown={sideKind} sessions={moved.includes("session") ? null : hosts.session} approvals={hosts.approvals} onReturn={() => returnSide(SIDE_KINDS)} paneled={paneled} width={width} onDrag={setDragging} />,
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
              {paneled || !settingsFocused ? createPortal(<PageTitleContext value={!settingsFocused}>{pageBody}</PageTitleContext>, hosts.page) : null}
              {waitingPlace === null
                ? null
                : createPortal(
                    <FrameWaiting place={waitingPlace} owner={!pageOpen && documentUrl === null && talk === undefined} titled={panels.places.url === "waiting"} banner={banner}>
                      {sessions?.waiting(waitingPlace)}
                    </FrameWaiting>,
                    hosts.waiting,
                  )}
              {settings?.body != null && (settingsFocused || (paneled && settingsShown)) ? createPortal(<FrameSettings body={settings.body} focused={settingsFocused} banner={banner} />, hosts.settings) : null}
            </>
          ) : null}
        </>
      }
      {bar === null ? null : <footer className="nd-bar">{bar}</footer>}
    </div>
    </PanelDockContext>
  );
}

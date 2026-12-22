import { type CSSProperties, lazy, type ReactNode, Suspense, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Link, matchPath, useLocation } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { documentUrlOf, urlTextOf } from "../screens/documents/document-url.ts";
import { PANELS_MEDIA, useMedia } from "../screens/documents/media.ts";
import { Icon } from "./button.tsx";
import { DockPanelsContext, HostSlot, usePanelHosts } from "../screens/frame/panel-hosts.tsx";
import { dockKindOf, isSessionPath, useDockPanels } from "../screens/frame/dock-places.ts";
import { createPanelDock, PanelDockContext } from "../screens/frame/panel-dock.ts";
import type { PanelLayout as PanelLayoutComponent, PanelLayoutProps } from "../screens/frame/panel-layout.tsx";
import { keptPanelWidth } from "../screens/local/panel-width.ts";
import { type Place, PlaceContext } from "../screens/shared/place.tsx";
import type { SessionIds } from "./panels.ts";
import { SideDivider } from "./side-divider.tsx";
import { SIDE_WIDTH } from "./side-width.ts";
import { PageTitleContext } from "./top-bar.tsx";

export type AppFrameProps = {
  // スマートフォンの幅で出すもの。list は左の列（一覧）も、main は画面だけを出す
  view: "list" | "main";
  // ヘッダーのチームの切り替え
  teams: ReactNode;
  // ヘッダーの検索・コマンド
  search: ReactNode;
  // ヘッダーに置く「承認待ち・問い合わせ」の入口。左ペインを並べる幅では null
  waiting: ReactNode;
  // ヘッダーのアカウント欄。スマートフォンの幅だけで渡す（横に並べる幅では左ペインの下に置く）
  account?: ReactNode;
  // 左ペイン（セッションの一覧とアカウント欄）
  side: ReactNode;
  // 左ペインの開閉と幅（px）。スマートフォンの幅では CSS が使わない。パネルの配置では、開いている間だけセッションのパネルを出し、幅は初めの配置の大きさにだけ使う
  sidePane: { open: boolean; width: number; setWidth: (width: number) => void; toggle: () => void };
  // 左ペインの上端に置く、開閉する操作。閉じている間は、これだけを本文の左の細い列に残す
  sideControls: ReactNode;
  // 下端の帯。出す値が無ければ null
  bar: ReactNode;
  // スマートフォンの幅で、一覧へ戻るボタンの右に並べる「新しいセッション」。一覧へ戻るボタンを置くときだけ出す
  newSession: ReactNode;
  banner?: ReactNode;
  // パネルの中身（パネルの配置で描く幅だけで使う）。render は 1 つの会話、waiting は「承認待ち・問い合わせ」か会話の無い承認の詳細（R16・R6）を描く。
  // nameOf はタブの題と入力欄の「（名前）へ送る」に出すセッションの名前を引き、pageTitle は会話とパネルのほかのルートの題
  sessions?: { render: (ids: SessionIds) => ReactNode; waiting: (place: Place) => ReactNode; nameOf: (ids: SessionIds) => string | null; pageTitle: string };
  // 文書のパネル（パネルの配置で描く幅だけで使う）。render は 1 つの文書を、list は一覧を描く。list の to はリポジトリの節に出すリポジトリと版の URL、
  // onGone はプロジェクトを見られなくなったときに呼ぶ
  documents?: { render: (projectId: string) => ReactNode; list: (projectId: string, to: string, onGone: () => void) => ReactNode };
  children: ReactNode;
};

// パネルの配置（Dockview、gzip で約 100 KiB）は、配置を使う幅でだけ遅れて読み込む。スマートフォンの幅の初めの読み込みに足さない
// （docs/nd-factory/panel-layout.md の「束ねた JS の量」）。配置を使う幅で開いたときは、描くのを待たずに読み始める
// 読み始めた 1 つの読み込みを、描くときの lazy も使う
let panelLayoutModule: Promise<{ default: typeof PanelLayoutComponent }> | undefined;
const loadPanelLayout = () => (panelLayoutModule ??= import("../screens/frame/panel-layout.tsx").then((m) => ({ default: m.PanelLayout })));
if (typeof window !== "undefined" && window.matchMedia?.(PANELS_MEDIA).matches) void loadPanelLayout();
const PanelLayout = lazy(loadPanelLayout);

// ヘッダー。ロゴ・チームの切り替え・検索・承認待ちの入口・アカウント欄と、一覧の外では一覧へ戻るリンクと「新しいセッション」を並べる
function FrameHeader({ teams, search, waiting, account, newSession }: Pick<AppFrameProps, "teams" | "search" | "waiting" | "account" | "newSession">) {
  const { t } = useI18n();
  const onList = useLocation().pathname === routePath("R2");
  return (
    <header className="nd-header">
      <Link className="nd-logo" to={routePath("R2")} aria-label={t("app.name")} data-nav="home">
        <svg viewBox="0 0 512 512" aria-hidden="true">
          <rect width="512" height="512" rx="96" />
          <path d="M128 384V160l64 64v-64l64 64v-64h128v224z" />
        </svg>
        <span>{t("app.name")}</span>
      </Link>
      {teams}
      {search}
      {waiting}
      {account}
      {/* スマートフォンだけに出す。CSS が画面の下端に置き、高さの低い画面ではヘッダーの右端に並べる */}
      {onList ? null : (
        <>
          <Link className="nd-header-item nd-to-list" to={routePath("R2")} state={{ showList: true }} aria-label={t("nav.list")} data-nav="list">
          <Icon>
            <path d="M4 6h16M4 12h16M4 18h16" />
          </Icon>
          <span data-label="long">{t("nav.list")}</span>
          {/* 会話では、モデルとコンテキストの行と同じ 1 行に並べるので短くする */}
          <span data-label="short">{t("nav.listShort")}</span>
        </Link>
        {newSession}
        </>
      )}
    </header>
  );
}

type FrameHostsProps = Pick<PanelLayoutProps, "hosts" | "dock" | "onCloseSession" | "panels" | "session" | "documentUrl" | "page" | "bodies" | "onPlaced"> & Pick<AppFrameProps, "sidePane" | "sessions"> & { paneled: boolean };

// 左ペインと会話（と会話の横のパネル）の描き先を、幅に応じて枠かパネルの配置へ付ける（screens/frame/panel-hosts.tsx）。
// パネルの配置では、左ペインを閉じている間は、開くボタンだけの細い列を配置の外に置く
function FrameHosts({ paneled, hosts, dock, sidePane, sessions, onCloseSession, panels, session, documentUrl, page, bodies, onPlaced }: FrameHostsProps) {
  const { t } = useI18n();
  if (!paneled) {
    return (
      <>
        <HostSlot host={hosts.session} />
        <HostSlot host={hosts.page} />
      </>
    );
  }
  return (
    <>
      {sidePane.open ? null : <HostSlot host={hosts.session} />}
      {/* 読み込むまでは描き先を付けないので、中身も描かない（drawn が偽のまま） */}
      <Suspense fallback={null}>
        <PanelLayout
          hosts={hosts}
          dock={dock}
          sessionOpen={sidePane.open}
          widths={{ session: sidePane.width, dock: keptPanelWidth("queue") }}
          onCloseSession={onCloseSession}
          panels={panels}
          session={session}
          page={page}
          pageTitle={sessions?.pageTitle ?? t("local.session.flow")}
          documentUrl={documentUrl}
          bodies={bodies}
          onSessionWidth={sidePane.setWidth}
          onPlaced={onPlaced}
        />
      </Suspense>
    </>
  );
}

type FrameSideProps = Pick<AppFrameProps, "side" | "sideControls" | "sidePane"> & { paneled: boolean; width: number; onDrag: (width: number | null) => void };

// 左ペイン。上端に開閉する操作を置き、パネルの配置で描かない幅では、右の境目で幅を変える（パネルの配置では、幅は配置の境目で変える）
function FrameSide({ side, sideControls, sidePane, paneled, width, onDrag }: FrameSideProps) {
  return (
    <div className="nd-side" id="side">
      <div className="nd-side-controls">{sideControls}</div>
      {side}
      {paneled ? null : (
        <SideDivider side="left" labelKey="frame.side.resize" controls="side" width={width} range={SIDE_WIDTH} onDrag={onDrag} onWidth={sidePane.setWidth} onReset={() => sidePane.setWidth(SIDE_WIDTH.default)} />
      )}
    </div>
  );
}

// 枠。上のヘッダー・左の列・画面・下端の帯を置く。幅ごとの並べ方は CSS が変え、1024 px 以上では左の列・画面・文書・会話の横のパネルをパネルの配置に描く（web-routes.md の「ナビゲーション」）
export function AppFrame({ view, teams, search, waiting, account, side, sidePane, sideControls, bar, newSession, banner, sessions, documents, children }: AppFrameProps) {
  const { t } = useI18n();
  // ドラッグの途中の幅は枠だけが持ち、離したときに覚える。画面の中身を、動かすたびに描き直さない
  const [dragging, setDragging] = useState<number | null>(null);
  const width = dragging ?? sidePane.width;
  const location = useLocation();
  const paneled = useMedia(PANELS_MEDIA);
  const hosts = usePanelHosts();
  const [dock] = useState(createPanelDock);
  const tabbed = paneled && sessions !== undefined;
  const panels = useDockPanels(tabbed);
  const dockPanels = useMemo(() => ({ ...panels, hosts }), [panels, hosts]);
  // 左ペインを閉じ、フォーカスを細い列の開くボタンへ移す
  const closeSession = () => {
    sidePane.toggle();
    requestAnimationFrame(() => document.querySelector<HTMLElement>('.nd-side [data-part="side-toggle"]')?.focus());
  };
  // パネルの配置が描き先を付け終えたか。付ける前の描き先は文書の外にあるので、それまで中身を描かない
  const [placed, setPlaced] = useState(false);
  const body = (
    <div className="nd-body">
      {banner}
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
  const drawn = !paneled || placed;
  // パネルの配置では、会話はチャットのタブが、文書は文書のパネルが、承認待ち・問い合わせは問い合わせのパネルが描くので、ページにはほかのルートだけを描く
  const documentUrl = paneled && documents !== undefined ? documentUrlOf(urlTextOf(location)) : null;
  const page = !tabbed || (documentUrl === null && !isSessionPath(location.pathname) && dockKindOf(location) === null);
  const talk = panels.places.talk === null ? undefined : matchPath(routePath("R17"), panels.places.talk)?.params;
  // ページの描き先が、パネルの配置に付いているか。会話・文書・問い合わせを開いている間はページのタブを外すので、ほかのルートへ移るたびに、付け直すまで描かない
  const [pagePlaced, setPagePlaced] = useState(false);
  if (!page && pagePlaced) setPagePlaced(false);
  const pageBody = !page || (paneled && !pagePlaced) ? null : body;
  // チャットのタブと文書のパネルの中身。本文の上の帯（banner）と、読み飛ばしの行き先（#main）は、チャットのタブでは最後にフォーカスのあった会話、
  // 文書では URL が指すタブだけが持つ
  const tabBody = (owner: boolean, content: ReactNode) => (
    <div className="nd-body">
      {owner ? banner : null}
      <main id={owner ? "main" : undefined} tabIndex={-1}>
        {content}
      </main>
    </div>
  );
  const bodies = {
    // 会話の部品は、自分の会話を指す横のパネルの中身を、そのパネルの描き先へ描く
    chat: (ids: SessionIds, owner: boolean) => <DockPanelsContext value={dockPanels}>{tabBody(owner, sessions?.render(ids))}</DockPanelsContext>,
    nameOf: sessions?.nameOf ?? (() => null),
    // 文書のパネルの題は、URL が指すタブだけがページの題（h1）になる
    document: (projectId: string, owner: boolean) => <PageTitleContext value={owner}>{tabBody(owner, documents?.render(projectId))}</PageTitleContext>,
    documentList: (projectId: string, to: string, owner: boolean, gone: () => void) => <PageTitleContext value={owner}>{tabBody(owner, documents?.list(projectId, to, gone))}</PageTitleContext>,
  };
  // 問い合わせのパネルの中身。会話の資料（R17 の ?panel=approval など）は、その会話の部品が同じ描き先へ描く。会話も文書も開いていなければ、帯と読み飛ばしの行き先を持つ。
  // 題は、URL が問い合わせのパネルを指す間だけページの題（h1）にする（文書のパネルと同じく、ページの題を 1 つにする）
  const waitingPlace = tabbed && drawn ? panels.places.waiting : null;
  const lead = !page && documentUrl === null && talk === undefined;
  const waitingBody =
    waitingPlace === null || isSessionPath(waitingPlace.pathname) ? null : (
      <PlaceContext value={waitingPlace}>
        <PageTitleContext value={panels.places.url === "waiting"}>
          <div className="nd-body">
            {lead ? banner : null}
            <main id={lead ? "main" : undefined} tabIndex={-1}>
              {sessions?.waiting(waitingPlace)}
            </main>
          </div>
        </PageTitleContext>
      </PlaceContext>
    );
  return (
    <PanelDockContext value={paneled ? dock : null}>
    <div className="nd-frame" data-view={view} data-side={sidePane.open ? "open" : "closed"} style={{ "--nd-side-width": `${width}px` } as CSSProperties}>
      <a className="nd-skip" href="#main">
        {t("app.skipToMain")}
      </a>
      <FrameHeader teams={teams} search={search} waiting={waiting} account={account} newSession={newSession} />
      {
        // 左ペインと会話（と会話の横のパネル）を描き先へ描き、描き先を幅に応じて枠かパネルの配置へ付ける（screens/frame/panel-hosts.tsx）
        <>
          <FrameHosts
            paneled={paneled}
            hosts={hosts}
            dock={dock}
            sidePane={sidePane}
            sessions={sessions}
            onCloseSession={closeSession}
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
              {createPortal(<FrameSide side={side} sideControls={sideControls} sidePane={sidePane} paneled={paneled} width={width} onDrag={setDragging} />, hosts.session)}
              {createPortal(pageBody, hosts.page)}
            </>
          ) : null}
          {waitingBody === null ? null : createPortal(waitingBody, hosts.waiting)}
        </>
      }
      {bar === null ? null : <footer className="nd-bar">{bar}</footer>}
    </div>
    </PanelDockContext>
  );
}

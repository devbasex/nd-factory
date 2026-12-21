import { type CSSProperties, lazy, type ReactNode, Suspense, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useLocation } from "react-router";
import { useI18n } from "../i18n/context.ts";
import { routePath } from "../routes/route-table.ts";
import { useMedia } from "../screens/documents/media.ts";
import { Icon } from "./button.tsx";
import { HostSlot, SidePanelHostContext, usePanelHosts } from "../screens/frame/panel-hosts.tsx";
import { createPanelDock, PanelDockContext } from "../screens/frame/panel-dock.ts";
import type { PanelLayout as PanelLayoutComponent } from "../screens/frame/panel-layout.tsx";
import { keptPanelWidth } from "../screens/local/panel-width.ts";
import { PANELS_MEDIA, type SessionIds, type TalkTarget } from "./panels.ts";
import { SideDivider } from "./side-divider.tsx";
import { SIDE_WIDTH } from "./side-width.ts";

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
  // 設定のパネル（docs/nd-factory/panel-layout.md の「設定のパネル」）。パネルの配置で描かない幅では、URL が設定を指す間だけ children の代わりに描く
  settings?: SettingsPanel | null;
  // チャットのタブ（パネルの配置で描く幅だけで使う）。current は会話の組で見ている会話で、会話のほかのルートでは null。設定のパネルにフォーカスがある間は、前に見ていた会話のままにする。
  // render は 1 つの会話を描き、nameOf はタブの題と入力欄の「（名前）へ送る」に出すセッションの名前を引く。pageTitle はページのタブの題
  sessions?: { current: SessionIds | null; render: (ids: SessionIds) => ReactNode; nameOf: (ids: SessionIds) => string | null; pageTitle: string };
  children: ReactNode;
};

/** 設定のパネルの中身と、開閉・フォーカスの口 */
type SettingsPanel = {
  // 中身。閉じていれば null
  body: ReactNode;
  // 今の URL が指すパネル
  focus: "talk" | "settings";
  // 人がタブを選んだ。target は選んだタブ
  onFocus: (target: TalkTarget | "settings") => void;
  // 設定のタブを閉じた。next は、その後に見る会話の組のタブ
  onClose: (next: TalkTarget) => void;
};

// パネルの配置（Dockview、gzip で約 100 KiB）は、配置を使う幅でだけ遅れて読み込む。スマートフォンの幅の初めの読み込みに足さない
// （docs/nd-factory/panel-layout.md の「束ねた JS の量」）。配置を使う幅で開いたときは、描くのを待たずに読み始める
// 読み始めた 1 つの読み込みを、描くときの lazy も使う
let panelLayoutModule: Promise<{ default: typeof PanelLayoutComponent }> | undefined;
const loadPanelLayout = () => (panelLayoutModule ??= import("../screens/frame/panel-layout.tsx").then((m) => ({ default: m.PanelLayout })));
if (typeof window !== "undefined" && window.matchMedia?.(PANELS_MEDIA).matches) void loadPanelLayout();
const PanelLayout = lazy(loadPanelLayout);

// 枠。上のヘッダー・左の列・画面・下端の帯を置く。幅ごとの並べ方は CSS が変え、1024 px 以上では左の列・画面・補助パネルをパネルの配置に描く（web-routes.md の「ナビゲーション」）
export function AppFrame({ view, teams, search, waiting, account, side, sidePane, sideControls, bar, newSession, banner, settings = null, sessions, children }: AppFrameProps) {
  const { t } = useI18n();
  // ドラッグの途中の幅は枠だけが持ち、離したときに覚える。画面の中身を、動かすたびに描き直さない
  const [dragging, setDragging] = useState<number | null>(null);
  const width = dragging ?? sidePane.width;
  const onList = useLocation().pathname === routePath("R2");
  const paneled = useMedia(PANELS_MEDIA);
  const hosts = usePanelHosts();
  const [dock] = useState(createPanelDock);
  const [sideSlot] = useState(() => ({ host: hosts.side, open: dock.openSide, wide: dock.wideSide }));
  // パネルを閉じる。左ペインは今の閉じ方にし、フォーカスを細い列の開くボタンへ移す。補助パネルは URL から外す
  const closePanel = (kind: "session" | "side") => {
    if (kind === "session") {
      sidePane.toggle();
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.nd-side [data-part="side-toggle"]')?.focus());
    } else dock.state.sideClose?.();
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
    <div className="nd-body">
      {settingsFocused ? null : banner}
      <main id={settingsFocused ? undefined : "main"} tabIndex={-1}>
        {children}
      </main>
    </div>
  );
  const drawn = !paneled || placed;
  // パネルの配置では、URL が指す会話はチャットのタブが描くので、ページに描かない
  const tabbed = paneled && sessions !== undefined;
  const onChat = tabbed && sessions.current !== null && !settingsFocused;
  // ページの描き先が、パネルの配置に付いているか。会話を開いている間はページのタブを外すので、会話からほかのルートへ移るたびに、付け直すまで描かない
  const [pagePlaced, setPagePlaced] = useState(false);
  if (onChat && pagePlaced) setPagePlaced(false);
  const pageBody = onChat || (paneled && !pagePlaced) ? null : body;
  // チャットのタブの中身。本文の上の帯（banner）と、読み飛ばしの行き先（#main）は、URL が指すチャットのタブだけが持つ
  const chatBody = (ids: SessionIds, focused: boolean) => (
    <SidePanelHostContext value={sideSlot}>
      <div className="nd-body">
        {focused ? banner : null}
        <main id={focused ? "main" : undefined} tabIndex={-1}>
          {sessions?.render(ids)}
        </main>
      </div>
    </SidePanelHostContext>
  );
  return (
    <PanelDockContext value={paneled ? dock : null}>
    <div className="nd-frame" data-view={view} data-side={sidePane.open ? "open" : "closed"} style={{ "--nd-side-width": `${width}px` } as CSSProperties}>
      <a className="nd-skip" href="#main">
        {t("app.skipToMain")}
      </a>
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
      {
        // 左ペインと会話（と補助パネル）を描き先へ描き、描き先を幅に応じて枠かパネルの配置へ付ける（screens/frame/panel-hosts.tsx）
        <>
          {paneled ? (
            <>
              {/* 左ペインを閉じている間は、開くボタンだけの細い列を配置の外に置く */}
              {sidePane.open ? null : <HostSlot host={hosts.session} />}
              {/* 読み込むまでは描き先を付けないので、中身も描かない（drawn が偽のまま） */}
              <Suspense fallback={null}>
                <PanelLayout
                  hosts={hosts}
                  dock={dock}
                  sessionOpen={sidePane.open}
                  widths={{ session: sidePane.width, side: keptPanelWidth("queue") }}
                  settingsOpen={settings?.body != null}
                  focus={settings?.focus ?? "talk"}
                  onFocus={(target) => settings?.onFocus(target)}
                  onCloseSettings={(next) => settings?.onClose(next)}
                  onSettingsShown={setSettingsShown}
                  onClose={closePanel}
                  session={tabbed ? sessions.current : null}
                  pageTitle={sessions?.pageTitle ?? t("local.session.flow")}
                  chatBody={chatBody}
                  nameOf={sessions?.nameOf ?? (() => null)}
                  onSessionWidth={sidePane.setWidth}
                  onPlaced={(kind) => {
                    setPlaced(true);
                    if (kind === "page") setPagePlaced(true);
                  }}
                />
              </Suspense>
            </>
          ) : (
            <>
              <HostSlot host={hosts.session} />
              {/* 並べない幅では、URL が指す中身の描き先だけを付ける。設定も同じ描き先に描くので、幅が 1024 px を跨いでも入力の途中の欄を作り直さない */}
              {settingsFocused ? <HostSlot key="settings" host={hosts.settings} /> : <HostSlot key="page" host={hosts.page} />}
            </>
          )}
          {drawn
            ? createPortal(
                <div className="nd-side" id="side">
                  <div className="nd-side-controls">{sideControls}</div>
                  {side}
                  {/* パネルの配置では、幅は配置の境目で変える */}
                  {paneled ? null : (
                    <SideDivider side="left" labelKey="frame.side.resize" controls="side" width={width} range={SIDE_WIDTH} onDrag={setDragging} onWidth={sidePane.setWidth} onReset={() => sidePane.setWidth(SIDE_WIDTH.default)} />
                  )}
                </div>,
                hosts.session,
              )
            : null}
          {drawn && (paneled || !settingsFocused) ? createPortal(<SidePanelHostContext value={paneled ? sideSlot : null}>{pageBody}</SidePanelHostContext>, hosts.page) : null}
          {/* 設定の本文は、会話の本文と同じ形の欄でパネルの中をスクロールする。同じ組の選んでいないタブは文書から外れる（Dockview の onlyWhenVisible）ので、
              文書にある main は 1 つで、本文へ飛ぶリンクの先（id）は URL が指すパネルの main に付ける */}
          {drawn && settings?.body != null && (settingsFocused || (paneled && settingsShown))
            ? createPortal(
                <div className="nd-body">
                  {settingsFocused ? banner : null}
                  <main id={settingsFocused ? "main" : undefined} tabIndex={-1} data-panel-main="settings">
                    {settings.body}
                  </main>
                </div>,
                hosts.settings,
              )
            : null}
        </>
      }
      {bar === null ? null : <footer className="nd-bar">{bar}</footer>}
    </div>
    </PanelDockContext>
  );
}

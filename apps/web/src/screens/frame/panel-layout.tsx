import "dockview-react/dist/styles/dockview.css";
import {
  type DockviewApi,
  DockviewReact,
  type DockviewReadyEvent,
  type DockviewTheme,
  type DockviewWillDropEvent,
  type DockviewWillShowOverlayLocationEvent,
  type IDockviewHeaderActionsProps,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
  type PositionResolverArgs,
  type PositionResolverResult,
} from "dockview-react";
import {
  createContext,
  type FunctionComponent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { PANEL_BODY, placeIn, type ReadingPlace, returnTo } from "../../ui/panel-body.ts";
import { containerOfFiles, type DetailPanelId, type DetailTabId, dockKindOfPanel, type DockPanelId, type EditorPanelId, homeOf, type HostedKindId, type InitialWidths, isContentKind, isDetailTabId, isDockPanelId, isEditorPanelId, isPaneId, isPanelKind, isRoutedKind, isTalkDetailId, isSessionFilesId, kindName, type LayoutForm, MOVE_PANES, paneLimits, PANEL_KINDS, type PanelHomes, type PanelKindId, type PaneId, PANES, ROUTED_KINDS, type RoutedKind, sessionFilesId, type SessionIds, sessionOfPanel, type SideKindId, type TalkDetailId, type TalkTarget } from "../../ui/panels.ts";
import { clampWidth, SIDE_WIDTH } from "../../ui/side-width.ts";
import { type DocumentTab, DocumentTabContext, documentUrlOf, keepsFocus, type OpenDocumentUrl, urlTextOf } from "../documents/document-url.ts";
import { type FileLabel, FileLabelText, tabTitle } from "../local/editor-file-label.tsx";
import { closeOpenFile, isRead, lastSeenFile, openFileAt, useOpenFiles } from "../local/editor-open-files.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { withPanel } from "../local/side-panel.tsx";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { type Place, PlaceContext } from "../shared/place.tsx";
import { addCarried, type CarriedPanels, carriedFrom, focusCarried, focusedDock, isDockKind, selectCarried } from "./carried-panels.ts";
import { BY_FOCUS, dockPlace, type DockPanels, type DockPlaces, idsOfPath, isByFocus, isSessionPath, lastDetailTab, openDocks, talkDocks } from "./dock-places.ts";
import { documentTabs, documentUrlOfPanel, showDocument } from "./document-tabs.ts";
import { keepHomes, keepLayout, keepSizes, keptHomes, keptLayout, keptSizes } from "./kept-layout.ts";
import { MessageHistory } from "./message-history.tsx";
import { type DockState, hidePanel, type PanelDock } from "./panel-dock.ts";
import { HostSlot, type PanelHosts } from "./panel-hosts.tsx";
import { dropPosition, fitPanes, moveToPane, type OpenHome, openPane, paneAt, type PaneSizes, sizesOf } from "./panes.ts";
import { SessionTabContext } from "./session-tab.ts";
import { chatTabs, type CurrentOf, detailTabs, dropPreviews, holdsTalk, isPreview, isSameTalk, keepOnePreview, mergeTabs, pinTab, removePage, showPage, showSession, tabOfTalk, tabPosition } from "./session-tabs.ts";

// パネルの配置（docs/nd-factory/panel-layout.md）。パネルの配置で描く幅で、サイドバー・チャットのタブ・ページ・文書・進捗・実行の詳細・承認待ちの詳細・エディター・設定を Dockview のパネルに描き、
// ドラッグ・「⋯」の項目・キーボードで別のペインへ動かす・大きさを変える・閉じる・最大化する（「動かし方」）。ペインは増やさず分けない（panes.ts）。サイドバーは動かさない。配置は端末に覚える（kept-layout.ts）。
// 2 列の形（640〜1023 px）では、サイドバーと、ほかのすべてをまとめた 1 つのペインだけにし、別のペインへ移す操作を出さない（「幅ごとの形」）。どちらの形で描くかは枠が選ぶ（ui/app-frame.tsx）。
// 会話はセッションごとの、文書は文書ごとの、承認待ちの詳細は一覧の行ごとの、実行の詳細は実行ごとの、開いているファイルはファイルごとのタブで開き、URL はフォーカスのあるパネルの中身を指す（「セッションのタブ」「文書のパネル」「URL と戻る」）

// 色は ui/ui.css の .nd-panels が今のトークンへ当てる。Dockview の持つテーマの色は使わない
const THEME: DockviewTheme = { name: "nd", className: "nd-panels" };

const storage = () => window.localStorage;

/** 矢印キー 1 回で境目を動かす幅（px） */
const SASH_STEP = 16;

// 描き先と、描き先をパネルへ付けたことを知らせる口
const HostsContext = createContext<{ hosts: PanelHosts; placed: (kind: PanelKindId) => void; detailShown: (id: DetailTabId | EditorPanelId, shown: boolean) => void } | null>(null);

function Slot({ api }: IDockviewPanelProps) {
  const { hosts, placed } = useContext(HostsContext)!;
  const kind = api.component as PanelKindId;
  const host = isDockPanelId(api.id) ? hosts.dock(api.id) : hosts[kind as HostedKindId];
  return <HostSlot host={host} onPlaced={() => placed(kind)} />;
}

/** 描き先へ枠が描く中身のうち、見えない間も残すもの（詳細のタブ・ファイルのタブ・ヘルプ）。読んでいた位置は、見えるようになったら戻す */
function KeptSlot({ api, host, onShown }: { api: IDockviewPanelProps["api"]; host: HTMLElement; onShown?: (shown: boolean) => void }) {
  const { placed } = useContext(HostsContext)!;
  const { shown, box, onScroll } = useShownBody(api);
  useLayoutEffect(() => onShown?.(shown), [api.id, shown]);
  // 中身は portal で描き、スクロールの事象がこの部品の React の木を通らないので、文書の事象で受ける
  useEffect(() => {
    const element = box.current!;
    element.addEventListener("scroll", onScroll, { capture: true });
    return () => element.removeEventListener("scroll", onScroll, { capture: true });
  }, []);
  return (
    <div className="nd-slot" ref={box}>
      <HostSlot host={host} onPlaced={() => placed(api.component as PanelKindId)} />
    </div>
  );
}

/** ヘルプのパネルの中身。読むだけで URL を自分では移さないので、見えない間も残し、読んでいた文書と位置を保つ */
function HelpSlot({ api }: IDockviewPanelProps) {
  return <KeptSlot api={api} host={useContext(HostsContext)!.hosts.help} />;
}

/**
 * 会話のタブから離して枠が描くタブ（承認待ちの詳細・実行の詳細・ファイルのタブ）の中身。描き先へ枠が描く。見えているかを枠へ知らせ、見えない間の読み直しを止める
 */
function FramedSlot({ api }: IDockviewPanelProps) {
  const { hosts, detailShown } = useContext(HostsContext)!;
  const id = api.id as DetailTabId | EditorPanelId;
  return <KeptSlot api={api} host={hosts.dock(id)} onShown={(shown) => detailShown(id, shown)} />;
}

// チャットのタブと文書のパネルの中身を描く口。チャットのタブの owner は最後にフォーカスのあった会話か、文書の owner は URL がこのタブを指しているか
type TabBodies = {
  chat: (ids: SessionIds, owner: boolean) => ReactNode;
  nameOf: (ids: SessionIds) => string | null;
  // 中継の切り替えでつながる会話の、今の会話
  currentOf: CurrentOf;
  // 会話のつながりが分かっているか。一覧を初めて読み終えるまでは偽
  linksKnown: boolean;
  hasDraft: (ids: SessionIds) => boolean;
  document: (projectId: string, owner: boolean) => ReactNode;
  // 詳細のタブの題（その行か実行の題）。まだ分からないか、見られない依頼では null
  detailTitleOf: (id: DetailTabId) => string | null;
};
// talk は、会話のペインで見ている会話のパス（PanelLayout の ownerTalk）。URL がページか文書を指す間は null。
// routed は、設定かヘルプのパネルにフォーカスがあるか。その間は、帯と読み飛ばしの行き先をそのパネルが持つ
// focusLost は、URL の中身を開いたときに、フォーカスのあった中身が同じペインの後ろに隠れて、フォーカスが外れたか
const TabBodiesContext = createContext<(TabBodies & { talk: string | null; routed: boolean; focusLost: { current: boolean } }) | null>(null);

/** フォーカスが、パネルの中身にあるか */
const isFocusInBody = (): boolean => document.activeElement?.closest("[data-panel-host]") != null;

/**
 * パネルの中に直に描く中身の、見え方と読んでいた位置。見えない間（ペインで選んでいないタブ）は Dockview が DOM から外し、本文の欄の位置が失われるので、
 * 見えている間に覚え、見えるようになったら戻す（末尾にいたら末尾へ）
 */
function useShownBody(api: IDockviewPanelProps["api"]) {
  const [shown, setShown] = useState(api.isVisible);
  const box = useRef<HTMLDivElement>(null);
  const kept = useRef<{ place: ReadingPlace; bottom: boolean } | null>(null);
  useEffect(() => {
    setShown(api.isVisible);
    const changed = api.onDidVisibilityChange((event) => setShown(event.isVisible));
    return () => changed.dispose();
  }, [api]);
  useLayoutEffect(() => {
    const body = box.current?.querySelector<HTMLElement>(PANEL_BODY);
    if (!shown || body == null || kept.current === null) return;
    if (kept.current.bottom) body.scrollTop = body.scrollHeight;
    else returnTo(kept.current.place, body);
  }, [shown]);
  const onScroll = (event: { target: EventTarget | null }) => {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(PANEL_BODY)) return;
    const body = event.target;
    kept.current = { place: placeIn(body), bottom: body.scrollTop + body.clientHeight >= body.scrollHeight - 2 };
  };
  return { shown, box, onScroll };
}

/**
 * ほかのタブの中のリンクで URL がこのタブへ移ったら、フォーカスもこのタブの本文へ移す。Dockview はフォーカスがペインの外から入ったときだけペインを選び直すので、
 * 元のペインに残すと、元の会話をもう一度押しても URL が戻らない
 */
function useFocusOnOpen(owner: boolean, shown: boolean, box: { readonly current: HTMLElement | null }, key: string): void {
  useEffect(() => {
    const from = document.activeElement?.closest(".dv-groupview");
    if (!owner || !shown || from == null || document.activeElement!.closest("[data-panel-host]") === null || from.contains(box.current)) return;
    box.current?.querySelector<HTMLElement>("main")?.focus({ preventScroll: true });
  }, [owner, shown, key]);
}

/**
 * チャットのタブの中身。会話の部品をパネルの中に直に描く。見えない間（ペインで選んでいないタブ）は Dockview が DOM から外し、
 * 中の読み直しを止める（docs/nd-factory/panel-layout.md の「見えないパネル」）。部品は残すので、書きかけと会話の状態はタブを替えても残る。
 * 中で文字を入れると、プレビューのタブを固定する
 */
function ChatSlot({ api, containerApi }: IDockviewPanelProps) {
  const tabs = useContext(TabBodiesContext)!;
  const { placed } = useContext(HostsContext)!;
  const ids = sessionOfPanel(api.id)!;
  // URL と会話のペインは、つながる会話のどれで開いても、このタブを指す。中継が会話を切り替えても、開いたときの URL のまま続きを出す
  const own = (path: string): boolean => {
    const at = idsOfPath(path);
    return at !== null && isSameTalk(at, ids, tabs.currentOf);
  };
  const owner = tabs.talk !== null && own(tabs.talk);
  const path = owner ? tabs.talk! : sessionPath(tabs.currentOf(ids));
  const focused = owner && !tabs.routed;
  // URL がほかのパネルかほかの会話を指している間は、後ろの値の無い自分のパスを読む
  const routed = useLocation();
  const pointed = own(routed.pathname);
  const here = pointed ? routed : path;
  const place = useMemo((): Place => (typeof here === "string" ? { pathname: here, search: "", state: null, key: "" } : here), [here]);
  const { shown, box, onScroll } = useShownBody(api);
  // 同じ会話の中の移動（進捗や承認待ちの詳細を開くなど）では動かさない。URL がこの会話を指していなければ（ページから問い合わせの一覧を開き、
  // ページの後ろで隠れていたこのタブが見えるようになったときなど）フォーカスを移さない。移すと会話のペインが選ばれ、URL が会話へ戻る
  useFocusOnOpen(owner && pointed, shown, box, api.id);
  useLayoutEffect(() => placed("chat"), []);
  const name = tabs.nameOf(ids);
  return (
    <div className="nd-slot" ref={box} data-panel-host="chat" onInput={() => pinPanel(containerApi, api.id)} onScrollCapture={onScroll}>
      <PollingShownContext value={shown}>
        <PlaceContext value={place}>
          <SessionTabContext value={{ owner, focused, name }}>{tabs.chat(ids, focused)}</SessionTabContext>
        </PlaceContext>
      </PollingShownContext>
    </div>
  );
}

/** 見つからないか、見る権限が無くなったことを受けて、タブを配置から外す。URL が指す間は、理由を読めるように残す。返す関数で知らせる */
function useRemovedWhenGone(api: IDockviewPanelProps["api"], containerApi: DockviewApi, owner: boolean): () => void {
  const [gone, setGone] = useState(false);
  useEffect(() => {
    const panel = containerApi.getPanel(api.id);
    if (gone && !owner && panel !== undefined) containerApi.removePanel(panel);
  }, [gone, owner]);
  return () => setGone(true);
}

// フォーカスの移動で URL を文書へ替えたときに、履歴の値に付ける印。文書の中の移動でないので、読んでいた位置を動かさない
const FOCUS_MOVED = { panelFocus: true } as const;
const isFocusMove = (state: unknown): boolean => (state as Partial<typeof FOCUS_MOVED> | null)?.panelFocus === true;

/** 文書のタブの中身。URL がこの文書を指していない間は、最後に指していたときの URL の版・表示・見出しのまま描く */
function DocumentSlot({ api, containerApi, params }: IDockviewPanelProps<{ to: string }>) {
  const bodies = useContext(TabBodiesContext)!;
  const { placed } = useContext(HostsContext)!;
  const routed = useLocation();
  const own = documentUrlOf(params.to)!;
  const owner = documentUrlOf(urlTextOf(routed))?.id === api.id;
  const { shown, box, onScroll } = useShownBody(api);
  const follows = owner && !keepsFocus(routed.state);
  useFocusOnOpen(follows, shown, box, routed.key);
  // 同じペインの会話か文書のリンクで開くと、リンクごと隠れてフォーカスが外れるので、この文書の本文で受ける
  useEffect(() => {
    if (!follows || !shown || !bodies.focusLost.current) return;
    bodies.focusLost.current = false;
    if (document.activeElement === document.body) box.current?.querySelector<HTMLElement>("main")?.focus({ preventScroll: true });
  }, [follows, shown, routed.key]);
  const keptAt = (): DocumentTab["location"] => {
    const { pathname, search, hash } = new URL(params.to, window.location.origin);
    return { pathname, search, hash, state: null, key: "kept" } as DocumentTab["location"];
  };
  const [first] = useState(keptAt);
  const held = useRef(first);
  // 一覧で版を替えたら、URL が指していないタブもその版にする
  const given = useRef(params.to);
  if (given.current !== params.to) {
    given.current = params.to;
    if (urlTextOf(held.current) !== params.to) held.current = keptAt();
  }
  if (owner && (!isFocusMove(routed.state) || urlTextOf(routed) !== urlTextOf(held.current))) held.current = routed;
  const location = held.current;
  const gone = useRemovedWhenGone(api, containerApi, owner);
  useLayoutEffect(() => placed("document"), []);
  const tab = useMemo((): DocumentTab => ({ location, named: (title) => api.setTitle(title), gone }), [location, api]);
  return (
    <div className="nd-slot" ref={box} data-panel-host="document" onScrollCapture={onScroll}>
      <PollingShownContext value={shown}>
        <DocumentTabContext value={tab}>{bodies.document(own.projectId, owner)}</DocumentTabContext>
      </PollingShownContext>
    </div>
  );
}

/** システムメッセージの履歴。どの URL にも依らないので、パネルの中に直に描く */
function MessagesSlot({ api }: IDockviewPanelProps) {
  const { shown, box, onScroll } = useShownBody(api);
  return (
    <div className="nd-slot" ref={box} data-panel-host="messages" onScrollCapture={onScroll}>
      <div className="nd-body">
        <MessageHistory shown={shown} />
      </div>
    </div>
  );
}

// サイドバーの中身は、サイドバー（side）が描く
const COMPONENTS: Record<Exclude<PanelKindId, SideKindId>, FunctionComponent<IDockviewPanelProps>> = { side: Slot, chat: ChatSlot, page: Slot, document: DocumentSlot, progress: Slot, scenarios: Slot, run: FramedSlot, test: FramedSlot, waiting: FramedSlot, editor: FramedSlot, settings: Slot, help: HelpSlot, messages: MessagesSlot };

// パネルを閉じる操作。種類ごとの閉じ方（横のパネルを閉じる・チャットと文書のタブを外す）へつなぐ
const CloseContext = createContext<(panel: IDockviewPanel) => void>(() => {});

/** ファイルのタブに出す値（editor-file-label.tsx） */
const FileLabelsContext = createContext<ReadonlyMap<string, FileLabel>>(new Map());

/**
 * タブ。閉じられない種類（ページ）は「×」を出さない。「×」はポインターの操作だけのもので、タブ（role="tab"）の中にフォーカスできる部品を置かない。
 * キーボードでは、タブにフォーカスして Delete か、「⋯」の「このパネルを閉じる」で閉じる。中ボタンでも閉じる。
 * プレビューのタブは題を斜体で出し、ダブルクリックで固定する。ほかのタブはダブルクリックで最大化して戻す
 */
function Tab({ api, containerApi }: IDockviewPanelHeaderProps) {
  const { t } = useI18n();
  const close = useContext(CloseContext);
  const [title, setTitle] = useState(api.title);
  // パネルのパラメーター（初めに渡した値と、後から変えた値を合わせたもの）。api.getParameters は後から変えた値だけを返す
  const previewNow = () => isPreview({ params: containerApi.getPanel(api.id)?.params });
  const [preview, setPreview] = useState(previewNow);
  useEffect(() => {
    setTitle(api.title);
    setPreview(previewNow());
    const changed = api.onDidTitleChange((event) => setTitle(event.title));
    const params = api.onDidParametersChange(() => setPreview(previewNow()));
    return () => {
      changed.dispose();
      params.dispose();
    };
  }, [api]);
  const kind = api.component;
  const file = useContext(FileLabelsContext).get(api.id);
  const closable = isPanelKind(kind) && PANEL_KINDS[kind].closable;
  const onClose = (event: ReactMouseEvent) => {
    event.preventDefault();
    const panel = containerApi.getPanel(api.id);
    if (closable && panel !== undefined) close(panel);
  };
  const onDoubleClick = () => {
    if (preview) pinPanel(containerApi, api.id);
    else toggleMaximized(api.group);
  };
  return (
    <div className="dv-default-tab" data-layout-tab={kind} data-layout-panel={api.id} data-preview={preview ? "true" : undefined} onAuxClick={(event) => event.button === 1 && onClose(event)} onDoubleClick={onDoubleClick}>
      <span className="dv-default-tab-content" title={file?.place ?? (isDetailTabId(api.id) ? title : undefined)}>
        {file === undefined ? (
          title
        ) : (
          <FileLabelText label={file} />
        )}
      </span>
      {closable ? (
        <span className="dv-default-tab-action" aria-hidden="true" title={t("frame.panels.close")} onPointerDown={(event) => event.preventDefault()} onClick={onClose}>
          <Icon>
            <path d="M6 6l12 12M18 6 6 18" />
          </Icon>
        </span>
      ) : null}
    </div>
  );
}

/** ペインを最大化するか、最大化していれば元の大きさに戻す。ほかに見えているペインが無ければ何もしない */
function toggleMaximized(group: IDockviewPanel["group"]): void {
  if (group.api.isMaximized()) group.api.exitMaximized();
  else if (group.api.location.type === "grid" && group.api.isVisible) group.api.maximize();
}

/** そのパネルのペインで選んでいるタブへ、フォーカスを移す */
function focusTab(panel: IDockviewPanel | undefined): void {
  panel?.group.element.querySelector<HTMLElement>(".dv-tab.dv-active-tab")?.focus();
}

/** id のパネルがプレビューのタブなら固定する */
function pinPanel(containerApi: DockviewApi, id: string): void {
  const panel = containerApi.getPanel(id);
  if (panel !== undefined) pinTab(panel);
}

// パネルの題。描くときに今の言語と名前で付ける（retitle）
const titleOf = (panel: IDockviewPanel) => panel.title ?? panel.id;

/** 進捗のパネルに覚えた、固定したセッションの会話のパス */
const pinOf = (panel: Pick<IDockviewPanel, "params"> | undefined): string | null => {
  const pin = panel?.params?.["pin"];
  return typeof pin === "string" ? pin : null;
};

/** ペインの右上の「⋯」。別のペインへ移す・最大化する・閉じる・初めの配置に戻すを、キーボードからも選べるようにする。タブの列を出さないサイドバーには描かない */
function GroupActions({ activePanel, group, containerApi }: IDockviewHeaderActionsProps) {
  const { t } = useI18n();
  const close = useContext(CloseContext);
  const reset = useContext(ResetContext);
  const homeNow = useContext(HomeContext);
  const form = useContext(FormContext);
  if (activePanel === undefined || activePanel.api.component === "side") return null;
  const kind = activePanel.api.component;
  const others = containerApi.groups.filter((other) => other !== group && other.api.isVisible);
  const maximized = group.api.isMaximized();
  const title = titleOf(activePanel);
  // 出ていないペインも行き先に出す。2 列の形では、別のペインへ移す項目を出さない
  const targets = form === "desktop" ? MOVE_PANES.filter((pane) => pane !== group.id) : [];
  return (
    <Menu className="nd-layout-menu" label="⋯" name={t("frame.panels.menuOf", { name: title })}>
      {(done) => (
        <>
          <MenuGroup>
            {targets.length > 0 && isPanelKind(kind) ? (
              <p className="nd-note nd-menu-reason" data-part="panel-home">
                {t("frame.panels.opensIn", { name: t(kindName(kind)), pane: t(PANES[homeNow(kind)].title) })}
              </p>
            ) : null}
            {targets.map((pane) => (
              <MenuItem
                key={pane}
                icon="move"
                onSelect={() => {
                  done();
                  moveToPane(containerApi, [activePanel], pane);
                  // 空いたペインは「⋯」ごと消えるので、キーボードで続けられるよう、動かしたタブへフォーカスを移す
                  focusTab(activePanel);
                }}
                data-control={`move-to-${pane}`}
              >
                {t("frame.panels.moveTo", { pane: t(PANES[pane].title) })}
              </MenuItem>
            ))}
            {maximized ? (
              <MenuItem icon="restore" onSelect={() => (done(), group.api.exitMaximized())} data-control="restore">
                {t("frame.panels.restore")}
              </MenuItem>
            ) : others.length > 0 ? (
              <MenuItem icon="maximize" onSelect={() => (done(), group.api.maximize())} data-control="maximize">
                {t("frame.panels.maximize")}
              </MenuItem>
            ) : null}
            {isPanelKind(kind) && PANEL_KINDS[kind].closable ? (
              <MenuItem icon="close" onSelect={() => (done(), close(activePanel))} data-control="close">
                {t("frame.panels.close")}
              </MenuItem>
            ) : null}
          </MenuGroup>
          <MenuGroup>
            <MenuItem icon="restart" onSelect={() => (done(), reset())} data-control="reset">
              {t("frame.panels.reset")}
            </MenuItem>
          </MenuGroup>
        </>
      )}
    </Menu>
  );
}

const ResetContext = createContext<() => void>(() => {});

// その種類の今の出現場所。「⋯」に出す
const HomeContext = createContext<(kind: PanelKindId) => PaneId>((kind) => homeOf({}, kind));

/** サイドバーへのドラッグか。ほかの種類は入れないので、枠を出さず、落としても動かさない */
const isOverSide = (event: DockviewWillDropEvent | DockviewWillShowOverlayLocationEvent): boolean => event.group?.id === "side";

/** ポインターの下のペイン。落とす位置を決める口（dropPositionResolver）は、どのペインの上かを渡さない */
function paneUnder(api: DockviewApi, { clientX: x, clientY: y }: { clientX: number; clientY: number }): string | undefined {
  return api.groups.find((group) => {
    const box = group.element.getBoundingClientRect();
    return group.api.isVisible && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  })?.id;
}

// 配置の形。2 列の形では、別のペインへ移す項目を出さない
const FormContext = createContext<LayoutForm>("desktop");

/** 同じペインのタブの列へのドロップか。2 列の形では、タブの順を変えるこのドロップだけを受ける */
const isReorder = (event: DockviewWillShowOverlayLocationEvent): boolean =>
  (event.kind === "tab" || event.kind === "header_space") && event.group !== undefined && event.getData()?.groupId === event.group.id;

/**
 * 境目（Dockview の .dv-sash）をキーボードで動かせるようにする。Dockview の無償の部分の境目はポインターだけを受けるので（detail/panel-layout.md の
 * 「入れた版と境目のキーボード」）、`separator` の役とフォーカスを付け、矢印キー・Home・End をドラッグと同じポインターの事象に置き換えて渡す
 */
function decorateSashes(root: HTMLElement, label: string): void {
  for (const sash of root.querySelectorAll<HTMLElement>(".dv-split-view-container > .dv-sash-container > .dv-sash")) {
    const container = sash.parentElement!.parentElement!;
    const across = container.classList.contains("dv-horizontal");
    const index = [...sash.parentElement!.children].indexOf(sash);
    const view = container.querySelector(":scope > .dv-view-container")?.children[index] as HTMLElement | undefined;
    const size = (element: HTMLElement) => Math.round(across ? element.getBoundingClientRect().width : element.getBoundingClientRect().height);
    sash.tabIndex = 0;
    sash.setAttribute("role", "separator");
    sash.setAttribute("aria-label", label);
    sash.setAttribute("aria-orientation", across ? "vertical" : "horizontal");
    sash.setAttribute("aria-valuemin", "0");
    sash.setAttribute("aria-valuemax", String(size(container)));
    sash.setAttribute("aria-valuenow", String(view === undefined ? 0 : size(view)));
    if (sash.dataset["keys"] === undefined) {
      sash.dataset["keys"] = "";
      sash.addEventListener("keydown", (event) => {
        const delta = sashDelta(event, across);
        if (delta === null) return;
        event.preventDefault();
        dragSash(sash, delta, across);
      });
      // ダブルクリックで、両隣のペインを半分ずつにする
      sash.addEventListener("dblclick", () => {
        const views = container.querySelector(":scope > .dv-view-container")?.children;
        const at = [...sash.parentElement!.children].indexOf(sash);
        const [before, after] = [views?.[at], views?.[at + 1]] as (HTMLElement | undefined)[];
        if (before === undefined || after === undefined) return;
        dragSash(sash, Math.round((size(before) + size(after)) / 2 - size(before)), across);
      });
    }
  }
}

/** 境目を動かすキーの、動かす量（px）。動かすキーでなければ null */
function sashDelta(event: KeyboardEvent, across: boolean): number | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  const far = Number.MAX_SAFE_INTEGER / 4;
  const keys: Readonly<Record<string, number>> = across
    ? { ArrowLeft: -SASH_STEP, ArrowRight: SASH_STEP, Home: -far, End: far }
    : { ArrowUp: -SASH_STEP, ArrowDown: SASH_STEP, Home: -far, End: far };
  return keys[event.key] ?? null;
}

/** 境目を delta だけ動かす。Dockview の境目が受けるドラッグと同じポインターの事象を渡すので、下限と上限もドラッグと同じに効く */
function dragSash(sash: HTMLElement, delta: number, across: boolean): void {
  const box = sash.getBoundingClientRect();
  const at = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  const to = across ? { ...at, clientX: at.clientX + delta } : { ...at, clientY: at.clientY + delta };
  const pointer = { bubbles: true, pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0 } as const;
  sash.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, ...at }));
  sash.ownerDocument.dispatchEvent(new PointerEvent("pointermove", { ...pointer, ...to }));
  sash.ownerDocument.dispatchEvent(new PointerEvent("pointerup", { ...pointer, ...to }));
}

export type PanelLayoutProps = {
  // 配置の形。描いている間は替えない（形を替えるときは、部品を作り直して、その形で覚えた配置から始め、前の形で開いていたパネルを引き継ぐ）
  form: LayoutForm;
  hosts: PanelHosts;
  dock: PanelDock & { state: DockState };
  // サイドバーを開いているか。畳んでいる間は配置から外す
  sideOpen: boolean;
  // サイドバーに出している中身。題を、読み上げの領域の名前にする
  sideKind: SideKindId;
  // 初めの配置の大きさ（今のサイドバーと、会話の横のパネルの幅）
  widths: InitialWidths;
  // 進捗・実行の詳細・承認待ちの詳細・エディターのパネルが出している場所
  panels: DockPanels;
  // 会話のペインに出す会話。最後にフォーカスのあった会話で、まだ無ければ null
  session: SessionIds | null;
  // 見ている文書。ほかの URL（文書の一覧を含む）では null。設定かヘルプのパネルにフォーカスがある間は、前に見ていた文書のまま
  documentUrl: OpenDocumentUrl | null;
  // 文書のタブを閉じたか、見られなくなって外した
  onDocumentClosed: (id: string) => void;
  // 会話・文書・承認待ちのほかのルートの中身をページのタブに描くか。設定かヘルプのパネルにフォーカスがある間は、前に見ていた中身で決める
  page: boolean;
  // ページのタブの題（そのタブに描くルートの題）
  pageTitle: string;
  // チャットのタブと文書のパネルの中身と、チャットのタブの題にするセッションの名前（一覧にまだ無ければ null）
  bodies: TabBodies;
  // サイドバーのペインの幅を境目で変えたときに呼ぶ。閉じて開き直したときと、初めの配置に戻したときに同じ幅で出す
  onSideWidth: (width: number) => void;
  // 設定とヘルプのパネルを開いているか。開いている間は配置に置き、閉じている間は配置から外す
  routedOpen: Readonly<Record<RoutedKind, boolean>>;
  // 今の URL が指すパネル。talk は設定とヘルプのほかのパネル。変わったら、そのパネルのタブを選ぶ
  focus: "talk" | RoutedKind;
  // 設定・ヘルプのパネルとページのタブの間で、人がタブを選んだ。ほかのパネルへ移るときの URL は、この部品が替える
  onFocus: (target: "page" | RoutedKind) => void;
  // 人が設定かヘルプのタブを閉じた。next は、その後に見るタブ
  onCloseRouted: (kind: RoutedKind, next: TalkTarget) => void;
  // 設定かヘルプのパネルが見えているか（ペインで選んでいるタブか）が変わった
  onRoutedShown: (kind: RoutedKind, shown: boolean) => void;
  // 詳細のタブかファイルのタブが見えているか（ペインで選んでいるタブか）が変わった
  onDetailShown: (id: DetailTabId | EditorPanelId, shown: boolean) => void;
  // 開いているファイルごとの、タブに出す値
  fileLabels: ReadonlyMap<EditorPanelId, FileLabel>;
  // 中身の描き先をパネルへ付けた後に、付けるたびに 1 度呼ぶ。中身は文書に付いた描き先へ描き始め、描いた直後に大きさを測る部品が文書の外で測らないようにする
  onPlaced: (kind: PanelKindId) => void;
};

/** パネルの配置 */
export function PanelLayout({
  form,
  hosts,
  dock,
  sideOpen,
  sideKind,
  widths,
  panels,
  session,
  documentUrl,
  onDocumentClosed,
  page,
  pageTitle,
  bodies,
  routedOpen,
  focus,
  onFocus,
  onCloseRouted,
  onRoutedShown,
  onDetailShown,
  fileLabels,
  onSideWidth,
  onPlaced,
}: PanelLayoutProps) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const root = useRef<HTMLDivElement>(null);
  const { nameOf, currentOf, linksKnown, hasDraft, detailTitleOf } = bodies;
  const openFiles = useOpenFiles();
  const now = { openFiles, fileLabels, sideOpen, sideKind, widths, t, onPlaced, onSideWidth, panels, session, documentUrl, page, pageTitle, nameOf, detailTitleOf, currentOf, linksKnown, location, navigate, routedOpen, focus, onFocus, onRoutedShown, onDocumentClosed };
  const latest = useRef(now);
  latest.current = now;
  // 設定とヘルプのパネルが見えているかを、変わったときだけ知らせる
  const shownBefore = useRef<Partial<Record<RoutedKind, boolean>>>({});
  const reportShown = (api: DockviewApi) => {
    for (const kind of ROUTED_KINDS) {
      const shown = api.getPanel(kind)?.api.isVisible ?? false;
      if (shownBefore.current[kind] === shown) continue;
      shownBefore.current[kind] = shown;
      latest.current.onRoutedShown(kind, shown);
    }
  };
  const placed = (kind: PanelKindId) => latest.current.onPlaced(kind);
  // 人が決めたペインの大きさ。消えているペインを同じ大きさで戻すのに使う
  const sizes = useRef<PaneSizes | null>(null);
  sizes.current ??= keptSizes(storage);
  // 人が動かした種類の出現場所（docs/nd-factory/panel-layout.md の「出現場所の記憶」）
  const homes = useRef<PanelHomes | null>(null);
  homes.current ??= keptHomes(storage);
  const homeNow = (kind: PanelKindId): PaneId => homeOf(homes.current!, kind);
  // パネルを足すペイン。2 列の形では、出現場所を使わず 1 つのペインにする（openPane）
  const homeIn =
    (api: DockviewApi): OpenHome =>
    (kind) =>
      openPane(api, homeNow(kind), form);
  // 最後に会話にフォーカスのあったペイン。会話を閉じた後に、代わりに見る会話を選ぶのに使う
  const lastTalk = useRef<IDockviewPanel["group"] | null>(null);
  // 会話のペインで最後に見せた会話のパス
  const talkShown = useRef<string | null>(null);
  // 配置を URL に合わせて変えている間は真。その間のフォーカスの移動では URL を変えない。覚えた配置を開き直してから初めて URL に合わせるまでも真
  const quiet = useRef(true);
  const quietly = (change: () => void) => {
    const before = quiet.current;
    quiet.current = true;
    try {
      change();
    } finally {
      quiet.current = before;
    }
  };

  // パネルの題を、今の言語と名前で付け直す。チャットのタブはセッションの名前（一覧にまだ無ければ「セッション」）、ページは URL のルートの題、
  // 文書は読めた題（読めるまでは「文書」）、承認待ちの詳細と実行の詳細はその行と実行の題（分かるまでは種類の名前）、ファイルのタブは見分けと場所を添えたファイルの名前
  const titleNow = (panel: IDockviewPanel): string => {
    const kind = panel.api.component;
    const ids = sessionOfPanel(panel.id);
    if (ids !== null) return latest.current.nameOf(ids) ?? latest.current.t(PANEL_KINDS.chat.title);
    if (kind === "page") return latest.current.pageTitle;
    if (kind === "document" && panel.title !== undefined && panel.title !== panel.id) return panel.title;
    if (isDetailTabId(panel.id)) return latest.current.detailTitleOf(panel.id) ?? latest.current.t(PANEL_KINDS[dockKindOfPanel(panel.id)].title);
    if (kind === "side") return latest.current.t(PANEL_KINDS[latest.current.sideKind].title);
    const file = latest.current.fileLabels.get(panel.id as EditorPanelId);
    if (file !== undefined) return tabTitle(file, latest.current.t("local.editor.unsaved"));
    return isPanelKind(kind) ? latest.current.t(PANEL_KINDS[kind].title) : panel.id;
  };
  const retitle = (api: DockviewApi) => {
    for (const panel of api.panels) {
      const title = titleNow(panel);
      if (panel.title !== title) panel.api.setTitle(title);
    }
  };
  // 設定かヘルプのパネルを、開閉に合わせて出し入れする。足すときは出現場所に置く
  const syncRouted = (api: DockviewApi, kind: RoutedKind) => {
    const panel = api.getPanel(kind);
    if (!latest.current.routedOpen[kind]) {
      if (panel !== undefined) api.removePanel(panel);
      return;
    }
    const shown =
      panel ??
      api.addPanel({
        id: kind,
        component: kind,
        position: { referenceGroup: homeIn(api)(kind) },
        title: latest.current.t(PANEL_KINDS[kind].title),
        inactive: true,
      });
    // 中身が描く前に文書へ付くよう、描き先をすぐにパネルへ付ける（横のパネルと同じ）
    const content = shown.view.content.element;
    if (!content.contains(hosts[kind])) content.append(hosts[kind]);
  };
  // 最後にフォーカスのあった会話のチャットのタブか、URL が指すほかのルートのページか文書のタブを開く。
  // URL が横のパネルを指していれば、会話はペインの中で見せるだけにし、フォーカスを横のパネルへ移しただけか、同じ会話の実行の詳細を開いたなら、会話と同じペインで見ている進捗・文書・設定・ヘルプを隠さない。URL が設定かヘルプを指す間は、会話と文書のタブをそのまま残し、どちらにもタブが無ければ、案内を出すページを置く
  const showTalk = (api: DockviewApi) => {
    const { session: ids, documentUrl: url, page: onPage, pageTitle: title, panels: shown, focus: target, t: text, location: at } = latest.current;
    const openHome = homeIn(api);
    if (target !== "talk") {
      if (!api.panels.some(({ api: { component } }) => isContentKind(component) && !isDockKind(component))) showPage(api, title, openHome);
    } else if (onPage) showPage(api, title, openHome);
    else if (url !== null) {
      showDocument(api, url, text(PANEL_KINDS.document.title), openHome, keepsFocus(at.state), isNewPreview);
      removePage(api);
    } else if (ids === null) removePage(api);
    else {
      const { url: dockUrl, talk } = shown.places;
      const keeps = isByFocus(at) || (dockUrl !== null && isTalkDetailId(dockUrl) && talkShown.current === talk);
      showSession(api, ids, latest.current.nameOf(ids) ?? text(PANEL_KINDS.chat.title), dockUrl === null ? "active" : keeps ? "kept" : "visible", openHome, latest.current.currentOf, latest.current.linksKnown);
      talkShown.current = talk;
    }
  };
  // URL が指す横のパネルか、エディターの URL なら、そのセッションで最後に見たファイルのタブ
  const panelOfUrl = (api: DockviewApi, url: DockPlaces["url"]): IDockviewPanel | undefined => {
    if (url === null) return undefined;
    const id = isSessionFilesId(url) ? lastSeenFile(latest.current.openFiles.rows, containerOfFiles(url))?.id : url;
    return id === undefined ? undefined : api.getPanel(id);
  };
  // 今の URL が、この文書のタブを指しているか
  const isDocumentOwner = (panel: IDockviewPanel): boolean => {
    const url = latest.current.documentUrl;
    return latest.current.focus === "talk" && url !== null && url.id === panel.id;
  };
  // チャットのタブが指す会話のパス。会話のペインで見ている会話なら開いたときのまま、ほかは今の会話
  const pathOf = (panel: IDockviewPanel): string => {
    const { panels: shown, currentOf: current } = latest.current;
    const ids = sessionOfPanel(panel.id)!;
    const talk = shown.places.talk === null ? null : idsOfPath(shown.places.talk);
    return sessionPath(talk !== null && isSameTalk(talk, ids, current) ? talk : current(ids));
  };
  // フォーカスに合わせて移ったが、まだ描いていない URL。別のペインの隠れたタブを押すと、Dockview はそのペインで選んでいたタブと、押したタブの 2 回を続けて知らせる。
  // 2 回目では今の URL（latest）が古いので、もうその中身を指していると見えても移る。key は移る前の URL の履歴の値
  const following = useRef<{ key: string; to: "dock" | "other" } | null>(null);
  const pending = () => (following.current?.key === latest.current.location.key ? following.current.to : null);
  const follow = (to: "dock" | "other", move: () => void) => {
    following.current = { key: latest.current.location.key, to };
    move();
  };
  const followTalk = (panel: IDockviewPanel, replace: boolean) => {
    const { location: now, panels: shown, navigate } = latest.current;
    const path = pathOf(panel);
    const { url } = shown.places;
    const { api } = dock.state;
    const pointed = api === null ? undefined : panelOfUrl(api, url);
    const before = pending();
    if (now.pathname !== path || shown.places.talk !== path || before === "other") follow("other", () => void navigate(path, { replace }));
    // 同じペインにある、同じ会話の横のパネルから会話のタブへ移るとパネルは隠れ、最後のファイルを閉じるとパネルは無くなる。1 つずつ出す幅へ狭めても読み直しても会話が出るよう、URL も会話にする
    else if (before === "dock" || (url !== null && (pointed === undefined || pointed.group === panel.group))) follow("other", () => void navigate(path, { replace: true, state: BY_FOCUS }));
  };
  const followDock = (id: DockPanelId) => {
    const { panels: shown, navigate } = latest.current;
    const place = dockPlace(shown.places, id);
    if (place === null || (shown.places.url === id && pending() === null)) return;
    follow("dock", () => void navigate({ pathname: place.pathname, search: place.search }, { replace: true, state: { ...(place.state as object | null), ...BY_FOCUS } }));
  };
  // URL が指しているファイルのタブ。閉じたか消えたときに、隣のタブへ移るのに使う
  const pointedFile = useRef<string | null>(null);
  // ファイルのタブへ移ったら、最後に見たファイルにし、URL をそのセッションのエディターにする。どのファイルかは URL に入れない
  const followFile = (id: EditorPanelId) => {
    const at = openFileAt(id);
    const row = latest.current.openFiles.rows.find((one) => one.id === id);
    const ids = row === undefined ? null : idsOfPath(row.talk);
    if (at === null || row === undefined || ids === null) return;
    if (!row.current) at.open.show(row.path);
    if (latest.current.page) return;
    pointedFile.current = id;
    if (latest.current.panels.places.url === sessionFilesId(ids) && pending() === null) return;
    follow("dock", () => void latest.current.navigate({ pathname: row.talk, search: withPanel("", { panel: "editor" }) }, { replace: true, state: BY_FOCUS }));
  };
  // フォーカスが移ったら、URL をそのパネルの中身にする。フォーカスの移動は履歴に積まない。ページ（R2 など）から会話か文書へ移るときは積み、
  // ページを開いている間に横のパネルへ移っても、ページを閉じない。設定・ヘルプのパネルとページの間の移動は、そのタブで開いていた URL へ置き換える（screens/frame/panel-routes.ts）。
  // サイドバーにフォーカスがある間は、前の URL のままにする
  const followFocus = (panel: IDockviewPanel | undefined) => {
    if (panel === undefined) return;
    const kind = panel.api.component;
    if (kind === "chat" || kind === "page") lastTalk.current = panel.group;
    if (quiet.current) return;
    const { page: onPage, focus: target } = latest.current;
    if (isRoutedKind(kind) || kind === "page") {
      if (target !== (kind === "page" ? "talk" : kind)) follow("other", () => latest.current.onFocus(kind));
      return;
    }
    const replace = target !== "talk" || !onPage;
    if (kind === "chat") followTalk(panel, replace);
    else if (kind === "document") {
      if (!isDocumentOwner(panel) || pending() !== null) follow("other", () => void latest.current.navigate(documentUrlOfPanel(panel), { replace, state: FOCUS_MOVED }));
    } else if (isEditorPanelId(panel.id)) followFile(panel.id);
    else if (isDockPanelId(panel.id) && !onPage) followDock(panel.id);
  };
  // 開いているチャットのタブのうち、代わりに見る会話のパス
  const nextTalk = (api: DockviewApi): string | null => {
    const active = [lastTalk.current?.activePanel, chatTabs(api)[0]].find((panel) => panel?.api.component === "chat" && api.getPanel(panel.id) !== undefined);
    return active === undefined ? null : pathOf(active);
  };
  // 閉じた会話の中身を出していた横のパネルを、残った会話か一覧に替える
  const settle = (api: DockviewApi) => {
    const { places, leave } = latest.current.panels;
    const paths = new Set([places.talk, ...talkDocks(places).map(({ place }) => place.pathname)]);
    for (const path of paths) {
      const ids = path === null ? null : idsOfPath(path);
      if (ids !== null && tabOfTalk(api, ids, latest.current.currentOf) === undefined) leave(path!, nextTalk(api));
    }
  };
  // 設定かヘルプを見ている間に、会話のペインと文書のパネルの最後のタブを閉じたら、案内のページを置き、見ていたタブを選んだままにする
  const keepTalk = (api: DockviewApi) => {
    const { focus: target } = latest.current;
    if (target === "talk") return;
    quietly(() => {
      showTalk(api);
      api.getPanel(target)?.api.setActive();
    });
  };
  // チャットのタブを閉じる。URL の会話を閉じたら、残ったチャットのタブへ移り（URL は置き換える）、無ければ R2 の一覧へ移る
  const closeChat = (api: DockviewApi, panel: IDockviewPanel) => {
    const at = idsOfPath(latest.current.location.pathname);
    // 実行の詳細と受け入れテストの詳細とファイルのタブは、会話のタブを閉じても残すので、URL もそのタブを指したままにする
    const { url } = latest.current.panels.places;
    const isKept = url !== null && (isTalkDetailId(url) || isSessionFilesId(url)) && panelOfUrl(api, url) !== undefined;
    const onUrl = at !== null && !isKept && isSameTalk(at, sessionOfPanel(panel.id)!, latest.current.currentOf);
    quietly(() => api.removePanel(panel));
    const next = nextTalk(api);
    settle(api);
    if (!onUrl) return keepTalk(api);
    if (next === null) void latest.current.navigate(routePath("R2"), { replace: true, state: { showList: true } });
    else void latest.current.navigate(next, { replace: true });
  };
  // 文書のタブを閉じる。URL の中身を閉じたら、残ったチャットか文書のタブへ移り（URL は置き換える）、無ければ R2 の一覧へ移る
  const closeDocument = (api: DockviewApi, panel: IDockviewPanel) => {
    const owner = isDocumentOwner(panel);
    quietly(() => api.removePanel(panel));
    if (!owner) return keepTalk(api);
    const next = [api.activePanel, ...chatTabs(api), ...documentTabs(api)].find((left) => left?.api.component === "chat" || left?.api.component === "document");
    if (next === undefined) void latest.current.navigate(routePath("R2"), { replace: true, state: { showList: true } });
    else if (next.api.component === "chat") void latest.current.navigate(pathOf(next), { replace: true });
    else {
      quietly(() => next.api.setActive());
      void latest.current.navigate(documentUrlOfPanel(next), { replace: true, state: FOCUS_MOVED });
    }
  };
  // 設定かヘルプのタブを閉じた後に見るタブ。前に見ていたページか文書か会話が開いていればそれ、無ければ詳細のタブ・ページ・残ったチャットか文書のタブの順
  const afterRouted = (api: DockviewApi): TalkTarget => {
    const { session: ids, documentUrl: url, page: onPage, panels: shown } = latest.current;
    const detail = lastDetailTab(shown.places)?.place;
    const kept = onPage ? api.getPanel("page") : url !== null ? api.getPanel(url.id) : ids !== null ? tabOfTalk(api, ids, latest.current.currentOf) : undefined;
    if (kept === undefined && detail !== undefined) return { to: `${detail.pathname}${detail.search}`, state: BY_FOCUS };
    const next = [kept, api.getPanel("page"), ...chatTabs(api), ...documentTabs(api)].find((panel) => panel !== undefined);
    if (next === undefined || next.id === "page") return "page";
    if (next.api.component === "chat") return idsOfPath(pathOf(next))!;
    return { to: documentUrlOfPanel(next), state: FOCUS_MOVED };
  };
  const closePanel = (panel: IDockviewPanel) => {
    const api = dock.state.api;
    const kind = panel.api.component;
    if (kind === "chat") {
      if (api !== null) closeChat(api, panel);
    } else if (kind === "document") {
      if (api !== null) closeDocument(api, panel);
    } else if (isRoutedKind(kind)) {
      if (api !== null) onCloseRouted(kind, afterRouted(api));
    } else if (isEditorPanelId(panel.id)) {
      // 保存していない変更があれば、何を閉じるのかが見えるよう、そのファイルを出してから聞く。外すのは、置き場から消えた後（syncFiles）
      const file = openFileAt(panel.id)?.file;
      if (file !== undefined && isRead(file) && file.dirty) panel.api.setActive();
      closeOpenFile(panel.id);
    } else if (kind === "messages") {
      if (api === null) return;
      hidePanel(api, panel);
      // 閉じたタブと一緒に消えたフォーカスを、残ったタブへ置く
      if (document.activeElement === document.body) focusTab(api.activePanel);
    } else if (isDockPanelId(panel.id)) panels.close(panel.id);
  };
  // ファイルのタブを、開いているファイルに合わせて出し入れする。どこで閉じても（「×」・確認の後・セッションの削除など）、ここで外す。URL が指していたファイルを外したら真
  const syncFiles = (api: DockviewApi): boolean => {
    const { rows } = latest.current.openFiles;
    const gone = api.panels.filter(({ id, api: { component } }) => component === "editor" && !rows.some((row) => row.id === id));
    for (const panel of gone) hidePanel(api, panel);
    for (const { id, preview } of rows) {
      const panel = api.getPanel(id);
      if (panel === undefined) api.addPanel({ id, component: "editor", title: latest.current.t(PANEL_KINDS.editor.title), params: { preview }, inactive: true, position: { referenceGroup: homeIn(api)("editor") } });
      else if (isPreview(panel) !== preview) panel.api.updateParameters({ preview });
    }
    return gone.some(({ id }) => id === pointedFile.current);
  };
  // URL が指していたファイルを閉じた後に、隣のタブへ移る。何も残っていなければ R2 の一覧へ移る
  const leaveFile = (api: DockviewApi) => {
    const next = [api.activePanel, lastTalk.current?.activePanel, ...api.panels].find((panel) => panel != null && panel.api.component !== "side" && panel.api.component !== "messages" && api.getPanel(panel.id) !== undefined);
    pointedFile.current = null;
    if (next == null) return void latest.current.navigate(routePath("R2"), { replace: true, state: { showList: true } });
    quietly(() => next.api.setActive());
    followFocus(next);
    // 閉じたタブか本文と一緒に消えたフォーカスを、移った先のタブへ置く
    if (document.activeElement === document.body) focusTab(next);
  };
  // サイドバーを、開閉に合わせて出し入れする。中身はアクティビティバーで選ぶので、タブの列を出さない。
  // 覚えた配置は、列を出した形のものや、サイドバーを最大化したものがあるので、開き直したときもここで合わせる
  const syncSide = (api: DockviewApi) => {
    const panel = api.getPanel("side");
    if (!latest.current.sideOpen) {
      if (panel !== undefined) api.removePanel(panel);
      return;
    }
    const { group } = panel ?? api.addPanel({ id: "side", component: "side", position: { referenceGroup: openPane(api, "side", form) }, title: latest.current.t(PANEL_KINDS[latest.current.sideKind].title), inactive: true });
    group.header.hidden = true;
    if (group.api.isMaximized()) group.api.exitMaximized();
  };
  // 足すタブを、プレビューのタブにするか。一覧の行のダブルクリックで固定を求められていれば（panel-dock.ts の pinPanel）、固定して開く
  const isNewPreview = (id: string): boolean => {
    const preview = dock.state.pinning !== id;
    dock.state.pinning = null;
    return preview;
  };
  // 横のパネルを、出現場所に足す。詳細のタブはプレビューのタブにし、入れ替える前のプレビューのタブ（replaced）と同じペインなら同じ場所に置く
  const addDock = (api: DockviewApi, id: DockPanelId, replaced: IDockviewPanel | undefined): IDockviewPanel => {
    const kind = dockKindOfPanel(id);
    const params = isDetailTabId(id) ? { preview: isNewPreview(id) } : {};
    const added = api.addPanel({ id, component: kind, title: latest.current.t(PANEL_KINDS[kind].title), params, inactive: true, position: tabPosition(homeIn(api)(kind), replaced) });
    // 実行が動いて開いた進捗を、いつも出ているシナリオの後ろに隠さない。フォーカスは動かさない
    const active = api.activePanel;
    if (id === "progress" && added.group.activePanel?.id === "scenarios" && active?.id !== "scenarios") {
      added.api.setActive();
      active?.api.setActive();
    }
    return added;
  };
  // 横のパネルを、開いている場所に合わせて出し入れする
  const showDocks = (api: DockviewApi) => {
    const { places, close } = latest.current.panels;
    // 次の行か実行の詳細を開いたら、同じ種類の前のプレビューのタブと入れ替える
    const opening = places.url !== null && isDetailTabId(places.url) && api.getPanel(places.url) === undefined ? places.url : null;
    const replaced = opening === null ? undefined : detailTabs(api, dockKindOfPanel(opening)).find(isPreview);
    const open = openDocks(places).filter(({ id }) => id !== replaced?.id);
    for (const { id, place } of open) {
      const panel = api.getPanel(id) ?? addDock(api, id, replaced);
      // 実行の詳細と受け入れテストの詳細は id から URL を作れないので、開き直せるよう URL を覚える
      const to = isTalkDetailId(id) ? `${place.pathname}${place.search}` : undefined;
      if (to !== undefined && panel.params?.["to"] !== to) panel.api.updateParameters({ to });
      if (!panel.group.api.isVisible) api.exitMaximizedGroup();
      // 中身が開いた直後にフォーカスを移せるよう、描き先をすぐにパネルへ付ける（Slot も同じ所へ付け直す）
      // 既にパネルの中（Slot の位置）にあれば動かさない。動かすと Slot の位置の外へ出て、Slot の箱の下にずれる
      const content = panel.view.content.element;
      const host = hosts.dock(id);
      if (!content.contains(host)) content.append(host);
    }
    for (const panel of api.panels.filter((left) => isDockKind(left.api.component) && !open.some(({ id }) => id === left.id))) hidePanel(api, panel);
    if (replaced !== undefined) close(replaced.id as DetailTabId);
    const progress = api.getPanel("progress");
    const pin = places.pinned ? (places.progress?.pathname ?? null) : null;
    if (progress !== undefined && pinOf(progress) !== pin) progress.api.updateParameters({ pin });
    // 固定した進捗は会話の部品が描くので、その会話のタブは、次に開いた会話と入れ替えない
    const ids = pin === null ? null : idsOfPath(pin);
    const tab = ids === null ? undefined : tabOfTalk(api, ids, latest.current.currentOf);
    if (tab !== undefined) pinTab(tab);
  };
  // 配置を、URL と横のパネルの場所に合わせる。opened は、URL か会話が替わった（中身を開いた）か
  const sync = (api: DockviewApi, opened: boolean) =>
    quietly(() => {
      const { places } = latest.current.panels;
      const { url } = places;
      if (opened) showTalk(api);
      for (const kind of ROUTED_KINDS) syncRouted(api, kind);
      showDocks(api);
      if (opened) panelOfUrl(api, url)?.api.setActive();
      const { focus: target } = latest.current;
      const routed = target === "talk" ? undefined : api.getPanel(target);
      if (opened && routed !== undefined && !routed.api.isActive) routed.api.setActive();
      // 開いた中身を、最大化したほかのペインの後ろに隠さない
      if (opened && api.activeGroup?.api.isVisible === false) api.exitMaximizedGroup();
      settle(api);
    });
  // 初めの配置の土台（サイドバーと、空のページ）を置く
  const place = (api: DockviewApi) => {
    api.clear();
    showPage(api, latest.current.pageTitle, homeIn(api));
    syncSide(api);
    api.getPanel("page")?.api.setActive();
  };
  // ペインを覚えた大きさ（無ければ初めの大きさ）へ戻す
  const fit = (api: DockviewApi) => {
    const { widths: initial } = latest.current;
    fitPanes(api, { side: initial.session, sub: sizes.current!.sub ?? initial.dock, terminal: sizes.current!.terminal });
    sashMoved.current = false;
  };
  dock.state.currentOf = currentOf;
  // 初めの配置に戻す（docs/nd-factory/panel-layout.md の「初めの配置」）。開いているパネルは閉じず、出現場所の初期値のペインへ移す。閉じていた進捗を開き、最後に見た会話を選ぶ。
  // 2 列の形では、出現場所とペインの大きさを変えない
  dock.state.layout = (api) => {
    const { panels: shown, currentOf: current } = latest.current;
    const ids = shown.places.talk === null ? null : idsOfPath(shown.places.talk);
    const target = (ids === null ? undefined : tabOfTalk(api, ids, current)) ?? api.activePanel;
    quietly(() => {
      api.exitMaximizedGroup();
      if (form === "desktop") {
        keepHomes(storage, (homes.current = {}));
        keepSizes(storage, (sizes.current = {}));
        for (const panel of api.panels) {
          const kind = panel.api.component;
          if (isPanelKind(kind) && panel.group.id !== homeNow(kind)) moveToPane(api, [panel], homeNow(kind));
        }
        fit(api);
      }
      target?.api.setActive();
    });
    shown.reopen();
    followFocus(target);
  };

  // システムメッセージの履歴を前に出す。URL は変えない
  dock.state.openMessages = (api) => {
    const panel = api.getPanel("messages") ?? api.addPanel({ id: "messages", component: "messages", title: t(PANEL_KINDS.messages.title), inactive: true, position: { referenceGroup: homeIn(api)("messages") } });
    if (!panel.group.api.isVisible) api.exitMaximizedGroup();
    panel.api.setActive();
    // 押した入口（トーストと検索・コマンド）が消えて、元の要素へフォーカスを戻した後に移す
    requestAnimationFrame(() => focusTab(panel));
  };
  // トグルを読み終えて Off なら、覚えた配置に残る履歴を外す
  const flags = useContext(FeatureFlagsContext);
  const hidesMessages = flags.size > 0 && flags.get("message_history") !== true;

  // 出ていないペインの側の端へ落とすとそのペインを出し、ほかはどこへ落としてもそのペインのタブにする
  const [dropResolver] = useState(() => ({
    resolve: (args: PositionResolverArgs): PositionResolverResult => {
      const { api } = dock.state;
      const pane = api === null || form === "tablet" ? undefined : paneUnder(api, args.event);
      return { position: api === null || pane === undefined || !isPaneId(pane) ? "center" : dropPosition(api, pane, args) };
    },
  }));

  const [ready, setReady] = useState(false);
  // 前に描いた形が違えば、そこで開いていたパネルを引き継ぐ。初めて URL に合わせるまで持つ
  const carried = useRef<CarriedPanels | null>(null);
  const onReady = ({ api }: DockviewReadyEvent) => {
    // ペインが増えたか減ったら、残りのペインを覚えた大きさへ戻す。覚えた配置を開き直したとき（load）は、その大きさのまま使う
    let panes = "";
    api.onDidMutateLayout(({ kind }) => {
      const before = panes;
      panes = api.groups.map(({ id }) => id).sort().join(" ");
      if (kind === "load" || panes === before) return;
      fit(api);
    });
    carried.current = dock.state.carried?.form === form ? null : dock.state.carried;
    dock.state.carried = null;
    const kept = keptLayout(storage, form);
    let restored = false;
    if (kept !== null) {
      try {
        quietly(() => api.fromJSON(kept));
        for (const group of api.groups) if (isPaneId(group.id)) group.api.setConstraints(paneLimits(group.id, form));
        restored = api.panels.some((panel) => panel.api.component !== "side");
      } catch {
        restored = false;
      }
    }
    quietly(() => {
      if (restored) syncSide(api);
      else place(api);
      if (carried.current !== null) addCarried(api, form, carried.current, panels.places, homeIn(api));
      keepOnePreview(api);
      retitle(api);
      if (!restored && carried.current === null) return;
      const progress = api.getPanel("progress");
      const pin = pinOf(progress);
      lastTalk.current = api.groups.find(holdsTalk) ?? null;
      talkShown.current = nextTalk(api);
      const details = detailTabs(api, "waiting").map(({ id }) => id as DetailPanelId);
      const runs = [...detailTabs(api, "run"), ...detailTabs(api, "test")].map(({ id, params }) => ({ id: id as TalkDetailId, to: String(params?.["to"]) }));
      panels.restore({ details, runs, progress: progress?.group.api.isVisible === true, scenarios: api.getPanel("scenarios") !== undefined, pin: pin !== null && isSessionPath(pin) ? pin : null, talk: nextTalk(api) }, carried.current === null ? null : { focus: focusedDock(carried.current) });
    });
    dock.state.api = api;
    reportShown(api);
    api.onDidActivePanelChange(({ panel }) => {
      reportShown(api);
      followFocus(panel);
    });
    api.onDidRemovePanel((panel) => {
      // 枠ごと外れて Dockview が片付く間は、閉じたのではない
      if (dock.state.api === api && panel.api.component === "document") latest.current.onDocumentClosed(panel.id);
    });
    api.onWillShowOverlay((event) => {
      // 2 列の形では、ペインの中身・サイドバーへのドロップも、重ねる枠を出さず、落としても動かさない
      if (isOverSide(event) || (form === "tablet" && !isReorder(event))) return event.preventDefault();
      // 落ちるペインの名前を、重ねる枠に書く（ui/ui.css）
      const pane = event.group?.id ?? "";
      if (isPaneId(pane)) root.current?.style.setProperty("--nd-drop-pane", JSON.stringify(latest.current.t(PANES[paneAt(pane, event.position)].title)));
    });
    api.onWillDrop((event) => {
      if (isOverSide(event)) return event.preventDefault();
      const pane = event.group?.id ?? "";
      if (event.kind !== "content" || !isPaneId(pane)) return;
      const target = paneAt(pane, event.position);
      if (target === pane) return;
      // 出ていないペインの側の端へ落とした。Dockview には分けさせず、名前の付いたペインを出してそこへ移す
      event.preventDefault();
      const { groupId, panelId } = event.getData() ?? {};
      const dragged = api.groups.find(({ id }) => id === groupId)?.panels.filter(({ id }) => panelId == null || id === panelId) ?? [];
      if (dragged.length > 0) moveToPane(api, dragged, target);
    });
    // 人がタブをドラッグか「⋯」で動かしたら、プレビューのタブを固定し、別のペインへ動かしたなら、次に開く場所として覚える
    api.onDidMovePanel(({ panel, from }) => {
      if (quiet.current) return;
      pinTab(panel);
      const { group, api: { component: kind } } = panel;
      if (form !== "desktop" || from === group || !isPanelKind(kind) || !isPaneId(group.id)) return;
      keepHomes(storage, (homes.current = { ...homes.current, [kind]: group.id }));
    });
    api.onDidLayoutChange(() => {
      reportShown(api);
      // 大きさを測る前（幅 0）の値は覚えない
      if (api.width > 0) keepLayout(storage, form, api.toJSON());
      // 人が境目で変えたサイドバーのペインの幅は、サイドバーの幅（side-pane.ts）にも覚える。窓の大きさで縮んだ幅は覚えない。上限は置かない
      const side = api.getPanel("side")?.group;
      if (sashMoved.current && side !== undefined && side.api.isVisible && side.width > 0) {
        const width = clampWidth({ min: SIDE_WIDTH.min, max: Number.POSITIVE_INFINITY }, side.width);
        if (width !== latest.current.widths.session) latest.current.onSideWidth(width);
      }
      // 境目で変えたサブペインの幅とターミナルペインの高さも覚える
      if (sashMoved.current && form === "desktop" && !api.hasMaximizedGroup()) {
        const next = { ...sizes.current, ...sizesOf(api) };
        if (next.sub !== sizes.current!.sub || next.terminal !== sizes.current!.terminal) keepSizes(storage, (sizes.current = next));
      }
      if (root.current !== null) decorateSashes(root.current, latest.current.t("frame.panels.resize"));
    });
    setReady(true);
  };

  useEffect(() => {
    const api = dock.state.api;
    if (api !== null) quietly(() => syncSide(api));
  }, [sideOpen]);
  // URL の中身か横のパネルの場所が替わったら、配置に出す（「戻る」で前の中身へ戻るときも同じ）。横のパネルの中身がフォーカスを移す前と、設定の中身が描かれる前
  // （useEffect の前、中身の部品の後の兄弟より先）に、描き先をパネルへ付ける
  const urlKey = `${location.key} ${page} ${focus} ${ROUTED_KINDS.filter((kind) => routedOpen[kind])} ${panels.places.talk ?? ""}`;
  const syncedKey = useRef<string | null>(null);
  // 前に出し終えたファイルの回数。形が替わって作り直したときは、前に出し直さない
  const raisedCount = useRef(openFiles.raised?.count ?? 0);
  const focusLost = useRef(false);
  useLayoutEffect(() => {
    const api = dock.state.api;
    if (!ready || api === null) return;
    const opened = syncedKey.current !== urlKey;
    syncedKey.current = urlKey;
    const focusedBody = isFocusInBody();
    let isFileClosed = false;
    quietly(() => void (isFileClosed = syncFiles(api)));
    sync(api, opened);
    // もう URL が指しているファイルを開いたときは URL が替わらないので、ここで前に出す
    const { raised } = openFiles;
    const front = raised !== null && raised.count !== raisedCount.current ? api.getPanel(raised.id) : undefined;
    if (front !== undefined)
      quietly(() => {
        front.api.setActive();
        if (!front.group.api.isVisible) api.exitMaximizedGroup();
      });
    raisedCount.current = raised?.count ?? 0;
    if (opened) focusLost.current = focusedBody && !isFocusInBody();
    const before = carried.current;
    carried.current = null;
    const { focused } = dock.state;
    dock.state.focused = null;
    const panel = (before === null ? undefined : selectCarried(api, before, location.key)) ?? api.activePanel;
    if (panel !== undefined) focusCarried(panel, focused);
    reportShown(api);
    quiet.current = false;
    if (isFileClosed && !opened) leaveFile(api);
    else pointedFile.current = panels.places.url !== null && isSessionFilesId(panels.places.url) ? (panelOfUrl(api, panels.places.url)?.id ?? null) : null;
  }, [ready, urlKey, panels.places, openFiles]);
  useEffect(() => {
    const api = dock.state.api;
    if (!ready || api === null) return;
    const panel = api.getPanel("messages");
    if (hidesMessages && panel !== undefined) quietly(() => hidePanel(api, panel));
    if (dock.state.opensMessages) dock.state.openMessages(api);
    dock.state.opensMessages = false;
  }, [ready, hidesMessages]);
  // 会話のつながりは一覧が届いてから分かり、後から変わるので、描くたびに、つながる会話のタブを 1 つにまとめる
  useLayoutEffect(() => {
    const api = dock.state.api;
    if (ready && api !== null) quietly(() => mergeTabs(api, currentOf, hasDraft));
  });
  // つながりが分かる前に足したタブが、開いていたタブの続きでなければ、ここでプレビューのタブを入れ替える
  useLayoutEffect(() => {
    const api = dock.state.api;
    if (ready && linksKnown && api !== null && session !== null) quietly(() => dropPreviews(api, session, currentOf));
  }, [ready, linksKnown]);
  useEffect(() => {
    const api = dock.state.api;
    if (api === null) return;
    retitle(api);
  });
  useEffect(() => {
    if (root.current !== null) decorateSashes(root.current, t("frame.panels.resize"));
  }, [t]);
  useEffect(() => () => void (dock.state.api = null), [dock]);
  // Dockview が片付く前で、中のフォーカスも残っている、外れる直前に残す
  useLayoutEffect(
    () => () => {
      const { api } = dock.state;
      if (api === null) return;
      dock.state.carried = carriedFrom(api, form, latest.current.location.key, root.current);
      dock.state.focused = dock.state.carried.focused;
    },
    [dock],
  );

  // 人が境目を動かした後か。ドラッグとキー（moveSash がポインターの事象に置き換える）のどちらも境目の pointerdown で立て、窓の大きさが変わったら戻す
  const sashMoved = useRef(false);
  useEffect(() => {
    const element = root.current;
    if (element === null) return;
    const onDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.classList.contains("dv-sash")) sashMoved.current = true;
    };
    const onResize = () => void (sashMoved.current = false);
    // 窓の大きさでペインの幅が変わっても配置の変化（onDidLayoutChange）は来ないので、Dockview が並べ直した後に境目の読み上げの値を合わせる
    let frame = 0;
    const resized = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => decorateSashes(element, latest.current.t("frame.panels.resize")));
    });
    element.addEventListener("pointerdown", onDown, { capture: true });
    window.addEventListener("resize", onResize);
    resized.observe(element);
    return () => {
      element.removeEventListener("pointerdown", onDown, { capture: true });
      window.removeEventListener("resize", onResize);
      resized.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  // タブにフォーカスして Delete で閉じる。Dockview のタブの列も Delete と Backspace でパネルを閉じるので、その前（捕まえる側）で受け、
  // 種類ごとの閉じ方（横のパネルを閉じる・チャットのタブを外す）へつなぐ。閉じられない種類（ページ）は閉じない
  const closing = useRef(closePanel);
  closing.current = closePanel;
  useEffect(() => {
    const element = root.current;
    if (element === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key !== "Delete" && event.key !== "Backspace") || !(event.target instanceof HTMLElement) || !event.target.classList.contains("dv-tab")) return;
      event.preventDefault();
      event.stopPropagation();
      const id = event.target.querySelector<HTMLElement>("[data-layout-panel]")?.dataset["layoutPanel"];
      const panel = id === undefined ? undefined : dock.state.api?.getPanel(id);
      const kind = panel?.api.component;
      if (panel !== undefined && kind !== undefined && isPanelKind(kind) && PANEL_KINDS[kind].closable) closing.current(panel);
    };
    element.addEventListener("keydown", onKeyDown, { capture: true });
    return () => element.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);

  // 帯と読み飛ばしの行き先を持つ会話。最後にフォーカスのあった会話で、それが無ければ（見つからない会話を開いたときなど）URL が指す会話
  const ownerTalk = page || documentUrl !== null ? null : (panels.places.talk ?? (isSessionPath(location.pathname) ? location.pathname : null));
  return (
    <HostsContext value={{ hosts, placed, detailShown: onDetailShown }}>
      <TabBodiesContext value={{ ...bodies, talk: ownerTalk, routed: focus !== "talk", focusLost }}>
        <CloseContext value={closePanel}>
          <FileLabelsContext value={fileLabels}>
          <ResetContext value={dock.reset}>
          <HomeContext value={homeNow}>
          <FormContext value={form}>
            <div className="nd-panels-root" ref={root}>
              <DockviewReact
                theme={THEME}
                onReady={onReady}
                components={COMPONENTS}
                defaultTabComponent={Tab}
                rightHeaderActionsComponent={GroupActions}
                // 浮かせる組と窓を分ける操作は使わない（panel-layout-build.md の「ライブラリ」）
                disableFloatingGroups
                // 配置の端とペインの端へ落としても、分けない
                dndEdges={false}
                dropPositionResolver={dropResolver}
                // 窓の大きさが変わったときやペインを増減したときは、VS Code と同じく列の最後のペインが差を受け、ほかのペインの幅（サイドバーなど）を保つ
                proportionalLayout={false}
              />
            </div>
          </FormContext>
          </HomeContext>
          </ResetContext>
          </FileLabelsContext>
        </CloseContext>
      </TabBodiesContext>
    </HostsContext>
  );
}

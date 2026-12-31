import "dockview-react/dist/styles/dockview.css";
import {
  type DockviewApi,
  DockviewReact,
  type DockviewReadyEvent,
  type DockviewTheme,
  type IDockviewHeaderActionsProps,
  type IDockviewPanel,
  type IDockviewPanelHeaderProps,
  type IDockviewPanelProps,
} from "dockview-react";
import {
  createContext,
  type FunctionComponent,
  type MouseEvent as ReactMouseEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocation } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { Icon } from "../../ui/button.tsx";
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { PANEL_BODY, type Reading, readingIn, resumeReading } from "../../ui/panel-body.ts";
import { type DetailTabId, type EditorPanelId, homeOf, type HostedKindId, isDetailTabId, isDockPanelId, isPanelKind, kindName, type LayoutForm, MOVE_PANES, PANEL_KINDS, type PanelKindId, type PaneId, PANES, sessionOfPanel, type SideKindId, type TerminalPanelId } from "../../ui/panels.ts";
import { type DocumentTab, DocumentTabContext, documentUrlOf, keepsFocus, urlTextOf } from "../documents/document-url.ts";
import { type FileLabel, FileLabelText } from "../local/editor-file-label.tsx";
import { sessionPath } from "../local/session-nav.tsx";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { type Place, PlaceContext } from "../shared/place.tsx";
import { idsOfPath, isSessionPath } from "./dock-places.ts";
import { focusMain } from "./focus-main.ts";
import { bindLayout, dropResolverOf, useDockBinding } from "./layout-bind.ts";
import { closePanel, useCloseKeys } from "./layout-close.ts";
import { type FOCUS_MOVED, focusTab } from "./layout-moves.ts";
import { useSashes } from "./layout-sashes.ts";
import { homeNow, paneIn, type PanelLayoutProps, type TabBodies, useLayoutState } from "./layout-state.ts";
import { useLayoutSync } from "./layout-sync.ts";
import { MessageHistory } from "./message-history.tsx";
import { HostSlot, type PanelHosts } from "./panel-hosts.tsx";
import { moveToPane } from "./panes.ts";
import { SessionTabContext } from "./session-tab.ts";
import { isPreview, isSameTalk, pinTab } from "./session-tabs.ts";
import { StatusPanel } from "./status-panel.tsx";

// パネルの配置（docs/nd-factory/panel-layout.md）。パネルの配置で描く幅で、サイドバー・チャットのタブ・ページ・文書・進捗・実行の詳細・承認待ちの詳細・エディター・設定を Dockview のパネルに描き、
// ドラッグ・「⋯」の項目・キーボードで別のペインへ動かす・大きさを変える・閉じる・最大化する（「動かし方」）。ペインは増やさず分けない（panes.ts）。サイドバーは動かさない。配置は端末に覚える（kept-layout.ts）。
// 2 列の形（640〜1023 px）では、サイドバーと、ほかのすべてをまとめた 1 つのペインだけにし、別のペインへ移す操作を出さない（「幅ごとの形」）。どちらの形で描くかは枠が選ぶ（ui/app-frame.tsx）。
// 値と動きは layout-*.ts が持ち、この部品は描く部分だけを持つ。
// 会話はセッションごとの、文書は文書ごとの、承認待ちの詳細は一覧の行ごとの、実行の詳細は実行ごとの、開いているファイルはファイルごとのタブで開き、URL はフォーカスのあるパネルの中身を指す（「セッションのタブ」「文書のパネル」「URL と戻る」）

// 色は ui/styles/panels.css の .nd-panels が今のトークンへ当てる。Dockview の持つテーマの色は使わない
const THEME: DockviewTheme = { name: "nd", className: "nd-panels" };

// 描き先と、描き先をパネルへ付けたことを知らせる口
const HostsContext = createContext<{ hosts: PanelHosts; placed: (kind: PanelKindId) => void; detailShown: (id: DetailTabId | EditorPanelId | TerminalPanelId, shown: boolean) => void } | null>(null);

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
 * 会話のタブから離して枠が描くタブ（承認待ちの詳細・実行の詳細・ファイルとターミナルのタブ）の中身。描き先へ枠が描く。見えているかを枠へ知らせ、見えない間の読み直しを止める
 */
function FramedSlot({ api }: IDockviewPanelProps) {
  const { hosts, detailShown } = useContext(HostsContext)!;
  const id = api.id as DetailTabId | EditorPanelId | TerminalPanelId;
  return <KeptSlot api={api} host={hosts.dock(id)} onShown={(shown) => detailShown(id, shown)} />;
}

// talk は、会話のペインで見ている会話のパス（PanelLayout の ownerTalk）。URL がページか文書を指す間は null。
// routed は、設定かヘルプのパネルにフォーカスがあるか。その間は、帯と読み飛ばしの行き先をそのパネルが持つ
// focusLost は、URL の中身を開いたときに、フォーカスのあった中身が同じペインの後ろに隠れて、フォーカスが外れたか
const TabBodiesContext = createContext<(TabBodies & { talk: string | null; routed: boolean; focusLost: { current: boolean } }) | null>(null);

/**
 * パネルの中に直に描く中身の、見え方と読んでいた位置。見えない間（ペインで選んでいないタブ）は Dockview が DOM から外し、本文の欄の位置が失われるので、
 * 見えている間に覚え、見えるようになったら戻す（末尾にいたら末尾へ）
 */
function useShownBody(api: IDockviewPanelProps["api"]) {
  const [shown, setShown] = useState(api.isVisible);
  const box = useRef<HTMLDivElement>(null);
  const kept = useRef<Reading | null>(null);
  useEffect(() => {
    setShown(api.isVisible);
    const changed = api.onDidVisibilityChange((event) => setShown(event.isVisible));
    return () => changed.dispose();
  }, [api]);
  useLayoutEffect(() => {
    const body = box.current?.querySelector<HTMLElement>(PANEL_BODY);
    if (!shown || body == null || kept.current === null) return;
    resumeReading(kept.current, body);
  }, [shown]);
  const onScroll = (event: { target: EventTarget | null }) => {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(PANEL_BODY)) return;
    kept.current = readingIn(event.target);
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
    focusMain(box.current);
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

// フォーカスの移動で文書へ替えた URL（FOCUS_MOVED）か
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
    if (document.activeElement === document.body) focusMain(box.current);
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

/** フォーカスのあるパネルか */
function useActive(api: IDockviewPanelProps["api"]): boolean {
  const [active, setActive] = useState(api.isActive);
  useEffect(() => {
    setActive(api.isActive);
    const changed = api.onDidActiveChange((event) => setActive(event.isActive));
    return () => changed.dispose();
  }, [api]);
  return active;
}

/** ステータス。システムメッセージの履歴と同じく、パネルの中に直に描く */
function StatusSlot({ api }: IDockviewPanelProps) {
  const { shown, box, onScroll } = useShownBody(api);
  const active = useActive(api);
  return (
    <div className="nd-slot" ref={box} data-panel-host="status" onScrollCapture={onScroll}>
      <div className="nd-body">
        <StatusPanel shown={shown} active={active} />
      </div>
    </div>
  );
}

// サイドバーの中身は、サイドバー（side）が描く
const COMPONENTS: Record<Exclude<PanelKindId, SideKindId>, FunctionComponent<IDockviewPanelProps>> = { side: Slot, chat: ChatSlot, page: Slot, document: DocumentSlot, progress: Slot, scenarios: Slot, run: FramedSlot, test: FramedSlot, waiting: FramedSlot, editor: FramedSlot, terminal: FramedSlot, settings: Slot, help: HelpSlot, messages: MessagesSlot, status: StatusSlot };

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
      <span className="dv-default-tab-content" title={file?.place ?? (isDetailTabId(api.id) || kind === "terminal" ? title : undefined)}>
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

/** id のパネルがプレビューのタブなら固定する */
function pinPanel(containerApi: DockviewApi, id: string): void {
  const panel = containerApi.getPanel(id);
  if (panel !== undefined) pinTab(panel);
}

// パネルの題。描くときに今の言語と名前で付ける（retitle）
const titleOf = (panel: IDockviewPanel) => panel.title ?? panel.id;

/** ペインの右上の「⋯」。別のペインへ移す・最大化する・閉じる・初めの配置に戻すを、キーボードからも選べるようにする。タブの列を出さないサイドバーには描かない */
function GroupActions({ activePanel, group, containerApi }: IDockviewHeaderActionsProps) {
  const { t } = useI18n();
  const close = useContext(CloseContext);
  const reset = useContext(ResetContext);
  const move = useContext(MoveContext);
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
                  move(activePanel, pane);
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

// パネルを別のペインのタブにする操作
const MoveContext = createContext<(panel: IDockviewPanel, pane: PaneId) => void>(() => {});

// その種類の今の出現場所。「⋯」に出す
const HomeContext = createContext<(kind: PanelKindId) => PaneId>((kind) => homeOf({}, kind));

// 配置の形。2 列の形では、別のペインへ移す項目を出さない
const FormContext = createContext<LayoutForm>("desktop");

/** パネルの配置 */
export function PanelLayout(props: PanelLayoutProps) {
  const { form, hosts, dock, panels, documentUrl, page, bodies, focus, onDetailShown, fileLabels } = props;
  const layout = useLayoutState(props);
  const { pathname } = layout.now.location;
  const [dropResolver] = useState(() => dropResolverOf(layout));
  const [ready, setReady] = useState(false);
  const onReady = ({ api }: DockviewReadyEvent) => {
    bindLayout(layout, api);
    setReady(true);
  };
  useLayoutSync(layout, ready);
  useDockBinding(layout, ready);
  useSashes(layout);
  useCloseKeys(layout);

  // 帯と読み飛ばしの行き先を持つ会話。最後にフォーカスのあった会話で、それが無ければ（見つからない会話を開いたときなど）URL が指す会話
  const ownerTalk = page || documentUrl !== null ? null : (panels.places.talk ?? (isSessionPath(pathname) ? pathname : null));
  return (
    <HostsContext value={{ hosts, placed: (kind) => layout.now.onPlaced(kind), detailShown: onDetailShown }}>
      <TabBodiesContext value={{ ...bodies, talk: ownerTalk, routed: focus !== "talk", focusLost: layout.focusLost }}>
        <CloseContext value={(panel) => closePanel(layout, panel)}>
          <FileLabelsContext value={fileLabels}>
          <ResetContext value={dock.reset}>
          <MoveContext value={(panel, pane) => dock.state.api !== null && moveToPane([panel], paneIn(layout, dock.state.api, pane))}>
          <HomeContext value={(kind) => homeNow(layout, kind)}>
          <FormContext value={form}>
            <div className="nd-panels-root" ref={layout.root}>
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
              <div className="nd-drop-frame" ref={layout.dropFrame} aria-hidden="true" hidden>
                <span />
              </div>
            </div>
          </FormContext>
          </HomeContext>
          </MoveContext>
          </ResetContext>
          </FileLabelsContext>
        </CloseContext>
      </TabBodiesContext>
    </HostsContext>
  );
}

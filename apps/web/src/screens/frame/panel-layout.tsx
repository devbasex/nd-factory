import "dockview-react/dist/styles/dockview.css";
import {
  type AddPanelPositionOptions,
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
} from "dockview-react";
import {
  createContext,
  Fragment,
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
import { matchPath, useLocation, useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";
import { SideApprovals, SideSoon } from "../../ui/frame/frame-side.tsx";
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { PANEL_BODY } from "../../ui/panel-body.ts";
import { DOCK_KINDS, type DockKind, type HostedKindId, initialLayout, type InitialWidths, isContentKind, isPanelKind, isSideKind, type LayoutForm, minWidthOf, PANEL_KINDS, type PanelKindId, type SessionIds, sessionOfPanel, SIDE_KINDS, type SideKindId, type TalkTarget } from "../../ui/panels.ts";
import { clampWidth, PANEL_WIDTH, SIDE_WIDTH } from "../../ui/side-width.ts";
import { type DocumentTab, DocumentTabContext, type DocumentUrl, documentUrlOf, urlTextOf } from "../documents/document-url.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { isWide } from "../local/side-panel.tsx";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { type Place, PlaceContext } from "../shared/place.tsx";
import { addCarried, type CarriedPanels, carriedFrom, dockGroup, focusCarried, focusedDock, holdsSide, isDockKind, selectCarried } from "./carried-panels.ts";
import { BY_FOCUS, type DockPanels, isSessionPath } from "./dock-places.ts";
import { documentTabs, documentUrlOfPanel, hasRoom, showDocument } from "./document-tabs.ts";
import { keepLayout, keptLayout } from "./kept-layout.ts";
import { type DockState, hidePanel, type PanelDock } from "./panel-dock.ts";
import { HostSlot, type PanelHosts } from "./panel-hosts.tsx";
import { SessionTabContext } from "./session-tab.ts";
import { chatTabs, type CurrentOf, dropPreviews, holdsTalk, isPreview, isSameTalk, mergeTabs, pinTab, removePage, restGroup, showPage, showSession, tabOfTalk, talkGroup } from "./session-tabs.ts";

// パネルの配置（docs/nd-factory/panel-layout.md）。パネルの配置で描く幅で、サイドバー・チャットのタブ・ページ・文書・進捗・問い合わせ・エディター・設定を Dockview のパネルに描き、
// ドラッグ・「⋯」の項目・キーボードで分ける・まとめる・大きさを変える・閉じる・最大化する（「動かし方」）。配置は端末に覚える（kept-layout.ts）。
// 2 列の形（640〜1023 px）では、サイドバーと、ほかのすべてをまとめた 1 つの組だけにし、分ける・別の組へ移す操作を出さない（「幅ごとの形」）。どちらの形で描くかは枠が選ぶ（ui/app-frame.tsx）。
// 会話はセッションごとの、文書は文書ごとのタブで開き、URL はフォーカスのあるパネルの中身を指す（「セッションのタブ」「文書のパネル」「URL と戻る」）

// 色は ui/ui.css の .nd-panels が今のトークンへ当てる。Dockview の持つテーマの色は使わない
const THEME: DockviewTheme = { name: "nd", className: "nd-panels" };

const storage = () => window.localStorage;

/** 矢印キー 1 回で境目を動かす幅（px）。今の分割線（ui/side-divider.tsx）と同じ */
const SASH_STEP = 16;

// 描き先と、描き先をパネルへ付けたことを知らせる口
const HostsContext = createContext<{ hosts: PanelHosts; placed: (kind: PanelKindId) => void } | null>(null);

function Slot({ api }: IDockviewPanelProps) {
  const { hosts, placed } = useContext(HostsContext)!;
  const kind = api.id as HostedKindId;
  return <HostSlot host={hosts[kind]} onPlaced={() => placed(kind)} />;
}

/** 別の組へ動かした、サイドバーの中身 */
function MovedSideSlot({ api }: IDockviewPanelProps) {
  const { hosts } = useContext(HostsContext)!;
  return (
    <div className="nd-side" data-kind={api.id}>
      {api.id === "session" ? <HostSlot host={hosts.session} /> : api.id === "approvals" ? <SideApprovals host={hosts.approvals} /> : <SideSoon />}
    </div>
  );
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
  // list は、リポジトリの節に出すリポジトリと版の URL。gone は、プロジェクトが見つからないか、見る権限が無くなったときに呼ぶ
  documentList: (projectId: string, list: string, owner: boolean, gone: () => void) => ReactNode;
};
// talk は、会話の組で見ている会話のパス（PanelLayout の ownerTalk）。URL がページか文書を指す間は null。
// settings は、設定のパネルにフォーカスがあるか。その間は、帯と読み飛ばしの行き先を設定のパネルが持つ
const TabBodiesContext = createContext<(TabBodies & { talk: string | null; settings: boolean }) | null>(null);

/**
 * パネルの中に直に描く中身の、見え方と読んでいた位置。見えない間（組で選んでいないタブ）は Dockview が DOM から外し、本文の欄の位置が失われるので、
 * 見えている間に覚え、見えるようになったら戻す（末尾にいたら末尾へ）
 */
function useShownBody(api: IDockviewPanelProps["api"]) {
  const [shown, setShown] = useState(api.isVisible);
  const box = useRef<HTMLDivElement>(null);
  const kept = useRef<{ top: number; bottom: boolean } | null>(null);
  useEffect(() => {
    setShown(api.isVisible);
    const changed = api.onDidVisibilityChange((event) => setShown(event.isVisible));
    return () => changed.dispose();
  }, [api]);
  useLayoutEffect(() => {
    const body = box.current?.querySelector<HTMLElement>(PANEL_BODY);
    if (!shown || body == null || kept.current === null) return;
    body.scrollTop = kept.current.bottom ? body.scrollHeight : kept.current.top;
  }, [shown]);
  const onScroll = (event: { target: EventTarget }) => {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(PANEL_BODY)) return;
    const body = event.target;
    kept.current = { top: body.scrollTop, bottom: body.scrollTop + body.clientHeight >= body.scrollHeight - 2 };
  };
  return { shown, box, onScroll };
}

/**
 * ほかのタブの中のリンクで URL がこのタブへ移ったら、フォーカスもこのタブの本文へ移す。Dockview はフォーカスが組の外から入ったときだけ組を選び直すので、
 * 元の組に残すと、元の会話をもう一度押しても URL が戻らない
 */
function useFocusOnOpen(owner: boolean, shown: boolean, box: { readonly current: HTMLElement | null }, key: string): void {
  useEffect(() => {
    const from = document.activeElement?.closest(".dv-groupview");
    if (!owner || !shown || from == null || document.activeElement!.closest("[data-panel-host]") === null || from.contains(box.current)) return;
    box.current?.querySelector<HTMLElement>("main")?.focus({ preventScroll: true });
  }, [owner, shown, key]);
}

/**
 * チャットのタブの中身。会話の部品をパネルの中に直に描く。見えない間（組で選んでいないタブ）は Dockview が DOM から外し、
 * 中の読み直しを止める（docs/nd-factory/panel-layout.md の「見えないパネル」）。部品は残すので、書きかけと会話の状態はタブを替えても残る。
 * 中で文字を入れると、プレビューのタブを固定する
 */
function ChatSlot({ api, containerApi }: IDockviewPanelProps) {
  const tabs = useContext(TabBodiesContext)!;
  const { placed } = useContext(HostsContext)!;
  const ids = sessionOfPanel(api.id)!;
  // URL と会話の組は、つながる会話のどれで開いても、このタブを指す。中継が会話を切り替えても、開いたときの URL のまま続きを出す
  const own = (path: string): boolean => {
    const at = idsOfPath(path);
    return at !== null && isSameTalk(at, ids, tabs.currentOf);
  };
  const owner = tabs.talk !== null && own(tabs.talk);
  const path = owner ? tabs.talk! : sessionPath(tabs.currentOf(ids));
  const focused = owner && !tabs.settings;
  // URL がほかのパネルかほかの会話を指している間は、後ろの値の無い自分のパスを読む
  const routed = useLocation();
  const pointed = own(routed.pathname);
  const here = pointed ? routed : path;
  const place = useMemo((): Place => (typeof here === "string" ? { pathname: here, search: "", state: null, key: "" } : here), [here]);
  const { shown, box, onScroll } = useShownBody(api);
  // 同じ会話の中の移動（進捗や問い合わせのパネルを開くなど）では動かさない。URL がこの会話を指していなければ（ページから問い合わせの一覧を開き、
  // ページの後ろで隠れていたこのタブが見えるようになったときなど）フォーカスを移さない。移すと会話の組が選ばれ、URL が会話へ戻る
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
  useFocusOnOpen(owner, shown, box, routed.key);
  const [first] = useState(() => {
    const { pathname, search, hash } = new URL(params.to, window.location.origin);
    return { pathname, search, hash, state: null, key: "kept" };
  });
  const held = useRef<DocumentTab["location"]>(first as DocumentTab["location"]);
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

/** 文書のパネルの先頭のタブの一覧。初めて見えるまで読まない */
function DocumentListSlot({ api, containerApi, params }: IDockviewPanelProps<{ to: string }>) {
  const bodies = useContext(TabBodiesContext)!;
  const { placed } = useContext(HostsContext)!;
  const { shown, box, onScroll } = useShownBody(api);
  const [opened, setOpened] = useState(shown);
  if (shown && !opened) setOpened(true);
  const url = documentUrlOf(urlTextOf(useLocation()));
  const owner = url !== null && url.id === null;
  const gone = useRemovedWhenGone(api, containerApi, owner);
  useLayoutEffect(() => placed("documents"), []);
  const { projectId } = documentUrlOf(params.to)!;
  return (
    <div className="nd-slot" ref={box} data-panel-host="documents" onScrollCapture={onScroll}>
      <PollingShownContext value={shown}>{opened ? <Fragment key={projectId}>{bodies.documentList(projectId, params.to, owner, gone)}</Fragment> : null}</PollingShownContext>
    </div>
  );
}

const COMPONENTS: Record<PanelKindId, FunctionComponent<IDockviewPanelProps>> = { side: Slot, session: MovedSideSlot, approvals: MovedSideSlot, workspace: MovedSideSlot, search: MovedSideSlot, chat: ChatSlot, page: Slot, documents: DocumentListSlot, document: DocumentSlot, progress: Slot, waiting: Slot, editor: Slot, settings: Slot };

// パネルを閉じる操作。種類ごとの閉じ方（サイドバーを畳む・動かした中身をサイドバーへ戻す・横のパネルを閉じる・チャットと文書のタブを外す）へつなぐ
const CloseContext = createContext<(panel: IDockviewPanel) => void>(() => {});

/**
 * タブ。閉じられない種類（ページ）は「×」を出さない。「×」はポインターの操作だけのもので、タブ（role="tab"）の中にフォーカスできる部品を置かない。
 * キーボードでは、タブにフォーカスして Delete か、「⋯」の「このパネルを閉じる」で閉じる。中ボタンでも閉じる。
 * プレビューのタブは題を斜体で出し、ダブルクリックで固定する。ほかのタブはダブルクリックで最大化して戻す
 */
function Tab({ api, containerApi }: IDockviewPanelHeaderProps) {
  const { t } = useI18n();
  const close = useContext(CloseContext);
  const side = useContext(SideContext);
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
    <div className="dv-default-tab" data-layout-tab={kind === "side" ? (side.kind ?? kind) : kind} data-layout-panel={api.id} data-preview={preview ? "true" : undefined} onAuxClick={(event) => event.button === 1 && onClose(event)} onDoubleClick={onDoubleClick}>
      <span className="dv-default-tab-content">{title}</span>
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

/** 組を最大化するか、最大化していれば元の大きさに戻す。ほかに見えている組が無ければ何もしない */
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

/** 進捗のパネルに覚えた、固定したセッションの会話のパス */
const pinOf = (panel: Pick<IDockviewPanel, "params"> | undefined): string | null => {
  const pin = panel?.params?.["pin"];
  return typeof pin === "string" ? pin : null;
};

/** 組の名前。並んだタブの題をつなぐ */
const groupName = (panels: readonly IDockviewPanel[]) => panels.map(titleOf).join("・");

/** 組の右上の「⋯」。分ける・移す・最大化する・閉じる・初めの配置に戻すを、キーボードからも選べるようにする */
function GroupActions({ activePanel, group, containerApi }: IDockviewHeaderActionsProps) {
  const { t } = useI18n();
  const close = useContext(CloseContext);
  const reset = useContext(ResetContext);
  const side = useContext(SideContext);
  const form = useContext(FormContext);
  if (activePanel === undefined) return null;
  const kind = activePanel.api.component;
  const others = containerApi.groups.filter((other) => other !== group && other.api.isVisible);
  const maximized = group.api.isMaximized();
  const title = titleOf(activePanel);
  // サイドバーは動かさず、出している中身だけを別の組へ動かす。ほかの組の行き先にもしない。2 列の形では、分ける・別の組へ移す項目を出さない
  const inSide = kind === "side";
  const free = form === "desktop";
  const targets = !free || (inSide && side.kind === null) ? [] : others.filter((other) => !holdsSide(other));
  const moveTo = (other: IDockviewPanel["group"]) => (inSide ? side.detach({ referenceGroup: other }) : activePanel.api.moveTo({ group: other, position: "center" }));
  return (
    <Menu className="nd-layout-menu" label="⋯" name={t("frame.panels.menuOf", { name: title })}>
      {(done) => (
        <>
          <MenuGroup>
            {free && inSide && side.kind !== null ? (
              <MenuItem icon="split" onSelect={() => (done(), side.detach())} data-control="detach">
                {t("frame.panels.detach")}
              </MenuItem>
            ) : null}
            {free && group.panels.length > 1
              ? (["right", "bottom"] as const).map((position) => (
                  <MenuItem key={position} icon="split" onSelect={() => (done(), activePanel.api.moveTo({ group, position }))} data-control={`split-${position}`}>
                    {t(position === "right" ? "frame.panels.splitRight" : "frame.panels.splitDown")}
                  </MenuItem>
                ))
              : null}
            {targets.map((other) => (
              <MenuItem key={other.id} icon="move" onSelect={() => (done(), moveTo(other))} data-control="move-to">
                {t("frame.panels.moveTo", { name: groupName(other.panels) })}
              </MenuItem>
            ))}
            {isSideKind(kind) ? (
              <MenuItem icon="move" onSelect={() => (done(), side.restore([kind]))} data-control="return-side">
                {t("frame.side.return")}
              </MenuItem>
            ) : null}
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
                {t(inSide ? "frame.side.close" : "frame.panels.close")}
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

type SideActions = {
  // サイドバーに出している中身。すべて動かしていれば null
  kind: SideKindId | null;
  // 出している中身を別の組へ動かす。position が無ければ、会話の組の右に分ける
  detach: (position?: AddPanelPositionOptions) => void;
  // 動かした中身をサイドバーへ戻す
  restore: (kinds: readonly SideKindId[]) => void;
};
const SideContext = createContext<SideActions>({ kind: null, detach: () => {}, restore: () => {} });

/** 別の組へ動かした、サイドバーの中身 */
const movedKinds = (api: DockviewApi): SideKindId[] => SIDE_KINDS.filter((kind) => api.getPanel(kind) !== undefined);

/**
 * サイドバーから、またはサイドバーへのドラッグの扱い。サイドバーの題を別の組へ落とすと、出している中身だけを動かす（detach）。
 * サイドバーへは、動かした中身だけを落とせる（戻す中身の並び）。none は落とせない所で、枠も出さない。どちらでもなければ null で、Dockview に任せる
 */
function sideDrop(api: DockviewApi, event: DockviewWillDropEvent | DockviewWillShowOverlayLocationEvent): "none" | "detach" | readonly SideKindId[] | null {
  const data = event.getData();
  const side = api.getPanel("side")?.group;
  if (data === undefined || side === undefined) return null;
  const onto = event.group?.id === side.id;
  if (data.groupId === side.id) return onto ? "none" : "detach";
  if (!onto) return null;
  // 組ごとのドラッグでは、panelId が無い
  const dragged = data.panelId === null ? (api.getGroup(data.groupId)?.panels.map((panel) => panel.id) ?? []) : [data.panelId];
  const kinds = dragged.filter(isSideKind);
  return kinds.length > 0 && kinds.length === dragged.length ? kinds : "none";
}

const DIRECTIONS = { top: "above", bottom: "below", left: "left", right: "right", center: "within" } as const;

/** 落とした所を、パネルを足す位置にする。タブの列では、その組のタブにする */
function droppedAt({ group, kind, position, index }: DockviewWillDropEvent): AddPanelPositionOptions {
  if (group === undefined) return { direction: DIRECTIONS[position] };
  if (kind === "content") return { referenceGroup: group, direction: DIRECTIONS[position] };
  return { referenceGroup: group, ...(index === undefined ? {} : { index }) };
}

// 配置の形。2 列の形では、分ける・別の組へ移す項目を出さない
const FormContext = createContext<LayoutForm>("desktop");

/** 同じ組のタブの列へのドロップか。2 列の形では、タブの順を変えるこのドロップだけを受ける */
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
      // ダブルクリックで、両隣の組を半分ずつにする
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
  // サイドバーに出している中身。タブの題にする。すべて別の組へ動かしていれば null
  sideKind: SideKindId | null;
  // 初めの配置の大きさ（今のサイドバーと、会話の横のパネルの幅）
  widths: InitialWidths;
  // サイドバーを畳む
  onCloseSide: () => void;
  // 動かした中身をサイドバーへ戻す
  onReturnSide: (kinds: readonly SideKindId[]) => void;
  // 別の組へ動かした中身が変わった
  onMovedSide: (kinds: readonly SideKindId[]) => void;
  // 進捗・問い合わせ・エディターのパネルが出している場所
  panels: DockPanels;
  // 会話の組に出す会話。最後にフォーカスのあった会話で、まだ無ければ null
  session: SessionIds | null;
  // 見ている文書か文書の一覧（R22）。ほかのルートでは null。設定のパネルにフォーカスがある間は、前に見ていた文書のまま
  documentUrl: DocumentUrl | null;
  // 会話・文書・問い合わせのほかのルートの中身をページのタブに描くか。設定のパネルにフォーカスがある間は、前に見ていた中身で決める
  page: boolean;
  // ページのタブの題（そのタブに描くルートの題）
  pageTitle: string;
  // チャットのタブと文書のパネルの中身と、チャットのタブの題にするセッションの名前（一覧にまだ無ければ null）
  bodies: TabBodies;
  // サイドバーの組の幅を境目で変えたときに呼ぶ。閉じて開き直したときと、初めの配置に戻したときに同じ幅で出す
  onSideWidth: (width: number) => void;
  // 設定のパネルを開いているか。開いている間は会話の組のタブに置き、閉じている間は配置から外す
  settingsOpen: boolean;
  // 今の URL が指すパネル。talk は設定のほかのパネル。変わったら、そのパネルのタブを選ぶ
  focus: "talk" | "settings";
  // 設定のパネルとページのタブの間で、人がタブを選んだ。ほかのパネルへ移るときの URL は、この部品が替える
  onFocus: (target: "page" | "settings") => void;
  // 人が設定のタブを閉じた。next は、その後に見るタブ
  onCloseSettings: (next: TalkTarget) => void;
  // 設定のパネルが見えているか（組で選んでいるタブか）が変わった
  onSettingsShown: (shown: boolean) => void;
  // 中身の描き先をパネルへ付けた後に、付けるたびに 1 度呼ぶ。中身は文書に付いた描き先へ描き始め、描いた直後に大きさを測る部品が文書の外で測らないようにする
  onPlaced: (kind: PanelKindId) => void;
};

/** 会話の組の、フォーカスのあるパネル。会話の横のパネルをその右に足す */
const talkPanel = (api: DockviewApi): IDockviewPanel | undefined =>
  [api.activePanel, ...chatTabs(api), api.getPanel("page")].find((panel) => panel?.api.component === "chat" || panel?.api.component === "page");

const idsOfPath = (pathname: string): SessionIds | null => {
  const params = matchPath(routePath("R17"), pathname)?.params;
  return params === undefined ? null : { machine_id: params["machineId"]!, container_id: params["containerId"]!, session_id: params["sessionId"]! };
};

/** パネルの配置 */
export function PanelLayout({
  form,
  hosts,
  dock,
  sideOpen,
  sideKind,
  widths,
  onCloseSide,
  onReturnSide,
  onMovedSide,
  panels,
  session,
  documentUrl,
  page,
  pageTitle,
  bodies,
  settingsOpen,
  focus,
  onFocus,
  onCloseSettings,
  onSettingsShown,
  onSideWidth,
  onPlaced,
}: PanelLayoutProps) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const root = useRef<HTMLDivElement>(null);
  const { nameOf, currentOf, linksKnown, hasDraft } = bodies;
  const now = { sideOpen, sideKind, widths, t, onPlaced, onSideWidth, onReturnSide, onMovedSide, panels, session, documentUrl, page, pageTitle, nameOf, currentOf, linksKnown, location, navigate, settingsOpen, focus, onFocus, onSettingsShown };
  const latest = useRef(now);
  latest.current = now;
  // 設定のパネルが見えているかを、変わったときだけ知らせる
  const shownBefore = useRef<boolean | null>(null);
  const reportShown = (api: DockviewApi) => {
    const shown = api.getPanel("settings")?.api.isVisible ?? false;
    if (shownBefore.current === shown) return;
    shownBefore.current = shown;
    latest.current.onSettingsShown(shown);
  };
  // 別の組へ動かした中身を、変わったときだけ知らせる
  const movedBefore = useRef<string | null>(null);
  const reportMoved = (api: DockviewApi) => {
    const kinds = movedKinds(api);
    if (movedBefore.current === kinds.join()) return;
    movedBefore.current = kinds.join();
    latest.current.onMovedSide(kinds);
  };
  const placed = (kind: PanelKindId) => latest.current.onPlaced(kind);
  // 最後に会話にフォーカスのあった組。新しいチャットのタブとページをそこへ足す
  const lastTalk = useRef<IDockviewPanel["group"] | null>(null);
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
  // 文書は読めた題（読めるまでは「文書」）
  const titleNow = (panel: IDockviewPanel): string => {
    const kind = panel.api.component;
    const ids = sessionOfPanel(panel.id);
    if (ids !== null) return latest.current.nameOf(ids) ?? latest.current.t(PANEL_KINDS.chat.title);
    if (kind === "page") return latest.current.pageTitle;
    if (kind === "document" && panel.title !== undefined && panel.title !== panel.id) return panel.title;
    if (kind === "side") return latest.current.t(PANEL_KINDS[latest.current.sideKind ?? "side"].title);
    return isPanelKind(kind) ? latest.current.t(PANEL_KINDS[kind].title) : panel.id;
  };
  const retitle = (api: DockviewApi) => {
    for (const panel of api.panels) {
      const title = titleNow(panel);
      if (panel.title !== title) panel.api.setTitle(title);
    }
  };
  // 設定のパネルを、開閉に合わせて出し入れする。足すときは会話の組のタブに、会話の組が無ければ文書のパネルのタブにする（panel-layout.md の「設定のパネル」）
  const syncSettings = (api: DockviewApi) => {
    const panel = api.getPanel("settings");
    if (!latest.current.settingsOpen) {
      if (panel !== undefined) api.removePanel(panel);
      return;
    }
    const group = talkGroup(api, lastTalk.current, form) ?? documentTabs(api)[0]?.group ?? api.getPanel("documents")?.group;
    const shown =
      panel ??
      api.addPanel({
        id: "settings",
        component: "settings",
        minimumWidth: minWidthOf("settings", form),
        ...(group === undefined ? {} : { position: { referenceGroup: group } }),
        title: latest.current.t(PANEL_KINDS.settings.title),
        inactive: true,
      });
    // 中身が描く前に文書へ付くよう、描き先をすぐにパネルへ付ける（横のパネルと同じ）
    const content = shown.view.content.element;
    if (!content.contains(hosts.settings)) content.append(hosts.settings);
  };
  // 会話の組に、最後にフォーカスのあった会話のチャットのタブか、URL が指すほかのルートのページのタブを開く。URL が文書を指していれば、文書のパネルに開く。
  // URL が横のパネルを指していれば、会話は組の中で見せるだけにする。URL が設定を指す間は、会話の組と文書のパネルのタブをそのまま残し、どちらにもタブが無ければ、案内を出すページを置く
  const showTalk = (api: DockviewApi) => {
    const { session: ids, documentUrl: url, page: onPage, pageTitle: title, panels: shown, focus: target, t: text } = latest.current;
    const alone = talkPanel(api) === undefined;
    if (target === "settings") {
      if (!api.panels.some(({ api: { component } }) => isContentKind(component) && !isDockKind(component))) showPage(api, lastTalk.current, title, form);
    } else if (onPage) showPage(api, lastTalk.current, title, form);
    else if (url !== null) {
      showDocument(api, url, talkPanel(api), { list: text(PANEL_KINDS.documents.title), document: text(PANEL_KINDS.document.title) }, form);
      removePage(api);
    } else if (ids === null) removePage(api);
    else showSession(api, ids, lastTalk.current, latest.current.nameOf(ids) ?? latest.current.t(PANEL_KINDS.chat.title), shown.places.url === null, form, latest.current.currentOf, latest.current.linksKnown);
    // 会話の組が無い所（問い合わせだけを開いていた）へ足したら、サイドバーと横のパネルを覚えた幅に戻し、残りを会話にする
    if (alone && talkPanel(api) !== undefined) {
      api.getPanel("side")?.group.api.setSize({ width: latest.current.widths.session });
      dockGroup(api)?.api.setSize({ width: dockWidth(api) });
    }
  };
  // 今の URL が、この文書のタブ（文書の一覧なら一覧）を指しているか
  const isDocumentOwner = (panel: IDockviewPanel): boolean => {
    const url = latest.current.documentUrl;
    return latest.current.focus !== "settings" && url !== null && (url.id ?? "documents") === panel.id;
  };
  // チャットのタブが指す会話のパス。会話の組で見ている会話なら開いたときのまま、ほかは今の会話
  const pathOf = (panel: IDockviewPanel): string => {
    const { panels: shown, currentOf: current } = latest.current;
    const ids = sessionOfPanel(panel.id)!;
    const talk = shown.places.talk === null ? null : idsOfPath(shown.places.talk);
    return sessionPath(talk !== null && isSameTalk(talk, ids, current) ? talk : current(ids));
  };
  const followTalk = (path: string, replace: boolean) => {
    const { location: now, panels: shown, navigate } = latest.current;
    if (now.pathname !== path || shown.places.talk !== path) void navigate(path, { replace });
    // 2 列の形では、同じ会話の横のパネルから会話のタブへ移ると、パネルは隠れる。1 つずつ出す幅へ狭めても読み直しても会話が出るよう、URL も会話にする
    else if (form === "tablet" && shown.places.url !== null) void navigate(path, { replace: true, state: BY_FOCUS });
  };
  const followDock = (kind: DockKind) => {
    const { panels: shown, navigate } = latest.current;
    const place = shown.places[kind];
    if (place === null || shown.places.url === kind) return;
    void navigate({ pathname: place.pathname, search: place.search }, { replace: true, state: { ...(place.state as object | null), ...BY_FOCUS } });
  };
  // フォーカスが移ったら、URL をそのパネルの中身にする。フォーカスの移動は履歴に積まない。ページ（R2 など）から会話か文書へ移るときは積み、
  // ページを開いている間に横のパネルへ移っても、ページを閉じない。設定のパネルとページの間の移動は、そのタブで開いていた URL へ置き換える（screens/frame/panel-routes.ts）。
  // 文書の一覧にフォーカスがある間は、サイドバーとその中身と同じく前の URL のままにする
  const followFocus = (panel: IDockviewPanel | undefined) => {
    if (panel === undefined) return;
    const kind = panel.api.component;
    if (kind === "chat" || kind === "page") lastTalk.current = panel.group;
    if (quiet.current) return;
    const { page: onPage, focus: target } = latest.current;
    const inSettings = target === "settings";
    if (kind === "settings" || kind === "page") {
      if (inSettings !== (kind === "settings")) latest.current.onFocus(kind);
      return;
    }
    const replace = inSettings || !onPage;
    if (kind === "chat") followTalk(pathOf(panel), replace);
    else if (kind === "document") {
      if (!isDocumentOwner(panel)) void latest.current.navigate(documentUrlOfPanel(panel), { replace, state: FOCUS_MOVED });
    } else if (isDockKind(kind) && !onPage) followDock(kind);
  };
  // 開いているチャットのタブのうち、代わりに見る会話のパス
  const nextTalk = (api: DockviewApi): string | null => {
    const active = [lastTalk.current?.activePanel, chatTabs(api)[0]].find((panel) => panel?.api.component === "chat" && api.getPanel(panel.id) !== undefined);
    return active === undefined ? null : pathOf(active);
  };
  // 閉じた会話の中身を出していた横のパネルを、残った会話か一覧に替える
  const settle = (api: DockviewApi) => {
    const { places, leave } = latest.current.panels;
    const paths = new Set([places.talk, ...DOCK_KINDS.map((kind) => places[kind]?.pathname)]);
    for (const path of paths) {
      const ids = path == null ? null : idsOfPath(path);
      if (ids !== null && tabOfTalk(api, ids, latest.current.currentOf) === undefined) leave(path!, nextTalk(api));
    }
  };
  // 設定を見ている間に、会話の組と文書のパネルの最後のタブを閉じたら、案内のページを置き、設定のタブを選んだままにする
  const keepTalk = (api: DockviewApi) => {
    if (latest.current.focus !== "settings") return;
    quietly(() => {
      showTalk(api);
      api.getPanel("settings")?.api.setActive();
    });
  };
  // チャットのタブを閉じる。URL の会話を閉じたら、残ったチャットのタブへ移り（URL は置き換える）、無ければ R2 の一覧へ移る
  const closeChat = (api: DockviewApi, panel: IDockviewPanel) => {
    const at = idsOfPath(latest.current.location.pathname);
    const onUrl = at !== null && isSameTalk(at, sessionOfPanel(panel.id)!, latest.current.currentOf);
    quietly(() => api.removePanel(panel));
    const next = nextTalk(api);
    settle(api);
    if (!onUrl) return keepTalk(api);
    if (next === null) void latest.current.navigate(routePath("R2"), { replace: true, state: { showList: true } });
    else void latest.current.navigate(next, { replace: true });
  };
  // 文書のタブか一覧を閉じる。URL の中身を閉じたら、残ったチャットか文書のタブへ移り（URL は置き換える）、無ければ R2 の一覧へ移る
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
  // 設定のタブを閉じた後に見るタブ。前に見ていたページか文書か会話が開いていればそれ、無ければ問い合わせ・ページ・残ったチャットか文書のタブの順
  const afterSettings = (api: DockviewApi): TalkTarget => {
    const { session: ids, documentUrl: url, page: onPage, panels: shown } = latest.current;
    const { waiting } = shown.places;
    const kept = onPage ? api.getPanel("page") : url !== null ? api.getPanel(url.id ?? "documents") : ids !== null ? tabOfTalk(api, ids, latest.current.currentOf) : undefined;
    if (kept === undefined && waiting !== null) return { to: `${waiting.pathname}${waiting.search}`, state: BY_FOCUS };
    const next = [kept, api.getPanel("page"), ...chatTabs(api), ...documentTabs(api), api.getPanel("documents")].find((panel) => panel !== undefined);
    if (next === undefined || next.id === "page") return "page";
    if (next.api.component === "chat") return idsOfPath(pathOf(next))!;
    return { to: documentUrlOfPanel(next), state: next.id === "documents" ? { showList: true } : FOCUS_MOVED };
  };
  const closePanel = (panel: IDockviewPanel) => {
    const api = dock.state.api;
    const kind = panel.api.component;
    if (kind === "chat") {
      if (api !== null) closeChat(api, panel);
    } else if (kind === "document" || kind === "documents") {
      if (api !== null) closeDocument(api, panel);
    } else if (kind === "settings") {
      if (api !== null) onCloseSettings(afterSettings(api));
    } else if (kind === "side") onCloseSide();
    // 動かした中身は、外すとサイドバーで選べるようになる
    else if (isSideKind(kind)) api?.removePanel(panel);
    else if (isDockKind(kind)) panels.close(kind);
  };
  const panelOptions = (id: "side" | "page") => initialLayout(latest.current.widths, form).find((panel) => panel.id === id)!;
  // サイドバーを、開閉に合わせて出し入れする。足すときは左端に、覚えた幅で足す
  const syncSide = (api: DockviewApi) => {
    const panel = api.getPanel("side");
    if (latest.current.sideOpen && panel === undefined) {
      api.addPanel({ ...panelOptions("side"), position: { direction: "left" }, title: latest.current.t(PANEL_KINDS[latest.current.sideKind ?? "side"].title), inactive: true });
    } else if (!latest.current.sideOpen && panel !== undefined) api.removePanel(panel);
  };
  // サイドバーに出している中身を、別の組へ動かす。position が無ければ会話の組の右に分け、並べる場所が無ければその組のタブにする
  const detachSide = (position?: AddPanelPositionOptions) => {
    const { api } = dock.state;
    const { sideKind: kind, widths: size, t: text } = latest.current;
    if (api === null || kind === null) return;
    if (api.hasMaximizedGroup()) api.exitMaximizedGroup();
    const minimumWidth = minWidthOf(kind, form);
    const beside = (): AddPanelPositionOptions => {
      const group = talkPanel(api)?.group ?? api.groups.find((other) => other.api.isVisible && !holdsSide(other));
      if (group === undefined) return { direction: "right" };
      return { referenceGroup: group, direction: hasRoom(api, minimumWidth) ? "right" : "within" };
    };
    const to = position ?? beside();
    // 幅を渡すのは左右に分けるときだけにする。タブとして足すときに渡すと、行き先の組がその幅まで縮む
    const splits = to.direction === "left" || to.direction === "right";
    api.addPanel({ id: kind, component: kind, title: text(PANEL_KINDS[kind].title), minimumWidth, ...(splits ? { initialWidth: size.session } : {}), position: to });
  };
  // 会話の横のパネルの幅。覚えた幅が入らなければ、サイドバーの幅を保ち、会話と文書の下限を残した幅まで（横のパネルの下限より狭くはしない）縮める
  const dockWidth = (api: DockviewApi) => {
    const wanted = latest.current.widths.dock;
    if (api.width <= 0) return wanted;
    const side = api.getPanel("side")?.group;
    const left = side !== undefined && side.api.isVisible ? side.width : 0;
    const documents = api.getPanel("documents")?.group ?? documentTabs(api)[0]?.group;
    const right = documents !== undefined && documents.api.isVisible ? documents.minimumWidth : 0;
    return clampWidth({ min: PANEL_WIDTH.min, max: Math.floor(api.width - left - right - PANEL_KINDS.chat.minWidth) }, wanted);
  };
  // 横のパネルを足す。横のパネルの組があればそのタブに、無ければ会話の右に、会話も無ければ会話の場所に足す。
  // 会話と文書を並べていて横のパネルの場所が無ければ、文書のある組のタブにする。2 列の形では、サイドバーのほかの組のタブにする
  const addDock = (api: DockviewApi, kind: DockKind): IDockviewPanel => {
    const group = form === "tablet" ? restGroup(api) : (dockGroup(api) ?? null);
    // 会話の組にタブが無くても、設定のパネルがその場所にあれば、その右に足す
    const talk = talkPanel(api) ?? api.getPanel("settings");
    const options = { id: kind, component: kind, minimumWidth: minWidthOf(kind, form), title: latest.current.t(PANEL_KINDS[kind].title), inactive: true };
    if (group !== null) return api.addPanel({ ...options, position: { referenceGroup: group } });
    const documents = documentTabs(api)[0]?.group ?? api.getPanel("documents")?.group;
    if (documents !== undefined && documents !== talk?.group && !hasRoom(api, PANEL_KINDS[kind].minWidth)) return api.addPanel({ ...options, position: { referenceGroup: documents } });
    if (talk !== undefined) return api.addPanel({ ...options, initialWidth: dockWidth(api), position: { referenceGroup: talk.group, direction: "right" } });
    const side = api.getPanel("side");
    if (side === undefined) return api.addPanel(options);
    const panel = api.addPanel({ ...options, position: { referencePanel: side, direction: "right" } });
    side.group.api.setSize({ width: latest.current.widths.session });
    return panel;
  };
  // 横のパネルを、開いている場所に合わせて出し入れする
  const showDocks = (api: DockviewApi) => {
    const { places } = latest.current.panels;
    for (const kind of DOCK_KINDS) {
      if (places[kind] === null) continue;
      const panel = api.getPanel(kind) ?? addDock(api, kind);
      if (!panel.group.api.isVisible) panel.group.api.setVisible(true);
      // 中身が開いた直後にフォーカスを移せるよう、描き先をすぐにパネルへ付ける（Slot も同じ所へ付け直す）
      // 既にパネルの中（Slot の位置）にあれば動かさない。動かすと Slot の位置の外へ出て、Slot の箱の下にずれる
      const content = panel.view.content.element;
      if (!content.contains(hosts[kind])) content.append(hosts[kind]);
    }
    for (const kind of DOCK_KINDS) if (places[kind] === null) hidePanel(api, kind);
    const progress = api.getPanel("progress");
    const pin = places.pinned ? (places.progress?.pathname ?? null) : null;
    if (progress !== undefined && pinOf(progress) !== pin) progress.api.updateParameters({ pin });
    // 固定した進捗の会話のタブは、次に開いた会話と入れ替えない
    const pinnedIds = pin === null ? null : idsOfPath(pin);
    const pinnedTab = pinnedIds === null ? undefined : tabOfTalk(api, pinnedIds, latest.current.currentOf);
    if (pinnedTab !== undefined) pinTab(pinnedTab);
  };
  // 会話と文書を並べた所で、横のパネルが下限の幅で並ばない（窓の外へはみ出す）ときは、文書のある組のタブにする
  const fitDocks = (api: DockviewApi) => {
    const documents = documentTabs(api)[0]?.group ?? api.getPanel("documents")?.group;
    if (documents === undefined || documents === talkPanel(api)?.group || !documents.api.isVisible) return;
    for (const kind of DOCK_KINDS) {
      const panel = api.getPanel(kind);
      if (panel === undefined || panel.group === documents || !panel.group.api.isVisible || hasRoom(api, 0)) continue;
      panel.api.moveTo({ group: documents, position: "center", skipSetActive: true });
    }
  };
  // 配置を、URL と横のパネルの場所に合わせる。opened は、URL か会話が替わった（中身を開いた）か
  const widened = useRef(false);
  const sync = (api: DockviewApi, opened: boolean) =>
    quietly(() => {
      const { url, editor } = latest.current.panels.places;
      if (opened) showTalk(api);
      syncSettings(api);
      showDocks(api);
      fitDocks(api);
      if (opened && url !== null) api.getPanel(url)?.api.setActive();
      const settings = api.getPanel("settings");
      if (opened && latest.current.focus === "settings" && settings !== undefined && !settings.api.isActive) settings.api.setActive();
      // エディターを広げた形（&wide=1）は、エディターの組を最大化する
      const wide = editor !== null && isWide(editor.search);
      const group = api.getPanel("editor")?.group;
      if (group !== undefined && wide !== widened.current && wide !== group.api.isMaximized()) {
        if (wide) group.api.maximize();
        else group.api.exitMaximized();
      }
      widened.current = wide;
      settle(api);
    });
  // 初めの配置の土台（サイドバーと、空のページ）を置く。開いていたチャットのタブは閉じず、真ん中の組に並べる
  const place = (api: DockviewApi) => {
    const open = chatTabs(api).map((panel) => ({ id: panel.id, title: titleNow(panel), params: panel.params ?? {} }));
    api.clear();
    lastTalk.current = null;
    api.addPanel({ ...panelOptions("page"), title: latest.current.pageTitle });
    for (const tab of open) api.addPanel({ ...tab, component: "chat", minimumWidth: minWidthOf("chat", form), position: { referencePanel: "page" }, inactive: true });
    syncSide(api);
    api.getPanel("page")?.api.setActive();
  };
  dock.state.form = form;
  dock.state.currentOf = currentOf;
  dock.state.layout = (api) =>
    quietly(() => {
      const hadPage = api.getPanel("page") !== undefined;
      place(api);
      // 設定を見ている間は、showTalk がページを外さない。前に無かったページは、並べる目印にしただけなので外す
      if (latest.current.focus === "settings" && !hadPage && chatTabs(api).length > 0) removePage(api);
      sync(api, true);
    });

  const [ready, setReady] = useState(false);
  // 前に描いた形が違えば、そこで開いていたパネルを引き継ぐ。初めて URL に合わせるまで持つ
  const carried = useRef<CarriedPanels | null>(null);
  const onReady = ({ api }: DockviewReadyEvent) => {
    carried.current = dock.state.carried?.form === form ? null : dock.state.carried;
    dock.state.carried = null;
    const kept = keptLayout(storage, form);
    let restored = false;
    if (kept !== null) {
      try {
        quietly(() => api.fromJSON(kept));
        restored = api.panels.some((panel) => panel.api.component !== "side");
      } catch {
        restored = false;
      }
    }
    quietly(() => {
      if (restored) syncSide(api);
      else place(api);
      const { page: onPage, focus: target } = latest.current;
      if (carried.current !== null) addCarried(api, form, carried.current, { restored, places: panels.places, keepsPage: onPage || target === "settings" });
      retitle(api);
      if (!restored && carried.current === null) return;
      const shown = (kind: DockKind) => api.getPanel(kind)?.group.api.isVisible === true;
      const pin = pinOf(api.getPanel("progress"));
      lastTalk.current = api.groups.find(holdsTalk) ?? null;
      panels.restore({ progress: shown("progress"), pin: pin !== null && isSessionPath(pin) ? pin : null, waiting: shown("waiting"), talk: nextTalk(api) }, carried.current === null ? null : { focus: focusedDock(carried.current) });
    });
    dock.state.api = api;
    reportShown(api);
    reportMoved(api);
    api.onDidAddPanel(() => reportMoved(api));
    api.onDidRemovePanel(() => reportMoved(api));
    api.onDidActivePanelChange(({ panel }) => {
      reportShown(api);
      followFocus(panel);
    });
    // 中身をすべて動かしたサイドバーには、動かすものが無い
    const holdEmpty = (group: IDockviewPanel["group"], event: Event) => {
      if (holdsSide(group) && latest.current.sideKind === null) event.preventDefault();
    };
    api.onWillDragPanel(({ panel, nativeEvent }) => holdEmpty(panel.group, nativeEvent));
    api.onWillDragGroup(({ group, nativeEvent }) => holdEmpty(group, nativeEvent));
    api.onWillShowOverlay((event) => {
      // 2 列の形では、組の端・中身・別の組へのドロップも、重ねる枠を出さず、落としても動かさない
      if (sideDrop(api, event) === "none" || (form === "tablet" && !isReorder(event))) event.preventDefault();
    });
    api.onWillDrop((event) => {
      const drop = sideDrop(api, event);
      if (drop === null) return;
      event.preventDefault();
      if (drop === "detach") detachSide(droppedAt(event));
      else if (drop !== "none") latest.current.onReturnSide(drop);
    });
    // タブをドラッグか「⋯」で動かしたら、プレビューのタブを固定する
    api.onDidMovePanel(({ panel }) => pinTab(panel));
    api.onDidLayoutChange(() => {
      reportShown(api);
      // 大きさを測る前（幅 0）の値は覚えない
      if (api.width > 0) keepLayout(storage, form, api.toJSON());
      // 人が境目で変えたサイドバーの組の幅は、サイドバーの幅（side-pane.ts）にも覚える。窓の大きさで縮んだ幅は覚えない。上限は置かない
      const side = api.getPanel("side")?.group;
      if (sashMoved.current && side !== undefined && side.api.isVisible && side.width > 0) {
        const width = clampWidth({ min: SIDE_WIDTH.min, max: Number.POSITIVE_INFINITY }, side.width);
        if (width !== latest.current.widths.session) latest.current.onSideWidth(width);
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
  const urlKey = `${location.key} ${page} ${focus} ${settingsOpen} ${panels.places.talk ?? ""}`;
  const syncedKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    const api = dock.state.api;
    if (!ready || api === null) return;
    const opened = syncedKey.current !== urlKey;
    syncedKey.current = urlKey;
    sync(api, opened);
    const before = carried.current;
    carried.current = null;
    const { focused } = dock.state;
    dock.state.focused = null;
    const panel = (before === null ? undefined : selectCarried(api, before, location.key)) ?? api.activePanel;
    if (panel !== undefined) focusCarried(panel, focused);
    reportShown(api);
    quiet.current = false;
  }, [ready, urlKey, panels.places]);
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
    // 窓の大きさで組の幅が変わっても配置の変化（onDidLayoutChange）は来ないので、Dockview が並べ直した後に境目の読み上げの値を合わせる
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
  // 種類ごとの閉じ方（サイドバーを畳む・動かした中身をサイドバーへ戻す・横のパネルを閉じる・チャットのタブを外す）へつなぐ。閉じられない種類（ページ）は閉じない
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
    <HostsContext value={{ hosts, placed }}>
      <TabBodiesContext value={{ ...bodies, talk: ownerTalk, settings: focus === "settings" }}>
        <CloseContext value={closePanel}>
          <ResetContext value={dock.reset}>
          <SideContext value={{ kind: sideKind, detach: detachSide, restore: onReturnSide }}>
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
                // 窓の大きさが変わったときや組を見えなくしたときは、VS Code と同じく列の最後の組が差を受け、ほかの組の幅（サイドバーなど）を保つ
                proportionalLayout={false}
              />
            </div>
          </FormContext>
          </SideContext>
          </ResetContext>
        </CloseContext>
      </TabBodiesContext>
    </HostsContext>
  );
}

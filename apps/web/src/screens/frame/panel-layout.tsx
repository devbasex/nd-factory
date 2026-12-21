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
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { PANEL_BODY } from "../../ui/panel-body.ts";
import { chatPanelId, DOCK_KINDS, type DockKind, initialLayout, type InitialWidths, isPanelKind, PANEL_KINDS, type PanelKindId, type SessionIds, sessionOfPanel } from "../../ui/panels.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { isWide } from "../local/side-panel.tsx";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { type Place, PlaceContext } from "../shared/place.tsx";
import { BY_FOCUS, type DockPanels, isSessionPath } from "./dock-places.ts";
import { keepLayout, keptLayout } from "./kept-layout.ts";
import { type DockState, hidePanel, type PanelDock } from "./panel-dock.ts";
import { HostSlot, type PanelHosts } from "./panel-hosts.tsx";
import { SessionTabContext } from "./session-tab.ts";
import { chatTabs, holdsTalk, isPreview, pinTab, removePage, showPage, showSession } from "./session-tabs.ts";

// パネルの配置（docs/nd-factory/panel-layout.md）。1024 px 以上で、左ペイン・チャットのタブ・ページ・進捗・問い合わせ・エディターを Dockview のパネルに描き、
// ドラッグ・「⋯」の項目・キーボードで分ける・まとめる・大きさを変える・閉じる・最大化する（「動かし方」）。配置は端末に覚える（kept-layout.ts）。
// 会話はセッションごとのタブで開き、URL はフォーカスのあるパネルの中身を指す（「セッションのタブ」「URL と戻る」）

// 色は ui/ui.css の .nd-panels が今のトークンへ当てる。Dockview の持つテーマの色は使わない
const THEME: DockviewTheme = { name: "nd", className: "nd-panels" };

const storage = () => window.localStorage;

/** 矢印キー 1 回で境目を動かす幅（px）。今の分割線（ui/side-divider.tsx）と同じ */
const SASH_STEP = 16;

// 描き先と、描き先をパネルへ付けたことを知らせる口
const HostsContext = createContext<{ hosts: PanelHosts; placed: (kind: PanelKindId) => void } | null>(null);

function Slot({ api }: IDockviewPanelProps) {
  const { hosts, placed } = useContext(HostsContext)!;
  const kind = api.id as Exclude<PanelKindId, "chat">;
  return <HostSlot host={hosts[kind]} onPlaced={() => placed(kind)} />;
}

// チャットのタブの中身を描く口。owner は、最後にフォーカスのあった会話か
type ChatTabs = { body: (ids: SessionIds, owner: boolean) => ReactNode; nameOf: (ids: SessionIds) => string | null; owner: string | null };
const ChatTabsContext = createContext<ChatTabs | null>(null);

/**
 * チャットのタブの中身。会話の部品をパネルの中に直に描く。見えない間（組で選んでいないタブ）は Dockview が DOM から外し、
 * 中の読み直しを止める（docs/nd-factory/panel-layout.md の「見えないパネル」）。部品は残すので、書きかけと会話の状態はタブを替えても残る。
 * 中で文字を入れると、プレビューのタブを固定する
 */
function ChatSlot({ api, containerApi }: IDockviewPanelProps) {
  const tabs = useContext(ChatTabsContext)!;
  const { placed } = useContext(HostsContext)!;
  const ids = sessionOfPanel(api.id)!;
  const path = sessionPath(ids);
  const owner = tabs.owner === path;
  // URL がほかのパネルかほかの会話を指している間は、後ろの値の無い自分のパスを読む
  const routed = useLocation();
  const here = routed.pathname === path ? routed : path;
  const place = useMemo((): Place => (typeof here === "string" ? { pathname: here, search: "", state: null, key: "" } : here), [here]);
  const [shown, setShown] = useState(api.isVisible);
  const box = useRef<HTMLDivElement>(null);
  // 読んでいた位置。DOM から外すと本文の欄の位置が失われるので、見えている間に覚え、見えるようになったら戻す
  const kept = useRef<{ top: number; bottom: boolean } | null>(null);
  useEffect(() => {
    setShown(api.isVisible);
    const changed = api.onDidVisibilityChange((event) => setShown(event.isVisible));
    return () => changed.dispose();
  }, [api]);
  useLayoutEffect(() => placed("chat"), []);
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
  const name = tabs.nameOf(ids);
  return (
    <div className="nd-slot" ref={box} data-panel-host="chat" onInput={() => pinPanel(containerApi, api.id)} onScrollCapture={onScroll}>
      <PollingShownContext value={shown}>
        <PlaceContext value={place}>
          <SessionTabContext value={{ owner, name }}>{tabs.body(ids, owner)}</SessionTabContext>
        </PlaceContext>
      </PollingShownContext>
    </div>
  );
}

const COMPONENTS: Record<PanelKindId, FunctionComponent<IDockviewPanelProps>> = { session: Slot, chat: ChatSlot, page: Slot, progress: Slot, waiting: Slot, editor: Slot };

// パネルを閉じる操作。種類ごとの閉じ方（左ペインを閉じる・横のパネルを閉じる・チャットのタブを外す）へつなぐ
const CloseContext = createContext<(panel: IDockviewPanel) => void>(() => {});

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
  if (activePanel === undefined) return null;
  const kind = activePanel.api.component;
  const others = containerApi.groups.filter((other) => other !== group && other.api.isVisible);
  const maximized = group.api.isMaximized();
  const title = titleOf(activePanel);
  return (
    <Menu className="nd-layout-menu" label="⋯" name={t("frame.panels.menuOf", { name: title })}>
      {(done) => (
        <>
          <MenuGroup>
            {group.panels.length > 1
              ? (["right", "bottom"] as const).map((position) => (
                  <MenuItem key={position} icon="split" onSelect={() => (done(), activePanel.api.moveTo({ group, position }))} data-control={`split-${position}`}>
                    {t(position === "right" ? "frame.panels.splitRight" : "frame.panels.splitDown")}
                  </MenuItem>
                ))
              : null}
            {others.map((other) => (
              <MenuItem key={other.id} icon="move" onSelect={() => (done(), activePanel.api.moveTo({ group: other, position: "center" }))} data-control="move-to">
                {t("frame.panels.moveTo", { name: groupName(other.panels) })}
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
  hosts: PanelHosts;
  dock: PanelDock & { state: DockState };
  // 左ペイン（セッションのパネル）を開いているか。閉じている間は配置から外し、枠が細い列に開くボタンを出す
  sessionOpen: boolean;
  // 初めの配置の大きさ（今の左ペインと、会話の横のパネルの幅）
  widths: InitialWidths;
  // 左ペインを閉じる
  onCloseSession: () => void;
  // 進捗・問い合わせ・エディターのパネルが出している場所
  panels: DockPanels;
  // 会話の組に出す会話。最後にフォーカスのあった会話で、まだ無ければ null
  session: SessionIds | null;
  // URL が会話とパネルのほかのルート（設定など）を指し、その中身をページのタブに描くか
  page: boolean;
  // ページのタブの題（URL のルートの題）
  pageTitle: string;
  // チャットのタブの中身と、タブの題にするセッションの名前（一覧にまだ無ければ null）
  chatBody: ChatTabs["body"];
  nameOf: ChatTabs["nameOf"];
  // 左ペインの組の幅を境目で変えたときに呼ぶ。閉じて開き直したときと、初めの配置に戻したときに同じ幅で出す
  onSessionWidth: (width: number) => void;
  // 中身の描き先をパネルへ付けた後に、付けるたびに 1 度呼ぶ。中身は文書に付いた描き先へ描き始め、描いた直後に大きさを測る部品が文書の外で測らないようにする
  onPlaced: (kind: PanelKindId) => void;
};

/** 会話の組の、フォーカスのあるパネル。会話の横のパネルをその右に足す */
const talkPanel = (api: DockviewApi): IDockviewPanel | undefined =>
  [api.activePanel, ...chatTabs(api), api.getPanel("page")].find((panel) => panel?.api.component === "chat" || panel?.api.component === "page");

const isDockKind = (kind: string): kind is DockKind => DOCK_KINDS.some((dock) => dock === kind);

/** 見えている、会話の横のパネルだけの組。ほかの横のパネルは、この組のタブに足す */
const dockGroup = (api: DockviewApi) => DOCK_KINDS.map((kind) => api.getPanel(kind)?.group).find((group) => group?.panels.every((panel) => isDockKind(panel.api.component)) === true);

const idsOfPath = (pathname: string): SessionIds | null => {
  const params = matchPath(routePath("R17"), pathname)?.params;
  return params === undefined ? null : { machine_id: params["machineId"]!, container_id: params["containerId"]!, session_id: params["sessionId"]! };
};

/** パネルの配置 */
export function PanelLayout({ hosts, dock, sessionOpen, widths, onCloseSession, panels, session, page, pageTitle, chatBody, nameOf, onSessionWidth, onPlaced }: PanelLayoutProps) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef({ sessionOpen, widths, t, onPlaced, onSessionWidth, panels, session, page, pageTitle, nameOf, location, navigate });
  latest.current = { sessionOpen, widths, t, onPlaced, onSessionWidth, panels, session, page, pageTitle, nameOf, location, navigate };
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

  // パネルの題を、今の言語と名前で付け直す。チャットのタブはセッションの名前（一覧にまだ無ければ「セッション」）、ページは URL のルートの題
  const titleNow = (panel: IDockviewPanel): string => {
    const kind = panel.api.component;
    const ids = sessionOfPanel(panel.id);
    if (ids !== null) return latest.current.nameOf(ids) ?? latest.current.t(PANEL_KINDS.chat.title);
    if (kind === "page") return latest.current.pageTitle;
    return isPanelKind(kind) ? latest.current.t(PANEL_KINDS[kind].title) : panel.id;
  };
  const retitle = (api: DockviewApi) => {
    for (const panel of api.panels) {
      const title = titleNow(panel);
      if (panel.title !== title) panel.api.setTitle(title);
    }
  };
  // 会話の組に、最後にフォーカスのあった会話のチャットのタブか、URL が指すほかのルートのページのタブを開く。
  // URL が横のパネルを指していれば、会話は組の中で見せるだけにする
  const showTalk = (api: DockviewApi) => {
    const { session: ids, page: onPage, pageTitle: title, panels: shown } = latest.current;
    const alone = talkPanel(api) === undefined;
    if (onPage) showPage(api, lastTalk.current, title);
    else if (ids === null) removePage(api);
    else showSession(api, ids, lastTalk.current, latest.current.nameOf(ids) ?? latest.current.t(PANEL_KINDS.chat.title), shown.places.url === null);
    // 会話の組が無い所（問い合わせだけを開いていた）へ足したら、左ペインと横のパネルを覚えた幅に戻し、残りを会話にする
    if (alone && talkPanel(api) !== undefined) {
      api.getPanel("session")?.group.api.setSize({ width: latest.current.widths.session });
      dockGroup(api)?.api.setSize({ width: dockWidth(api) });
    }
  };
  // フォーカスが移ったら、URL をそのパネルの中身にする。フォーカスの移動は履歴に積まない。ページ（設定など）から会話へ移るときは積み、
  // ページを開いている間に横のパネルへ移っても、ページを閉じない
  const followFocus = (panel: IDockviewPanel | undefined) => {
    if (panel === undefined) return;
    const kind = panel.api.component;
    if (kind === "chat" || kind === "page") lastTalk.current = panel.group;
    if (quiet.current) return;
    const { location: now, page: onPage, panels: shown } = latest.current;
    const ids = sessionOfPanel(panel.id);
    if (ids !== null) {
      const path = sessionPath(ids);
      if (now.pathname !== path || shown.places.talk !== path) void latest.current.navigate(path, { replace: !onPage });
      return;
    }
    const place = isDockKind(kind) ? shown.places[kind] : null;
    if (place === null || onPage || shown.places.url === kind) return;
    void latest.current.navigate({ pathname: place.pathname, search: place.search }, { replace: true, state: { ...(place.state as object | null), ...BY_FOCUS } });
  };
  // 開いているチャットのタブのうち、代わりに見る会話のパス
  const nextTalk = (api: DockviewApi): string | null => {
    const active = [lastTalk.current?.activePanel, chatTabs(api)[0]].find((panel) => panel?.api.component === "chat" && api.getPanel(panel.id) !== undefined);
    return active === undefined ? null : sessionPath(sessionOfPanel(active.id)!);
  };
  // 閉じた会話の中身を出していた横のパネルを、残った会話か一覧に替える
  const settle = (api: DockviewApi) => {
    const { places, leave } = latest.current.panels;
    const paths = new Set([places.talk, ...DOCK_KINDS.map((kind) => places[kind]?.pathname)]);
    for (const path of paths) {
      const ids = path == null ? null : idsOfPath(path);
      if (ids !== null && api.getPanel(chatPanelId(ids)) === undefined) leave(path!, nextTalk(api));
    }
  };
  // チャットのタブを閉じる。URL の会話を閉じたら、残ったチャットのタブへ移り（URL は置き換える）、無ければ R2 の一覧へ移る
  const closeChat = (api: DockviewApi, panel: IDockviewPanel) => {
    const path = sessionPath(sessionOfPanel(panel.id)!);
    const onUrl = latest.current.location.pathname === path;
    quietly(() => api.removePanel(panel));
    const next = nextTalk(api);
    if (!onUrl) return settle(api);
    latest.current.panels.leave(path, next);
    if (next === null) void latest.current.navigate(routePath("R2"), { replace: true, state: { showList: true } });
    else void latest.current.navigate(next, { replace: true });
  };
  const closePanel = (panel: IDockviewPanel) => {
    const api = dock.state.api;
    const kind = panel.api.component;
    if (kind === "chat") {
      if (api !== null) closeChat(api, panel);
    } else if (kind === "session") onCloseSession();
    else if (isDockKind(kind)) panels.close(kind);
  };
  const panelOptions = (id: "session" | "page") => initialLayout(latest.current.widths).find((panel) => panel.id === id)!;
  // 左ペインを、開閉に合わせて出し入れする。足すときは左端に、覚えた幅で足す
  const syncSession = (api: DockviewApi) => {
    const panel = api.getPanel("session");
    if (latest.current.sessionOpen && panel === undefined) {
      api.addPanel({ ...panelOptions("session"), position: { direction: "left" }, title: latest.current.t(PANEL_KINDS.session.title), inactive: true });
    } else if (!latest.current.sessionOpen && panel !== undefined) api.removePanel(panel);
  };
  // 会話の横のパネルの幅。覚えた幅が入らなければ、左ペインの幅を保ち、会話の下限を残した幅まで（横のパネルの下限より狭くはしない）縮める
  const dockWidth = (api: DockviewApi) => {
    const wanted = latest.current.widths.dock;
    if (api.width <= 0) return wanted;
    const session = api.getPanel("session")?.group;
    const left = session !== undefined && session.api.isVisible ? session.width : 0;
    return Math.max(PANEL_KINDS.progress.minWidth, Math.min(wanted, Math.floor(api.width - left - PANEL_KINDS.chat.minWidth)));
  };
  // 横のパネルを足す。横のパネルの組があればそのタブに、無ければ会話の右に、会話も無ければ会話の場所に足す
  const addDock = (api: DockviewApi, kind: DockKind): IDockviewPanel => {
    const group = dockGroup(api);
    const talk = talkPanel(api);
    const options = { id: kind, component: kind, minimumWidth: PANEL_KINDS[kind].minWidth, title: latest.current.t(PANEL_KINDS[kind].title), inactive: true };
    if (group !== undefined) return api.addPanel({ ...options, position: { referenceGroup: group } });
    if (talk !== undefined) return api.addPanel({ ...options, initialWidth: dockWidth(api), position: { referenceGroup: talk.group, direction: "right" } });
    const session = api.getPanel("session");
    if (session === undefined) return api.addPanel(options);
    const panel = api.addPanel({ ...options, position: { referencePanel: session, direction: "right" } });
    session.group.api.setSize({ width: latest.current.widths.session });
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
    if (pinnedIds !== null) pinPanel(api, chatPanelId(pinnedIds));
  };
  // 配置を、URL と横のパネルの場所に合わせる。opened は、URL か会話が替わった（中身を開いた）か
  const widened = useRef(false);
  const sync = (api: DockviewApi, opened: boolean) =>
    quietly(() => {
      const { url, editor } = latest.current.panels.places;
      if (opened) showTalk(api);
      showDocks(api);
      if (opened && url !== null) api.getPanel(url)?.api.setActive();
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
  // 初めの配置の土台（左ペインと、空のページ）を置く。開いていたチャットのタブは閉じず、真ん中の組に並べる
  const place = (api: DockviewApi) => {
    const open = chatTabs(api).map((panel) => ({ id: panel.id, title: titleNow(panel), params: panel.params ?? {} }));
    api.clear();
    lastTalk.current = null;
    api.addPanel({ ...panelOptions("page"), title: latest.current.pageTitle });
    for (const tab of open) api.addPanel({ ...tab, component: "chat", minimumWidth: PANEL_KINDS.chat.minWidth, position: { referencePanel: "page" }, inactive: true });
    syncSession(api);
    api.getPanel("page")?.api.setActive();
  };
  dock.state.layout = (api) =>
    quietly(() => {
      place(api);
      sync(api, true);
    });

  const [ready, setReady] = useState(false);
  const onReady = ({ api }: DockviewReadyEvent) => {
    const kept = keptLayout(storage);
    let restored = false;
    if (kept !== null) {
      try {
        quietly(() => api.fromJSON(kept));
        restored = api.panels.some((panel) => panel.api.component !== "session");
      } catch {
        restored = false;
      }
    }
    quietly(() => {
      if (!restored) return place(api);
      retitle(api);
      syncSession(api);
      const shown = (kind: DockKind) => api.getPanel(kind)?.group.api.isVisible === true;
      const pin = pinOf(api.getPanel("progress"));
      lastTalk.current = api.groups.find(holdsTalk) ?? null;
      panels.restore({ progress: shown("progress"), pin: pin !== null && isSessionPath(pin) ? pin : null, waiting: shown("waiting"), talk: nextTalk(api) });
    });
    dock.state.api = api;
    api.onDidActivePanelChange(({ panel }) => followFocus(panel));
    // タブをドラッグか「⋯」で動かしたら、プレビューのタブを固定する
    api.onDidMovePanel(({ panel }) => pinTab(panel));
    api.onDidLayoutChange(() => {
      // 大きさを測る前（幅 0）の値は覚えない
      if (api.width > 0) keepLayout(storage, api.toJSON());
      // 人が境目で変えた左ペインだけの組の幅は、今の左ペインの幅（nd-side-pane）にも覚える。窓の大きさで縮んだ幅は覚えない
      const session = api.getPanel("session")?.group;
      if (sashMoved.current && session !== undefined && session.panels.length === 1 && session.api.isVisible && session.width > 0 && Math.round(session.width) !== latest.current.widths.session) {
        latest.current.onSessionWidth(Math.round(session.width));
      }
      if (root.current !== null) decorateSashes(root.current, latest.current.t("frame.panels.resize"));
    });
    setReady(true);
  };

  useEffect(() => {
    const api = dock.state.api;
    if (api !== null) quietly(() => syncSession(api));
  }, [sessionOpen]);
  // URL の中身か横のパネルの場所が替わったら、配置に出す（「戻る」で前の中身へ戻るときも同じ）。横のパネルの中身がフォーカスを移す前（useEffect の前）に出す
  const urlKey = `${location.key} ${page} ${panels.places.talk ?? ""}`;
  const syncedKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    const api = dock.state.api;
    if (!ready || api === null) return;
    const opened = syncedKey.current !== urlKey;
    syncedKey.current = urlKey;
    sync(api, opened);
    quiet.current = false;
  }, [ready, urlKey, panels.places]);
  useEffect(() => {
    const api = dock.state.api;
    if (api === null) return;
    retitle(api);
  });
  useEffect(() => {
    if (root.current !== null) decorateSashes(root.current, t("frame.panels.resize"));
  }, [t]);
  useEffect(() => () => void (dock.state.api = null), [dock]);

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
  // 種類ごとの閉じ方（左ペインを閉じる・横のパネルを閉じる・チャットのタブを外す）へつなぐ。閉じられない種類（ページ）は閉じない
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

  return (
    <HostsContext value={{ hosts, placed }}>
      <ChatTabsContext value={{ body: chatBody, nameOf, owner: page ? null : panels.places.talk }}>
        <CloseContext value={closePanel}>
          <ResetContext value={dock.reset}>
            <div className="nd-panels-root" ref={root}>
              <DockviewReact
                theme={THEME}
                onReady={onReady}
                components={COMPONENTS}
                defaultTabComponent={Tab}
                rightHeaderActionsComponent={GroupActions}
                // 浮かせる組と窓を分ける操作は使わない（panel-layout.md の「ライブラリ」）
                disableFloatingGroups
                // 窓の大きさが変わったときや組を見えなくしたときは、VS Code と同じく列の最後の組が差を受け、ほかの組の幅（左ペインなど）を保つ
                proportionalLayout={false}
              />
            </div>
          </ResetContext>
        </CloseContext>
      </ChatTabsContext>
    </HostsContext>
  );
}

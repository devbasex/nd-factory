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
  useRef,
  useState,
} from "react";
import { useLocation, useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath } from "../../routes/route-table.ts";
import { Icon } from "../../ui/button.tsx";
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { PANEL_BODY } from "../../ui/panel-body.ts";
import { chatPanelId, initialLayout, type InitialWidths, isPanelKind, PANEL_KINDS, type PanelKindId, type SessionIds, sessionOfPanel, type TalkTarget } from "../../ui/panels.ts";
import { sessionPath } from "../local/session-nav.tsx";
import { PollingShownContext } from "../shared/foreground-polling.ts";
import { keepLayout, keptLayout } from "./kept-layout.ts";
import { type DockState, hideSide, type PanelDock } from "./panel-dock.ts";
import { HostSlot, type PanelHosts } from "./panel-hosts.tsx";
import { SessionTabContext } from "./session-tab.ts";
import { chatTabs, isPreview, pinTab, showPage, showSession, talkGroup } from "./session-tabs.ts";

// パネルの配置（docs/nd-factory/panel-layout.md）。1024 px 以上で、左ペイン・チャットのタブ・ページ・補助パネルを Dockview のパネルに描き、
// ドラッグ・「⋯」の項目・キーボードで分ける・まとめる・大きさを変える・閉じる・最大化する（「動かし方」）。配置は端末に覚える（kept-layout.ts）。
// 会話はセッションごとのタブで開き、URL はフォーカスのある会話を指す（「セッションのタブ」「URL と戻る」）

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

// チャットのタブの中身を描く口。current は会話の組で見ている会話（PanelLayoutProps の session）。body の focused は、URL がこの会話を指しているか
type ChatTabs = { current: SessionIds | null; body: (ids: SessionIds, focused: boolean) => ReactNode; nameOf: (ids: SessionIds) => string | null };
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
  const focused = useLocation().pathname === path;
  const owner = focused || (tabs.current !== null && sessionPath(tabs.current) === path);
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
        <SessionTabContext value={{ path, owner, focused, name }}>{tabs.body(ids, focused)}</SessionTabContext>
      </PollingShownContext>
    </div>
  );
}

const COMPONENTS: Record<PanelKindId, FunctionComponent<IDockviewPanelProps>> = { session: Slot, chat: ChatSlot, page: Slot, side: Slot, settings: Slot };

// パネルを閉じる操作。種類ごとに、今の閉じ方（左ペインを閉じる・補助パネルを閉じる・チャットのタブを外す）へつなぐ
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
  // 初めの配置の大きさ（今の左ペインと補助パネルの幅）
  widths: InitialWidths;
  // パネルを閉じる。左ペインは閉じた形にし、補助パネルは URL から外す。チャットのタブはパネルの配置が外す
  onClose: (kind: "session" | "side") => void;
  // 会話の組で見ている会話（R17）。会話のほかのルートを開いている間は null で、そのルートの中身をページのタブに描く。
  // 設定のパネルにフォーカスがある間は、前に見ていた会話のまま
  session: SessionIds | null;
  // ページのタブの題（そのタブに描くルートの題）
  pageTitle: string;
  // チャットのタブの中身と、タブの題にするセッションの名前（一覧にまだ無ければ null）
  chatBody: ChatTabs["body"];
  nameOf: ChatTabs["nameOf"];
  // 左ペインの組の幅を境目で変えたときに呼ぶ。閉じて開き直したときと、初めの配置に戻したときに同じ幅で出す
  onSessionWidth: (width: number) => void;
  // 設定のパネルを開いているか。開いている間は会話の組のタブに置き、閉じている間は配置から外す
  settingsOpen: boolean;
  // 今の URL が指すパネル。talk は会話の組（チャットのタブかページ）。変わったら、そのパネルのタブを選ぶ
  focus: "talk" | "settings";
  // 会話の組と設定のパネルの間で、人がタブを選んだ
  onFocus: (target: TalkTarget | "settings") => void;
  // 人が設定のタブを閉じた。next は、その後に見る会話の組のタブ
  onCloseSettings: (next: TalkTarget) => void;
  // 設定のパネルが見えているか（組で選んでいるタブか）が変わった
  onSettingsShown: (shown: boolean) => void;
  // 会話の組（チャットのタブかページ）をパネルへ付けた後に、付けるたびに 1 度呼ぶ。中身は文書に付いた描き先へ描き始め、描いた直後に大きさを測る部品が文書の外で測らないようにする
  onPlaced: (kind: "chat" | "page") => void;
};

/** 会話の組の、フォーカスのあるパネル。補助パネルをその右に足す */
const talkPanel = (api: DockviewApi): IDockviewPanel | undefined =>
  [api.activePanel, ...chatTabs(api), api.getPanel("page")].find((panel) => panel?.api.component === "chat" || panel?.api.component === "page");

/** フォーカスを移した会話の URL に残す、URL の後ろの値。進捗のパネルはどの会話でも開くので残し、ほかの会話のもの（実行の詳細・資料など）は外す */
const keptSearch = (search: string): string => (new URLSearchParams(search).get("panel") === "queue" ? "?panel=queue" : "");

/** パネルの配置 */
export function PanelLayout({
  hosts,
  dock,
  sessionOpen,
  widths,
  onClose,
  session,
  pageTitle,
  chatBody,
  nameOf,
  settingsOpen,
  focus,
  onFocus,
  onCloseSettings,
  onSettingsShown,
  onSessionWidth,
  onPlaced,
}: PanelLayoutProps) {
  const { t } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef({ sessionOpen, widths, t, onPlaced, onSessionWidth, session, pageTitle, nameOf, location, navigate, settingsOpen, focus, onFocus, onSettingsShown });
  latest.current = { sessionOpen, widths, t, onPlaced, onSessionWidth, session, pageTitle, nameOf, location, navigate, settingsOpen, focus, onFocus, onSettingsShown };
  // 設定のパネルが見えているかを、変わったときだけ知らせる
  const shownBefore = useRef<boolean | null>(null);
  const reportShown = (api: DockviewApi) => {
    const shown = api.getPanel("settings")?.api.isVisible ?? false;
    if (shownBefore.current === shown) return;
    shownBefore.current = shown;
    latest.current.onSettingsShown(shown);
  };
  const placed = (kind: PanelKindId) => {
    if (kind === "chat" || kind === "page") latest.current.onPlaced(kind);
  };
  // 最後に会話にフォーカスのあった組。新しいチャットのタブとページをそこへ足す
  const lastTalk = useRef<IDockviewPanel["group"] | null>(null);
  // 配置を URL に合わせて変えている間は真。その間のフォーカスの移動では URL を変えない
  const quiet = useRef(false);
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
  // 設定のパネルを、開閉に合わせて出し入れする。足すときは会話の組のタブにする（panel-layout.md の「設定のパネル」）
  const syncSettings = (api: DockviewApi) => {
    const panel = api.getPanel("settings");
    if (!latest.current.settingsOpen) {
      if (panel !== undefined) api.removePanel(panel);
      return;
    }
    const group = talkGroup(api, lastTalk.current);
    const shown =
      panel ??
      api.addPanel({
        id: "settings",
        component: "settings",
        minimumWidth: PANEL_KINDS.settings.minWidth,
        ...(group === null ? {} : { position: { referenceGroup: group } }),
        title: latest.current.t(PANEL_KINDS.settings.title),
        inactive: true,
      });
    // 中身が描く前に文書へ付くよう、描き先をすぐにパネルへ付ける（補助パネルと同じ）
    const content = shown.view.content.element;
    if (!content.contains(hosts.settings)) content.append(hosts.settings);
  };
  // URL の中身を開いてフォーカスを置く。会話ならチャットのタブ、設定なら設定のパネル、ほかのルートならページのタブ。
  // 設定を開く間は、会話の組のタブをそのまま残す。会話の組に何も無ければ、案内を出すページを置く
  const showUrl = (api: DockviewApi) =>
    quietly(() => {
      const { session: ids, pageTitle: title, focus: target } = latest.current;
      if (target === "settings") {
        if (talkPanel(api) === undefined) showPage(api, lastTalk.current, title);
      } else if (ids === null) showPage(api, lastTalk.current, title);
      else showSession(api, ids, lastTalk.current, latest.current.nameOf(ids) ?? latest.current.t(PANEL_KINDS.chat.title));
      syncSettings(api);
      const settings = api.getPanel("settings");
      if (target === "settings" && settings !== undefined && !settings.api.isActive) settings.api.setActive();
    });
  // フォーカスがチャットのタブへ移ったら、URL をその会話にする。会話から会話へは置き換え、ほかのルートからは履歴に積む。
  // 設定のパネルとの間の移動は、そのタブで開いていた URL へ置き換える（screens/frame/panel-routes.ts）
  const followFocus = (panel: IDockviewPanel | undefined) => {
    if (panel === undefined) return;
    if (panel.api.component === "chat" || panel.api.component === "page") lastTalk.current = panel.group;
    const ids = sessionOfPanel(panel.id);
    if (quiet.current) return;
    if (latest.current.focus === "settings") {
      if (ids !== null) latest.current.onFocus(ids);
      else if (panel.id === "page") latest.current.onFocus("page");
      return;
    }
    if (panel.id === "settings") latest.current.onFocus("settings");
    if (ids === null) return;
    const path = sessionPath(ids);
    const { location: now, session: shown } = latest.current;
    if (now.pathname === path) return;
    void latest.current.navigate(`${path}${keptSearch(now.search)}`, { replace: shown !== null });
  };
  // チャットのタブを閉じる。URL の会話を閉じたら、残ったチャットのタブへ移り（URL は置き換える）、無ければ R2 の一覧へ移る
  const closeChat = (api: DockviewApi, panel: IDockviewPanel) => {
    const owner = latest.current.location.pathname === sessionPath(sessionOfPanel(panel.id)!);
    quietly(() => api.removePanel(panel));
    if (!owner) {
      // 設定を見ている間に最後のチャットのタブを閉じたら、会話の組に案内のページを置く
      if (latest.current.focus === "settings") showUrl(api);
      return;
    }
    const active = api.activePanel;
    const next = active?.api.component === "chat" ? active : chatTabs(api)[0];
    if (next === undefined) {
      void latest.current.navigate(routePath("R2"), { replace: true, state: { showList: true } });
      return;
    }
    quietly(() => next.api.setActive());
    void latest.current.navigate(`${sessionPath(sessionOfPanel(next.id)!)}${keptSearch(latest.current.location.search)}`, { replace: true });
  };
  // 設定のタブを閉じた後に見る、会話の組のタブ。前に見ていた会話が開いていればそれ、無ければページ、それも無ければ残ったチャットのタブ
  const afterSettings = (api: DockviewApi): TalkTarget => {
    const { session: ids } = latest.current;
    if (ids !== null && api.getPanel(chatPanelId(ids)) !== undefined) return ids;
    const chat = api.getPanel("page") === undefined ? chatTabs(api)[0] : undefined;
    return chat === undefined ? "page" : sessionOfPanel(chat.id)!;
  };
  const closePanel = (panel: IDockviewPanel) => {
    const api = dock.state.api;
    const kind = panel.api.component;
    if (kind === "chat") {
      if (api !== null) closeChat(api, panel);
    } else if (kind === "settings") {
      if (api !== null) onCloseSettings(afterSettings(api));
    } else if (kind === "session" || kind === "side") onClose(kind);
  };
  const panelOptions = (id: PanelKindId) => initialLayout(latest.current.widths).find((panel) => panel.id === id)!;
  // 左ペインを、開閉に合わせて出し入れする。足すときは左端に、覚えた幅で足す
  const syncSession = (api: DockviewApi) => {
    const panel = api.getPanel("session");
    if (latest.current.sessionOpen && panel === undefined) {
      api.addPanel({ ...panelOptions("session"), position: { direction: "left" }, title: latest.current.t(PANEL_KINDS.session.title), inactive: true });
    } else if (!latest.current.sessionOpen && panel !== undefined) api.removePanel(panel);
  };
  // 足す補助パネルの幅。覚えた幅が入らなければ、左ペインの幅を保ち、会話の下限を残した幅まで（補助パネルの下限より狭くはしない）縮める
  const sideWidth = (api: DockviewApi) => {
    const wanted = latest.current.widths.side;
    if (api.width <= 0) return wanted;
    const session = api.getPanel("session")?.group;
    const left = session !== undefined && session.api.isVisible ? session.width : 0;
    return Math.max(PANEL_KINDS.side.minWidth, Math.min(wanted, Math.floor(api.width - left - PANEL_KINDS.chat.minWidth)));
  };
  dock.state.showSide = (api) => {
    const shown = api.getPanel("side");
    const talk = talkPanel(api);
    const panel =
      shown ??
      api.addPanel({
        ...panelOptions("side"),
        initialWidth: sideWidth(api),
        ...(talk === undefined ? {} : { position: { referenceGroup: talk.group, direction: "right" as const } }),
        title: latest.current.t(PANEL_KINDS.side.title),
        inactive: true,
      });
    if (!panel.group.api.isVisible) panel.group.api.setVisible(true);
    if (shown !== undefined) panel.api.setActive();
    // 中身が開いた直後にフォーカスを移せるよう、描き先をすぐにパネルへ付ける（Slot も同じ所へ付け直す）
    // 既にパネルの中（Slot の位置）にあれば動かさない。動かすと Slot の位置の外へ出て、Slot の箱の下にずれる
    const content = panel.view.content.element;
    if (!content.contains(hosts.side)) content.append(hosts.side);
  };
  // 初めの配置を置く。左ペインと補助パネルは、開いているときだけ置く。開いていたチャットのタブは閉じず、真ん中の組に並べ、URL の中身にフォーカスを置く
  dock.state.layout = (api) =>
    quietly(() => {
      const hadPage = api.getPanel("page") !== undefined;
      const open = chatTabs(api).map((panel) => ({ id: panel.id, title: titleNow(panel), params: panel.params ?? {} }));
      api.clear();
      lastTalk.current = null;
      for (const panel of initialLayout(latest.current.widths)) {
        if (panel.id === "page") api.addPanel({ ...panel, title: latest.current.pageTitle });
      }
      for (const tab of open) api.addPanel({ ...tab, component: "chat", minimumWidth: PANEL_KINDS.chat.minWidth, position: { referencePanel: "page" }, inactive: true });
      syncSession(api);
      if (dock.state.sideOpen) dock.state.showSide(api);
      const page = api.getPanel("page")!;
      page.api.setActive();
      // 設定を見ている間は、showUrl がページを外さない。前に無かったページは、並べる目印にしただけなので外す
      if (latest.current.focus === "settings" && !hadPage && open.length > 0) api.removePanel(page);
      showUrl(api);
    });

  const onReady = ({ api }: DockviewReadyEvent) => {
    const kept = keptLayout(storage);
    let restored = false;
    if (kept !== null) {
      try {
        quietly(() => api.fromJSON(kept));
        restored = api.panels.some((panel) => panel.api.component === "chat" || panel.api.component === "page");
      } catch {
        restored = false;
      }
    }
    if (restored) {
      quietly(() => {
        retitle(api);
        syncSession(api);
        if (dock.state.sideOpen) dock.state.showSide(api);
        else hideSide(api);
      });
      showUrl(api);
    } else dock.state.layout(api);
    dock.state.api = api;
    reportShown(api);
    api.onDidActivePanelChange(({ panel }) => {
      reportShown(api);
      followFocus(panel);
    });
    // タブをドラッグか「⋯」で動かしたら、プレビューのタブを固定する
    api.onDidMovePanel(({ panel }) => pinTab(panel));
    api.onDidLayoutChange(() => {
      reportShown(api);
      // 大きさを測る前（幅 0）の値は覚えない
      if (api.width > 0) keepLayout(storage, api.toJSON());
      // 人が境目で変えた左ペインだけの組の幅は、今の左ペインの幅（nd-side-pane）にも覚える。窓の大きさで縮んだ幅は覚えない
      const session = api.getPanel("session")?.group;
      if (sashMoved.current && session !== undefined && session.panels.length === 1 && session.api.isVisible && session.width > 0 && Math.round(session.width) !== latest.current.widths.session) {
        latest.current.onSessionWidth(Math.round(session.width));
      }
      if (root.current !== null) decorateSashes(root.current, latest.current.t("frame.panels.resize"));
    });
  };

  useEffect(() => {
    const api = dock.state.api;
    if (api !== null) quietly(() => syncSession(api));
  }, [sessionOpen]);
  // URL の中身が替わったら、そのチャットのタブか設定のパネルかページを開く（「戻る」で前の会話へ戻るときも同じ）。
  // 設定の中身が描かれる前に描き先をパネルへ付けるよう、描いた直後（中身の部品の後の兄弟より先）に合わせる
  const urlKey = session === null ? null : sessionPath(session);
  useLayoutEffect(() => {
    const api = dock.state.api;
    if (api === null) return;
    showUrl(api);
    reportShown(api);
  }, [urlKey, settingsOpen, focus]);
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
  // 種類ごとの閉じ方（左ペインを閉じる・URL から補助パネルを外す・チャットのタブを外す）へつなぐ。閉じられない種類（ページ）は閉じない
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
      <ChatTabsContext value={{ current: session, body: chatBody, nameOf }}>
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

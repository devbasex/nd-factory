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
import { createContext, type FunctionComponent, type MouseEvent as ReactMouseEvent, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import type { I18n } from "../../i18n/context.ts";
import { Icon } from "../../ui/button.tsx";
import { Menu, MenuGroup, MenuItem } from "../../ui/menu.tsx";
import { initialLayout, type InitialWidths, isPanelKind, PANEL_KINDS, type PanelKindId } from "../../ui/panels.ts";
import { keepLayout, keptLayout } from "./kept-layout.ts";
import { type DockState, hideSide, type PanelDock } from "./panel-dock.ts";
import { HostSlot, type PanelHosts } from "./panel-hosts.tsx";

// パネルの配置（docs/nd-factory/panel-layout.md）。1024 px 以上で、左ペイン・会話・補助パネルを Dockview のパネルに描き、
// ドラッグ・「⋯」の項目・キーボードで分ける・まとめる・大きさを変える・閉じる・最大化する（「動かし方」）。配置は端末に覚える（kept-layout.ts）

// 色は ui/ui.css の .nd-panels が今のトークンへ当てる。Dockview の持つテーマの色は使わない
const THEME: DockviewTheme = { name: "nd", className: "nd-panels" };

const storage = () => window.localStorage;

/** 矢印キー 1 回で境目を動かす幅（px）。今の分割線（ui/side-divider.tsx）と同じ */
const SASH_STEP = 16;

// 描き先と、描き先をパネルへ付けたことを知らせる口
const HostsContext = createContext<{ hosts: PanelHosts; placed: (kind: PanelKindId) => void } | null>(null);

function Slot({ api }: IDockviewPanelProps) {
  const { hosts, placed } = useContext(HostsContext)!;
  const kind = api.id as PanelKindId;
  return <HostSlot host={hosts[kind]} onPlaced={() => placed(kind)} />;
}

const COMPONENTS: Record<PanelKindId, FunctionComponent<IDockviewPanelProps>> = { session: Slot, chat: Slot, side: Slot, settings: Slot };

// パネルを閉じる操作。種類ごとに、今の閉じ方（左ペインを閉じる・補助パネルを閉じる）へつなぐ
const CloseContext = createContext<(kind: PanelKindId) => void>(() => {});

/**
 * タブ。閉じられない種類（会話）は「×」を出さない。「×」はポインターの操作だけのもので、タブ（role="tab"）の中にフォーカスできる部品を置かない。
 * キーボードでは、タブにフォーカスして Delete か、「⋯」の「このパネルを閉じる」で閉じる。中ボタンでも閉じる
 */
function Tab({ api }: IDockviewPanelHeaderProps) {
  const { t } = useI18n();
  const close = useContext(CloseContext);
  const [title, setTitle] = useState(api.title);
  useEffect(() => {
    setTitle(api.title);
    const changed = api.onDidTitleChange((event) => setTitle(event.title));
    return () => changed.dispose();
  }, [api]);
  const kind = api.id;
  const closable = isPanelKind(kind) && PANEL_KINDS[kind].closable;
  const onClose = (event: ReactMouseEvent) => {
    event.preventDefault();
    if (closable) close(kind);
  };
  return (
    <div className="dv-default-tab" data-layout-tab={kind} onAuxClick={(event) => event.button === 1 && onClose(event)} onDoubleClick={() => toggleMaximized(api.group)}>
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

const titleOf = (panel: IDockviewPanel, t: I18n["t"]) => (isPanelKind(panel.id) ? t(PANEL_KINDS[panel.id].title) : panel.id);

/** 組の名前。並んだタブの題をつなぐ */
const groupName = (panels: readonly IDockviewPanel[], t: I18n["t"]) => panels.map((panel) => titleOf(panel, t)).join("・");

/** 組の右上の「⋯」。分ける・移す・最大化する・閉じる・初めの配置に戻すを、キーボードからも選べるようにする */
function GroupActions({ activePanel, group, containerApi }: IDockviewHeaderActionsProps) {
  const { t } = useI18n();
  const close = useContext(CloseContext);
  const reset = useContext(ResetContext);
  if (activePanel === undefined) return null;
  const kind = activePanel.id;
  const others = containerApi.groups.filter((other) => other !== group && other.api.isVisible);
  const maximized = group.api.isMaximized();
  const title = titleOf(activePanel, t);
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
                {t("frame.panels.moveTo", { name: groupName(other.panels, t) })}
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
              <MenuItem icon="close" onSelect={() => (done(), close(kind))} data-control="close">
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
  // パネルを閉じる。左ペインは閉じた形にし、補助パネルは URL から外す
  onClose: (kind: PanelKindId) => void;
  // 左ペインの組の幅を境目で変えたときに呼ぶ。閉じて開き直したときと、初めの配置に戻したときに同じ幅で出す
  onSessionWidth: (width: number) => void;
  // 設定のパネルを開いているか。開いている間は会話の組のタブに置き、閉じている間は配置から外す
  settingsOpen: boolean;
  // 今の URL が指すパネル。変わったら、そのパネルのタブを選ぶ
  focus: "chat" | "settings";
  // 人が会話か設定のタブを選んだ
  onFocus: (kind: "chat" | "settings") => void;
  // 設定のパネルが見えているか（組で選んでいるタブか）が変わった
  onSettingsShown: (shown: boolean) => void;
  // 会話の描き先をパネルへ付けた後に 1 度呼ぶ。中身は文書に付いた描き先へ描き始め、描いた直後に大きさを測る部品が文書の外で測らないようにする
  onPlaced: () => void;
};

/** パネルの配置 */
export function PanelLayout({ hosts, dock, sessionOpen, widths, settingsOpen, focus, onFocus, onSettingsShown, onClose, onSessionWidth, onPlaced }: PanelLayoutProps) {
  const { t } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const latest = useRef({ sessionOpen, widths, settingsOpen, focus, onFocus, onSettingsShown, t, onPlaced, onSessionWidth });
  latest.current = { sessionOpen, widths, settingsOpen, focus, onFocus, onSettingsShown, t, onPlaced, onSessionWidth };
  // 設定のパネルが見えているかを、変わったときだけ知らせる
  const shownBefore = useRef<boolean | null>(null);
  const reportShown = (api: DockviewApi) => {
    const shown = api.getPanel("settings")?.api.isVisible ?? false;
    if (shownBefore.current === shown) return;
    shownBefore.current = shown;
    latest.current.onSettingsShown(shown);
  };
  // 配置を自分で変えている間か。その間に選ばれたタブは、人が選んだものとして URL へ伝えない
  const syncing = useRef(false);
  const placed = (kind: PanelKindId) => {
    if (kind === "chat") latest.current.onPlaced();
  };

  // パネルの題を、今の言語で付け直す
  const retitle = (api: DockviewApi) => {
    for (const panel of api.panels) panel.api.setTitle(titleOf(panel, latest.current.t));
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
    const panel =
      shown ??
      api.addPanel({ ...panelOptions("side"), initialWidth: sideWidth(api), position: { referencePanel: "chat", direction: "right" }, title: latest.current.t(PANEL_KINDS.side.title), inactive: true });
    if (!panel.group.api.isVisible) panel.group.api.setVisible(true);
    if (shown !== undefined) panel.api.setActive();
    // 中身が開いた直後にフォーカスを移せるよう、描き先をすぐにパネルへ付ける（Slot も同じ所へ付け直す）
    // 既にパネルの中（Slot の位置）にあれば動かさない。動かすと Slot の位置の外へ出て、Slot の箱の下にずれる
    const content = panel.view.content.element;
    if (!content.contains(hosts.side)) content.append(hosts.side);
  };
  // 設定のパネルを、開閉に合わせて出し入れする。足すときは会話の組のタブにする（panel-layout.md の「設定のパネル」）
  const syncSettings = (api: DockviewApi) => {
    const panel = api.getPanel("settings");
    if (!latest.current.settingsOpen) {
      if (panel !== undefined) api.removePanel(panel);
      return;
    }
    const shown =
      panel ??
      api.addPanel({ id: "settings", component: "settings", minimumWidth: PANEL_KINDS.settings.minWidth, position: { referencePanel: "chat", direction: "within" }, title: latest.current.t(PANEL_KINDS.settings.title), inactive: true });
    // 中身が描く前に文書へ付くよう、描き先をすぐにパネルへ付ける（補助パネルと同じ）
    const content = shown.view.content.element;
    if (!content.contains(hosts.settings)) content.append(hosts.settings);
  };
  // 今の URL が指すパネルのタブを選ぶ
  const syncFocus = (api: DockviewApi) => {
    const panel = api.getPanel(latest.current.focus);
    if (panel !== undefined && !panel.api.isActive) panel.api.setActive();
  };
  const quietly = (change: () => void) => {
    const before = syncing.current;
    syncing.current = true;
    try {
      change();
    } finally {
      syncing.current = before;
    }
  };
  // 初めの配置を置く。左ペインと補助パネルは、開いているときだけ置く
  dock.state.layout = (api) => quietly(() => layout(api));
  const layout = (api: DockviewApi) => {
    api.clear();
    for (const panel of initialLayout(latest.current.widths)) {
      if (panel.id === "chat") api.addPanel({ ...panel, title: latest.current.t(PANEL_KINDS.chat.title) });
    }
    syncSession(api);
    if (dock.state.sideOpen) dock.state.showSide(api);
    syncSettings(api);
    api.getPanel("chat")?.api.setActive();
    syncFocus(api);
  };

  const onReady = ({ api }: DockviewReadyEvent) => quietly(() => ready(api));
  const ready = (api: DockviewApi) => {
    const kept = keptLayout(storage);
    let restored = false;
    if (kept !== null) {
      try {
        api.fromJSON(kept);
        restored = api.getPanel("chat") !== undefined;
      } catch {
        restored = false;
      }
    }
    if (restored) {
      retitle(api);
      syncSession(api);
      if (dock.state.sideOpen) dock.state.showSide(api);
      else hideSide(api);
      syncSettings(api);
      syncFocus(api);
    } else dock.state.layout(api);
    dock.state.api = api;
    reportShown(api);
    // 人が会話か設定のタブを選んだら、URL をそのパネルの中身へ移す
    api.onDidActivePanelChange(({ panel }) => {
      reportShown(api);
      const kind = panel?.id;
      if (syncing.current || (kind !== "chat" && kind !== "settings")) return;
      if (kind !== latest.current.focus) latest.current.onFocus(kind);
    });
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
    if (api !== null) syncSession(api);
  }, [sessionOpen]);
  // 設定の中身が描かれる前に描き先をパネルへ付けるよう、描いた直後（中身の部品の後の兄弟より先）に合わせる
  useLayoutEffect(() => {
    const api = dock.state.api;
    if (api === null) return;
    quietly(() => (syncSettings(api), syncFocus(api)));
    reportShown(api);
  }, [settingsOpen, focus]);
  useEffect(() => {
    const api = dock.state.api;
    if (api === null) return;
    retitle(api);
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
  // 種類ごとの閉じ方（左ペインを閉じる・URL から補助パネルを外す）へつなぐ。閉じられない種類（会話）は閉じない
  const closing = useRef(onClose);
  closing.current = onClose;
  useEffect(() => {
    const element = root.current;
    if (element === null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.key !== "Delete" && event.key !== "Backspace") || !(event.target instanceof HTMLElement) || !event.target.classList.contains("dv-tab")) return;
      event.preventDefault();
      event.stopPropagation();
      const kind = event.target.querySelector<HTMLElement>("[data-layout-tab]")?.dataset["layoutTab"];
      if (kind !== undefined && isPanelKind(kind) && PANEL_KINDS[kind].closable) closing.current(kind);
    };
    element.addEventListener("keydown", onKeyDown, { capture: true });
    return () => element.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);

  return (
    <HostsContext value={{ hosts, placed }}>
      <CloseContext value={onClose}>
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
    </HostsContext>
  );
}

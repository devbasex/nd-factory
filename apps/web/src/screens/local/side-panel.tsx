import { type KeyboardEvent, type ReactNode, type RefObject, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n/context.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { routePath } from "../../routes/route-table.ts";
import { talkDocks } from "../frame/dock-places.ts";
import { DockPanelsContext } from "../frame/panel-hosts.tsx";
import { Loading } from "../../ui/loading.tsx";
import { BackLink, usePlace } from "../shared/place.tsx";
import type { DockPanelId } from "../../ui/panels.ts";

// 会話から開くパネルの枠（docs/nd-factory/detail/web-panels.md の「会話から開くパネル」）。承認資料・判断資料・検証依頼の中身は approval-panel.tsx、
// セッションのエディターの中身は editor-panel.tsx にある

const KINDS = ["queue", "scenarios", "run", "test", "talk", "approval", "question", "verification", "editor", "terminal"] as const;
export type PanelKind = (typeof KINDS)[number];
/** 依頼の資料を出すパネル */
export type MaterialPanel = Extract<PanelKind, "approval" | "question" | "verification">;
const isMaterial = (kind: PanelKind): kind is MaterialPanel => kind === "approval" || kind === "question" || kind === "verification";

// パネルを決める URL の値。種類と、中身を指す値（web-routes.md の「作り直した後のルート」）。tab と ev は判断資料のタブと根拠、
// talk は実行の会話の ID（#1458）、item は受け入れテストの行の ID（#2718。リポジトリは repo に `owner/name` で入れる）
const PARAMS = ["panel", "repo", "item", "issue", "name", "id", "talk", "notice", "tab", "ev"];

/** 依頼の区分が開くパネル。`ndf ask` の質問は判断資料、検証依頼は検証依頼の手順、ほかは承認資料 */
export const panelOfGate = (gate: string): MaterialPanel => (gate === "ask" ? "question" : gate === "verify" ? "verification" : "approval");

/** URL の後ろの値が開くパネル。無いか、知らない種類なら null */
export function panelOf(search: string): PanelKind | null {
  const value = new URLSearchParams(search).get("panel");
  return KINDS.find((kind) => kind === value) ?? null;
}

/** パネルの値だけを外した URL の後ろの値。閉じるときと、ほかの会話へ移るときに使う */
export function withoutPanel(search: string): string {
  const params = new URLSearchParams(search);
  for (const name of PARAMS) params.delete(name);
  return params.size === 0 ? "" : `?${params}`;
}

/** パネルを開く URL の後ろの値。前のパネルの値は残さない */
export function withPanel(search: string, values: { panel: PanelKind } & Readonly<Record<string, string>>): string {
  const params = new URLSearchParams(withoutPanel(search));
  for (const [name, value] of Object.entries(values)) params.set(name, value);
  return `?${params}`;
}

// 中身を指す値。タブと根拠（tab・ev）と通知（notice）は、同じ中身の中の見え方なので比べない
const TARGET_PARAMS = ["panel", "repo", "item", "issue", "name", "id", "talk"];

/**
 * 2 つの URL の後ろの値が、進捗のほかの同じ中身（実行の詳細か資料）を指すか。進捗の行のうち、隣のタブで開いている中身の行に印を付けるのに使う。
 * どちらかが進捗か、パネルを指さなければ偽
 */
export function samePanel(a: string, b: string): boolean {
  const kind = panelOf(a);
  if (kind === null || kind === "queue" || kind !== panelOf(b)) return false;
  const [x, y] = [new URLSearchParams(a), new URLSearchParams(b)];
  return TARGET_PARAMS.every((name) => x.get(name) === y.get(name));
}

/** パネルの URL の値の、実行の詳細を指す値。name は進捗の行の名前（Issue なら `#番号`） */
export function runTarget(search: string): { repo: string | null; name: string | null } {
  const params = new URLSearchParams(search);
  const issue = params.get("issue");
  return { repo: params.get("repo"), name: issue === null ? params.get("name") : `#${issue}` };
}

/** パネルの URL の値の、受け入れテストを指す値。repo は `owner/name`、id は行の ID */
export function testTarget(search: string): { repo: string | null; id: string | null } {
  const params = new URLSearchParams(search);
  return { repo: params.get("repo"), id: params.get("item") };
}

/** 実行の会話の URL の後ろの値から、その実行の詳細を開く値。実行の詳細の値はそのまま返し、どの実行のものでもない会話では空 */
export function runSearchOf(search: string): string {
  if (panelOf(search) !== "talk") return search;
  const params = new URLSearchParams(search);
  const [repo, issue] = [params.get("repo"), params.get("issue")];
  return issue === null ? "" : withPanel("", { panel: "run", ...(repo === null ? {} : { repo }), issue });
}

/** 前に見ていたパネルをもう一度開く URL の後ろの値。seen は、そのときの URL の後ろの値 */
export function withSeenPanel(search: string, seen: string): string {
  const from = new URLSearchParams(seen);
  const values = Object.fromEntries(PARAMS.flatMap((name) => (from.has(name) ? [[name, from.get(name)!]] : [])));
  return withPanel(search, { ...values, panel: panelOf(seen) ?? "queue" });
}

const PANEL_ID = "side-panel";

const PanelIcon = () => (
  <Icon>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4z" />
  </Icon>
);

/** 会話から開くパネルを開くボタン。名前は、パネルの配置で描く幅のボタン（ProgressOpen）と同じ「進捗」で、最後に見ていた中身があればそれを開く。パネルの配置で描かない幅で、会話の見出しに置く。開いている間は会話ごと隠れるので、見えるのは閉じている間だけ */
export function PanelToggle({ open }: { open: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="nd-panel-toggle"
      aria-label={t("local.panel.queue")}
      aria-expanded={false}
      title={t("frame.panels.progress.open")}
      onClick={open}
      data-part="panel-toggle"
    >
      <PanelIcon />
    </button>
  );
}

/** 進捗のパネルを開くか、開いていればフォーカスを移すボタン。パネルの配置で描く幅で、会話の見出しに置く */
export function ProgressOpen({ open }: { open: () => void }) {
  const { t } = useI18n();
  return (
    <button type="button" className="nd-panel-toggle" aria-label={t("local.panel.queue")} title={t("frame.panels.progress.open")} onClick={open} data-part="panel-toggle">
      <PanelIcon />
    </button>
  );
}

/** 見出しのタブ。kind はタブの中身、search は選んだときに移る URL の後ろの値 */
export type PanelTab = { kind: PanelKind; search: string };

/**
 * 見出しに並べるタブ。進捗はいつも、シナリオは出す会話（scenarios が真）で出し、進捗のほかに開いている中身（content は、それを開いた URL の後ろの値）があれば隣に出す。
 * 資料のタブは開いていた値を保つので、進捗から同じ資料へ戻れる
 */
export function panelTabs(search: string, content: string, scenarios = false): PanelTab[] {
  const kind = panelOf(content);
  const fixed: PanelTab[] = (scenarios ? (["queue", "scenarios"] as const) : (["queue"] as const)).map((panel) => ({ kind: panel, search: withPanel(search, { panel }) }));
  return kind === null || kind === "queue" || kind === "scenarios" ? fixed : [...fixed, { kind, search: withSeenPanel(search, content) }];
}

/** 読んでいる途中の会話を指すパネルに出す、読み込み中の表示。パネルの配置で描く幅だけで出す */
export function DockLoading() {
  const dock = useContext(DockPanelsContext);
  const { pathname } = usePlace();
  if (dock === null) return null;
  return talkDocks(dock.places).map(({ id, place }) => (place.pathname === pathname ? createPortal(<Loading />, dock.hosts.dock(id), id) : null));
}

/** 進捗のパネルの上に出す、どのセッションの進捗かと、固定の切り替え */
export function ProgressPin({ name }: { name: string }) {
  const { t } = useI18n();
  const dock = useContext(DockPanelsContext);
  if (dock === null) return null;
  const { pinned } = dock.places;
  return (
    <p className="nd-progress-pin">
      <span data-part="progress-of">{t(pinned ? "frame.panels.progress.pinned" : "frame.panels.progress.following", { name })}</span>
      <Button onClick={dock.togglePin} aria-pressed={pinned} data-part="progress-pin">
        {t("frame.panels.progress.pin")}
      </Button>
    </p>
  );
}

/** 見出しのタブの並び。id は描いているパネルの要素の ID */
function PanelTabs({ id, kind, tabs, onTab }: { id: string; kind: PanelKind; tabs: readonly PanelTab[]; onTab: (search: string) => void }) {
  const { t } = useI18n();
  const selected = tabs.findIndex((tab) => tab.kind === kind);
  // 左右の矢印・Home・End で、隣と端のタブへ移る（WAI-ARIA の tabs の型）
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = tabs.length - 1;
    const to = { ArrowLeft: selected <= 0 ? last : selected - 1, ArrowRight: selected >= last ? 0 : selected + 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    if (to !== selected) onTab(tabs[to]!.search);
  };
  return (
    <div className="nd-panel-tabs" role="tablist" aria-label={t("local.panel.tabs")} onKeyDown={onKeyDown}>
      {tabs.map((tab) => (
        <button
          key={tab.kind}
          type="button"
          role="tab"
          id={`${id}-tab-${tab.kind}`}
          aria-selected={tab.kind === kind}
          aria-controls={tab.kind === kind ? `${id}-body` : undefined}
          tabIndex={tab.kind === kind ? 0 : -1}
          onClick={() => {
            if (tab.kind !== kind) onTab(tab.search);
          }}
          data-panel-tab={tab.kind}
        >
          {t(`local.panel.${tab.kind}`)}
        </button>
      ))}
    </div>
  );
}

/** 中身の欄を、選んでいるタブと結ぶ属性。タブに無い種類なら結ばない */
const tabPanelProps = (id: string, kind: PanelKind, tabs: readonly PanelTab[]) => ({ role: "tabpanel", "aria-labelledby": tabs.some((tab) => tab.kind === kind) ? `${id}-tab-${kind}` : undefined });

/** パネルを開いたときのフォーカスの移し先。返す ref をパネルの要素に付ける。stay と tabFocus の意味は SidePanel と同じ */
function usePanelFocus(stay: boolean, tabFocus: boolean): RefObject<HTMLElement | null> {
  const panel = useRef<HTMLElement>(null);
  // 開いたままのパネルへ、見出しのボタンで移ってきたとき（履歴の状態の focus）は、もう一度フォーカスを移す
  const place = usePlace();
  const refocus = (place.state as { focus?: unknown } | null)?.focus === true ? place.key : "";
  const moves = useRef(!stay);
  const toTab = useRef(tabFocus);
  // 開いた所。会話を覆う幅では、開いたボタンが隠れてフォーカスを失うので、描かれる前に覚える
  const openerRef = useRef<Element | null>(null);
  useLayoutEffect(() => {
    openerRef.current = document.activeElement;
  }, [refocus]);
  // 開いたら中へ、閉じたら開いた所へフォーカスを移す。会話は動かさない。初めから開いたときは、入力の途中かもしれないので移さない。
  // パネルの外にあるフォーカスは、閉じても動かさない
  useEffect(() => {
    const opener = openerRef.current;
    if (toTab.current) panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    else if (moves.current) panel.current?.focus({ preventScroll: true });
    return () => {
      if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, [refocus]);
  return panel;
}

/**
 * 会話から開くパネル。会話を覆って全面に出す。dock を渡すと、会話を覆わず、パネルの配置（640 px 以上）のそのパネルの描き先へ描く。
 * stay は、開いてもフォーカスを移さないか。tabFocus は、見出しのタブで移ってきたか。そのときは、選んでいるタブへフォーカスを置く
 */
export function SidePanel({
  kind,
  stay,
  tabFocus = false,
  tabs,
  onTab,
  onClose,
  goesBack = false,
  dock = null,
  heading = null,
  title = null,
  children,
}: {
  kind: PanelKind;
  stay: boolean;
  tabFocus?: boolean;
  tabs: readonly PanelTab[];
  onTab: (search: string) => void;
  onClose: () => void;
  // 閉じると、開く前にいたページへ戻るか。ボタンの名前を「戻る」にする
  goesBack?: boolean;
  // 描くパネル。パネルの配置で描く幅だけ渡す
  dock?: DockPanelId | null;
  // 見出しの上に出す行（進捗のパネルの、どのセッションか）
  heading?: ReactNode;
  // 見出しのタブの代わりに出す題（エディターの、開いているファイルを替える題）。あれば「戻る」を先に置く
  title?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const hosts = useContext(DockPanelsContext)?.hosts;
  const host = dock === null ? undefined : hosts?.dock(dock);
  const id = dock === null ? PANEL_ID : `${PANEL_ID}-${dock}`;
  const panel = usePanelFocus(stay, tabFocus);
  const tabbed = title === null && (dock === null || tabs.length > 1);
  const back = dock === null ? <Button onClick={onClose}>{t(goesBack || title !== null ? "common.back" : "common.close")}</Button> : null;
  const content = (
    <aside ref={panel} id={id} tabIndex={-1} className="nd-panel" aria-label={t(`local.panel.${kind}`)} data-panel={kind}>
      {heading}
      <header className="nd-panel-head" hidden={!tabbed && title === null}>
        {title === null ? null : back}
        {/* 通知やリンクから資料を直に開いても、承認待ちの一覧へ行けるようにする（640 px 未満だけ。パネルの配置では一覧がサイドバーにある） */}
        {dock === null && isMaterial(kind) ? <BackLink to={routePath("R16")} text={t("screens.approvals.detail.backShort")} label={t("screens.approvals.detail.back")} /> : null}
        {title}
        {/* パネルの配置では、パネルの種類はパネルのタブが出すので、行き来する中身があるときだけ出す */}
        {tabbed ? <PanelTabs id={id} kind={kind} tabs={tabs} onTab={onTab} /> : null}
        {/* パネルの配置では、パネルのタブで閉じる */}
        {title === null ? back : null}
      </header>
      <div className="nd-panel-body" id={`${id}-body`} {...(tabbed ? tabPanelProps(id, kind, tabs) : {})}>
        {children}
      </div>
    </aside>
  );
  return host === undefined ? content : createPortal(content, host);
}

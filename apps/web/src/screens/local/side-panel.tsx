import { type KeyboardEvent, type ReactNode, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../../i18n/context.ts";
import { Button, Icon } from "../../ui/button.tsx";
import { SidePanelHostContext } from "../frame/panel-hosts.tsx";
import { PaneDivider } from "../../ui/side-divider.tsx";
import type { PanelWidth } from "./panel-width.ts";

// 補助パネルの枠（docs/nd-factory/detail/web-screens.md の「補助パネル」）。承認資料・判断資料・検証依頼の中身は approval-panel.tsx、
// セッションのエディターの中身は editor-panel.tsx にある

const KINDS = ["queue", "run", "talk", "approval", "question", "verification", "editor"] as const;
export type PanelKind = (typeof KINDS)[number];
/** 依頼の資料を出すパネル */
export type MaterialPanel = Extract<PanelKind, "approval" | "question" | "verification">;

// パネルを決める URL の値。種類と、中身を指す値（web-routes.md の「作り直した後のルート」）。tab と ev は判断資料のタブと根拠、wide はエディターを広げた形、
// talk は実行の会話の ID（#1458）
const PARAMS = ["panel", "repo", "issue", "name", "id", "talk", "notice", "tab", "ev", "wide"];

/** エディターを広げた形（`&wide=1`）か */
export const isWide = (search: string): boolean => panelOf(search) === "editor" && new URLSearchParams(search).get("wide") === "1";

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
const TARGET_PARAMS = ["panel", "repo", "issue", "name", "id", "talk"];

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

/** 前に見ていたパネルをもう一度開く URL の後ろの値。seen は、そのときの URL の後ろの値 */
export function withSeenPanel(search: string, seen: string): string {
  const from = new URLSearchParams(seen);
  const values = Object.fromEntries(PARAMS.flatMap((name) => (from.has(name) ? [[name, from.get(name)!]] : [])));
  return withPanel(search, { ...values, panel: panelOf(seen) ?? "queue" });
}

const PANEL_ID = "side-panel";

/** 補助パネルを開閉するボタン。絵は左ペインのボタンを左右に返したもので、開いている間は右の欄を塗る */
export function PanelToggle({ open, toggle }: { open: boolean; toggle: () => void }) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className="nd-panel-toggle"
      aria-label={t("local.sidePanel.name")}
      aria-expanded={open}
      aria-controls={open ? PANEL_ID : undefined}
      title={t(open ? "local.sidePanel.close" : "local.sidePanel.open")}
      onClick={toggle}
      data-part="panel-toggle"
    >
      <Icon>
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4z" />
      </Icon>
    </button>
  );
}

/** 見出しのタブ。kind はタブの中身、search は選んだときに移る URL の後ろの値 */
export type PanelTab = { kind: PanelKind; search: string };

/**
 * 見出しに並べるタブ。進捗はいつも出し、進捗のほかに開いている中身（content は、それを開いた URL の後ろの値）があれば隣に出す。
 * 資料のタブは開いていた値を保つので、進捗から同じ資料へ戻れる
 */
export function panelTabs(search: string, content: string): PanelTab[] {
  const kind = panelOf(content);
  const queue: PanelTab = { kind: "queue", search: withPanel(search, { panel: "queue" }) };
  return kind === null || kind === "queue" ? [queue] : [queue, { kind, search: withSeenPanel(search, content) }];
}

/**
 * 会話の横の欄。狭い幅では、会話を覆って全面に出す（形は CSS だけで変える）。パネルの配置で描く幅（1024 px 以上）では、補助パネルのパネルの描き先へ描く。stay は、開いてもフォーカスを移さないか。
 * tabFocus は、見出しのタブで移ってきたか。そのときは、選んでいるタブへフォーカスを置く
 */
export function SidePanel({
  kind,
  stay,
  tabFocus = false,
  width,
  tabs,
  onTab,
  onClose,
  wide = false,
  actions = null,
  children,
}: {
  kind: PanelKind;
  stay: boolean;
  tabFocus?: boolean;
  width: PanelWidth;
  tabs: readonly PanelTab[];
  onTab: (search: string) => void;
  onClose: () => void;
  // エディターを広げた形。会話を隠して、画面の幅いっぱいに出す
  wide?: boolean;
  // 見出しに置く、種類ごとのボタン（エディターの「広げる」「戻す」）
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const slot = useContext(SidePanelHostContext);
  const panel = useRef<HTMLElement>(null);
  const closing = useRef(onClose);
  closing.current = onClose;
  // パネルの配置で描く幅では、開いている間だけ配置に補助パネルを出す。中のフォーカスを移す前（useEffect の前）に出す
  useLayoutEffect(() => slot?.open(() => closing.current()), [slot]);
  // エディターを広げた形（&wide=1）は、パネルの配置では補助パネルの組を最大化する
  useLayoutEffect(() => slot?.wide(wide), [slot, wide]);
  const moves = useRef(!stay);
  const toTab = useRef(tabFocus);
  // 開いたら中へ、閉じたら開いた所へフォーカスを移す。会話は動かさない。初めから開いたときは、入力の途中かもしれないので移さない。
  // 開閉のボタンで閉じたときのように、パネルの外にあるフォーカスは、閉じても動かさない
  useEffect(() => {
    const opener = document.activeElement;
    if (toTab.current) panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    else if (moves.current) panel.current?.focus({ preventScroll: true });
    return () => {
      if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  const selected = tabs.findIndex((tab) => tab.kind === kind);
  // 左右の矢印・Home・End で、隣と端のタブへ移る（WAI-ARIA の tabs の型）
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const last = tabs.length - 1;
    const to = { ArrowLeft: selected <= 0 ? last : selected - 1, ArrowRight: selected >= last ? 0 : selected + 1, Home: 0, End: last }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    if (to !== selected) onTab(tabs[to]!.search);
  };
  const content = (
    <>
      {/* パネルの配置では、幅は配置の境目で変える */}
      {slot === null ? <PaneDivider {...width} controls={PANEL_ID} labelKey="local.sidePanel.resize" widthVar="--nd-panel-width" /> : null}
      <aside ref={panel} id={PANEL_ID} tabIndex={-1} className="nd-panel" aria-label={t(`local.panel.${kind}`)} data-panel={kind} data-wide={wide}>
        <header className="nd-panel-head">
          <div className="nd-panel-tabs" role="tablist" aria-label={t("local.sidePanel.name")} onKeyDown={onKeyDown}>
            {tabs.map((tab) => (
              <button
                key={tab.kind}
                type="button"
                role="tab"
                id={`${PANEL_ID}-tab-${tab.kind}`}
                aria-selected={tab.kind === kind}
                aria-controls={tab.kind === kind ? `${PANEL_ID}-body` : undefined}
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
          {actions}
          {/* 会話の横に並ぶ幅では、見出しの開閉のボタンだけにする（ui.css が隠す） */}
          <Button onClick={onClose}>{t("common.close")}</Button>
        </header>
        <div className="nd-panel-body" id={`${PANEL_ID}-body`} role="tabpanel" aria-labelledby={selected < 0 ? undefined : `${PANEL_ID}-tab-${kind}`}>
          {children}
        </div>
      </aside>
    </>
  );
  return slot === null ? content : createPortal(content, slot.host);
}

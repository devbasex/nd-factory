import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { SideDivider } from "../../ui/side-divider.tsx";
import type { PanelWidth } from "./panel-width.ts";

// 補助パネルの枠（docs/nd-factory/detail/web-screens.md の「補助パネル」）。承認資料と判断資料の中身は approval-panel.tsx にある

const KINDS = ["queue", "run", "approval", "question"] as const;
export type PanelKind = (typeof KINDS)[number];

// パネルを決める URL の値。種類と、中身を指す値（web-routes.md の「作り直した後のルート」）。tab と ev は判断資料のタブと根拠
const PARAMS = ["panel", "repo", "issue", "name", "id", "notice", "tab", "ev"];

/** 依頼の区分が開くパネル。`ndf ask` の質問は判断資料、ほかは承認資料 */
export const panelOfGate = (gate: string): PanelKind => (gate === "ask" ? "question" : "approval");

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
      <svg className="nd-icon" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M15 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4z" />
      </svg>
    </button>
  );
}

// 補助パネルの左端の分割線。幅は ui.css の --nd-panel-width へ渡し、会話を描き直さない。下限と上限と、描いた幅は CSS が決めたものを測る
function PanelDivider({ saved, save }: PanelWidth) {
  const [dragging, setDragging] = useState<number | null>(null);
  const [drawn, setDrawn] = useState({ width: 0, min: 0, max: 0 });
  const width = dragging ?? saved;
  useLayoutEffect(() => {
    const { style } = document.documentElement;
    if (width !== null) style.setProperty("--nd-panel-width", `${width}px`);
    return () => void style.removeProperty("--nd-panel-width");
  }, [width]);
  useLayoutEffect(() => {
    const panel = document.getElementById(PANEL_ID)!;
    const measure = () => {
      const { minWidth, maxWidth } = getComputedStyle(panel);
      const now = Math.round(panel.getBoundingClientRect().width);
      setDrawn({ width: now, min: Number.parseFloat(minWidth) || now, max: Math.floor(Number.parseFloat(maxWidth)) || now });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // 上限は画面と左ペインの幅で変わる。どちらが変わっても、会話の欄かパネルの幅が変わる
    const observer = new ResizeObserver(measure);
    for (const element of [panel, panel.parentElement!]) observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <SideDivider side="right" labelKey="local.sidePanel.resize" controls={PANEL_ID} width={drawn.width} range={drawn} onDrag={setDragging} onWidth={save} onReset={() => save(null)} />;
}

/** 会話の横の欄。狭い幅では、会話を覆って全面に出す（形は CSS だけで変える）。stay は、開いてもフォーカスを移さないか */
export function SidePanel({ kind, stay, width, onClose, children }: { kind: PanelKind; stay: boolean; width: PanelWidth; onClose: () => void; children: ReactNode }) {
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null);
  const moves = useRef(!stay);
  // 開いたら中へ、閉じたら開いた所へフォーカスを移す。会話は動かさない。初めから開いたときは、入力の途中かもしれないので移さない。
  // 開閉のボタンで閉じたときのように、パネルの外にあるフォーカスは、閉じても動かさない
  useEffect(() => {
    const opener = document.activeElement;
    if (moves.current) panel.current?.focus({ preventScroll: true });
    return () => {
      if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <>
      <PanelDivider {...width} />
      <aside ref={panel} id={PANEL_ID} tabIndex={-1} className="nd-panel" aria-label={t(`local.panel.${kind}`)} data-panel={kind}>
        <header className="nd-panel-head">
          <h2>{t(`local.panel.${kind}`)}</h2>
          {/* 会話の横に並ぶ幅では、見出しの開閉のボタンだけにする（ui.css が隠す） */}
          <Button onClick={onClose}>{t("common.close")}</Button>
        </header>
        <div className="nd-panel-body">{children}</div>
      </aside>
    </>
  );
}

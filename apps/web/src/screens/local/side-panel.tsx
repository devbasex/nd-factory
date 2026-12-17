import { type ReactNode, useEffect, useRef } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";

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

/** 会話の横の欄。狭い幅では、会話を覆って全面に出す（形は CSS だけで変える）。auto は、人が開いたのでなく初めから開いたか */
export function SidePanel({ kind, auto, onClose, children }: { kind: PanelKind; auto: boolean; onClose: () => void; children: ReactNode }) {
  const { t } = useI18n();
  const panel = useRef<HTMLElement>(null);
  const openedByPerson = useRef(!auto);
  // 開いたら中へ、閉じたら開いた所へフォーカスを移す。会話は動かさない。初めから開いたときは、入力の途中かもしれないので移さない
  useEffect(() => {
    const opener = document.activeElement;
    if (openedByPerson.current) panel.current?.focus({ preventScroll: true });
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <aside ref={panel} tabIndex={-1} className="nd-panel" aria-label={t(`local.panel.${kind}`)} data-panel={kind}>
      <header className="nd-panel-head">
        <h2>{t(`local.panel.${kind}`)}</h2>
        <Button onClick={onClose}>{t("common.close")}</Button>
      </header>
      <div className="nd-panel-body">{children}</div>
    </aside>
  );
}

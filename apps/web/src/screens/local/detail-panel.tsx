import { type ReactNode, useContext, useEffect, useRef } from "react";
import { useI18n } from "../../i18n/context.ts";
import { PageTitleContext } from "../../ui/top-bar.tsx";
import { isByFocus } from "../frame/dock-places.ts";
import { usePlace } from "../shared/place.tsx";
import type { PanelKind } from "./side-panel.tsx";

/**
 * 会話のタブから離して枠が描く詳細（実行の詳細・受け入れテストの詳細）の外側。title は中身の題で、分からなければ null。session はセッションの名前。
 * どちらも、読み上げの名前と、上の 1 行に出す
 */
export function DetailPanel({ kind, title, session, children }: { kind: Extract<PanelKind, "run" | "talk" | "test">; title: string | null; session: string | null; children: ReactNode }) {
  const { t } = useI18n();
  const place = usePlace();
  // 行かリンクから開いたら、同じ行をもう一度押したときも、パネルへフォーカスを移す。タブを選んだだけのときと、配置を開き直したときは移さない
  const panel = useRef<HTMLElement>(null);
  const stays = isByFocus(place) || (place.state as { stay?: unknown } | null)?.stay === true;
  useEffect(() => {
    if (!stays) panel.current?.focus({ preventScroll: true });
  }, [place.key, kind]);

  const Title = useContext(PageTitleContext) ? "h1" : "h2";
  const label = t(`local.panel.${kind}`);
  return (
    <aside ref={panel} tabIndex={-1} className="nd-panel" aria-label={title === null ? label : t("frame.panels.run.name", { kind: label, name: title })} data-panel={kind}>
      <Title className="nd-visually-hidden">{label}</Title>
      {session === null ? null : (
        <p className="nd-progress-pin">
          <span data-part="run-session">{t("frame.panels.run.session", { name: session })}</span>
        </p>
      )}
      <div className="nd-panel-body">{children}</div>
    </aside>
  );
}

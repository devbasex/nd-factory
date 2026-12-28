import { type ReactNode, useContext, useMemo } from "react";
import { createI18n, I18nContext, useI18n } from "../i18n/context.ts";
import { GuideModeContext } from "./settings-context.ts";

/** 進め方とトグル guide.beginner_mode を合わせて、中のページの文を決める（docs/nd-factory/beginner-mode.md の「フィーチャートグル」）。Off なら、値が残っていても通常モード */
export function GuideWording({ on, children }: { on: boolean; children: ReactNode }) {
  const base = useI18n();
  const { mode } = useContext(GuideModeContext);
  const guideMode = on ? mode : "standard";
  const i18n = useMemo(() => (guideMode === base.guideMode ? base : createI18n(base.locale, base.timeZone, base.now, guideMode)), [base, guideMode]);
  return <I18nContext value={i18n}>{children}</I18nContext>;
}

import { useCallback, useEffect, useMemo, useState } from "react";
import { createI18n, type I18n, I18nContext } from "../i18n/context.ts";
import { ConversationLanguageContext } from "../i18n/conversation-language.ts";
import type { DisplaySettings } from "../screens/me.tsx";
import { showTheme } from "../ui/color-theme.ts";
import { useKeptScroll } from "../sw/kept-scroll.ts";
import type { BootState } from "./boot.ts";
import type { AppDeps } from "./app-deps.ts";
import { Content } from "./boot-screen.tsx";
import { StaleContext } from "./frame-banner.tsx";
import { GuideModeContext, SettingsContext } from "./settings-context.ts";

/** @internal */
export { frameStateOf, useFrameData } from "./frame-data.ts";
/** @internal */
export { SCREENS } from "./screens.ts";
/** @internal */
export { unlinkCurrentOf } from "./signout-screens.tsx";
export type { AppDeps } from "./app-deps.ts";

// フロントの最も外側。言語・時刻帯・配色テーマと、新しい版への切り替えの知らせだけを持つ。起動の状態ごとのページは boot-screen.tsx が描く

// フロントの言語と時刻帯は、アカウントの設定を先にし、無ければブラウザーの値にする（web-foundation.md の「国際化」）。
// ブラウザーが知らない時刻帯の名前は使わない
function withSettings(base: I18n, locale: DisplaySettings["locale"] | undefined, timeZone: string | undefined): I18n {
  const known = (zone: string) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  };
  return createI18n(locale ?? base.locale, timeZone !== undefined && known(timeZone) ? timeZone : base.timeZone, base.now);
}

export function App({ deps, state }: { deps: AppDeps; state: BootState }) {
  const [i18n, setI18n] = useState(() => {
    // ダミーの利用者は見本の値なので、起動の時点ではブラウザーの言語と時刻帯のままにする
    if (deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok") return deps.i18n;
    return withSettings(deps.i18n, state.self.user.locale, state.self.user.time_zone);
  });
  // アカウントの設定の言語が決まったら端末に残す（起動で読んだ設定と、R14 で保存した設定）。ブラウザーの言語は残さない
  const ownLocale = deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok" ? undefined : state.self.user.locale;
  const { saveLocale } = deps;
  useEffect(() => {
    if (ownLocale !== undefined) saveLocale?.(ownLocale);
  }, [ownLocale, saveLocale]);
  // 対話の言語は音声入力の認識に使う。ダミーの利用者と読めていないときは、表示の言語にする
  const [conversationLanguage, setConversationLanguage] = useState(() =>
    deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok" ? null : (state.self.user.conversation_language ?? null),
  );
  // 進め方。ダミーの利用者と読めていないときは通常モード。トグルと合わせて文に効かせるのは GuideWording
  const [guideMode, setGuideMode] = useState(() => (deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok" ? undefined : state.self.user.guide_mode) ?? "standard");
  const guide = useMemo(() => ({ mode: guideMode, show: setGuideMode }), [guideMode]);
  const apply = useCallback(
    ({ locale, timeZone, conversationLanguage: language }: DisplaySettings) => {
      saveLocale?.(locale);
      setI18n((now) => withSettings(now, locale, timeZone));
      if (language !== undefined) setConversationLanguage(language);
    },
    [saveLocale],
  );
  // アカウントの設定の配色テーマを、端末に控えたテーマより先にする（別の端末で選んだテーマも出す）。ダミーの利用者は見本の値なので合わせない
  const ownTheme = deps.selfFrom === "read" || state.kind !== "ready" || state.self.kind !== "ok" ? undefined : state.self.user.color_theme;
  useEffect(() => {
    if (ownTheme !== undefined) showTheme(ownTheme);
  }, [ownTheme]);
  const { appUpdate } = deps;
  const [stale, setStale] = useState(false);
  useEffect(() => appUpdate?.watch(() => setStale(true)), [appUpdate]);
  useKeptScroll();
  useEffect(() => {
    document.documentElement.lang = i18n.locale;
  }, [i18n.locale]);
  return (
    <I18nContext value={i18n}>
      <ConversationLanguageContext value={conversationLanguage}>
        <SettingsContext value={apply}>
          <GuideModeContext value={guide}>
            <StaleContext value={stale ? (appUpdate ?? null) : null}>
              <Content deps={deps} state={state} />
            </StaleContext>
          </GuideModeContext>
        </SettingsContext>
      </ConversationLanguageContext>
    </I18nContext>
  );
}

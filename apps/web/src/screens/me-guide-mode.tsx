import { GUIDE_MODES, type GuideMode } from "@nd-factory/contracts/values";
import { type ReactNode, useContext, useEffect, useMemo } from "react";
import { FeatureFlagsContext } from "../app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../app/operations.ts";
import { GuideModeContext } from "../app/settings-context.ts";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { SaveResult, useInstantSave } from "./shared/instant-save.tsx";
import type { ScreenReadView } from "./shared/read.ts";

// 設定の「アカウント」の「一般」の、進め方（ビギナーモードか通常モードか）の欄（docs/nd-factory/beginner-mode.md の「選び方と切り替え」）。
// 選ぶとすぐ users.update の guide_mode へ保存し、確認を出さない（選び直すか「元に戻す」で戻る）。ほかの欄は読んだ値のまま送る。
// 端末の送る列に置かずに直に送る。列に置くと、保存できたか断られたかがこの欄に返らず、結果と「元に戻す」を出せない（配色テーマと同じ）。
// トグル guide.beginner_mode が Off なら欄を出さない（「フィーチャートグル」）

const TARGET = "self";
const PART = "guide-mode";

/** 送るのに要るアカウントの設定。guide_mode が無ければ通常モード */
type Settings = {
  display_name: string;
  locale: "ja" | "en";
  conversation_language: string;
  time_zone: string;
  guide_mode?: GuideMode;
  // 選んだことがあるか。前の版の API は返さないので、無ければ選んだものとして扱う
  guide_mode_chosen?: boolean;
  version: number;
};

const modeOf = (settings: Settings): GuideMode => settings.guide_mode ?? "standard";

/** 進め方をまだ選んでいないか */
export const isGuideUnchosen = (settings: Pick<Settings, "guide_mode_chosen">): boolean => settings.guide_mode_chosen === false;

type Props = { client: RouteClient<"R14">; io: ScreenIo; returnTo: string; read: ScreenReadView<unknown>; row: Settings; /** 選んだ後に、欄の下へ出すもの。saving は保存の結果を待つ間 */ after?: (saving: boolean) => ReactNode };

export function GuideModeChoice(props: Props) {
  return useContext(FeatureFlagsContext).get("guide.beginner_mode") === true ? <Choice {...props} /> : null;
}

function Choice({ client, io, returnTo, read, row, after }: Props) {
  const { t } = useI18n();
  const online = io.online();
  const direct = useMemo((): ScreenIo => ({ ...io, device: null }), [io]);
  const save = useInstantSave<Settings, "R14">(client, direct, {
    returnTo,
    read,
    stateOf: () => row,
    versionOf: (settings) => settings.version,
    // 応答は版だけを返す
    confirmed: (item, after) => ({ ...after, version: item["version"] as number }),
    rejectedKey: (_status, reason) => (reason === "feature_disabled" ? "screens.me.guide.disabled" : reasonKey(reason)),
  });
  const settings = save.shown(TARGET) ?? row;
  const shown = modeOf(settings);
  // まだ選んでいない人（セットアップ）には、どちらも先に選んでおかない
  const unchosen = isGuideUnchosen(settings);
  // 選んだらフロントの文をすぐ替える。断られるか「元に戻す」を押せば、出す値と一緒に戻る
  const { show } = useContext(GuideModeContext);
  useEffect(() => show(shown), [show, shown]);
  const nameOf = (mode: GuideMode) => t(`screens.me.guide.names.${mode}`);

  const choose = (mode: GuideMode, origin: HTMLElement) =>
    save.press({
      target: TARGET,
      part: PART,
      origin,
      next: (now) => ({ ...now, guide_mode: mode, guide_mode_chosen: true }),
      call: (after, base) => {
        const { display_name, locale, conversation_language, time_zone } = base;
        return { op: "users.update", values: { display_name, locale, conversation_language, time_zone, guide_mode: modeOf(after) }, ids: {}, check: { version: base.version } };
      },
      landed: (now, after) => modeOf(now) === modeOf(after) && isGuideUnchosen(now) === isGuideUnchosen(after),
      done: { key: "screens.me.guide.saved", params: { mode: nameOf(mode) } },
      // 初めて選んだときは、戻す先の進め方が無い
      ...(unchosen ? {} : { undo: { done: { key: "screens.me.guide.restored", params: { mode: nameOf(shown) } } } }),
    });

  return (
    <div data-part={PART} data-save-part={PART}>
      <fieldset className="nd-choices">
        <legend>{t("fields.users_update.guide_mode.label")}</legend>
        {GUIDE_MODES.map((mode) => (
          <label key={mode}>
            <input type="radio" name="guide-mode" value={mode} checked={!unchosen && shown === mode} disabled={!online} onChange={(event) => choose(mode, event.currentTarget)} />
            <span>
              {nameOf(mode)} <span className="nd-note">{t(`screens.me.guide.notes.${mode}`)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="nd-note">{t("screens.me.guide.help")}</p>
      <SaveResult save={save} target={TARGET} part={PART} online={online} />
      {unchosen ? null : after?.(save.saving(TARGET, PART))}
    </div>
  );
}

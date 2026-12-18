import { useContext } from "react";
import { useNavigate } from "react-router";
import { useI18n } from "../../i18n/context.ts";
import { routePath, type RouteId } from "../../routes/route-table.ts";
import { type Mode, ModeContext } from "./mode.ts";

// ヘッダーのロゴの右に置く、モードの切り替え（docs/nd-factory/mission-mode.md の「切り替え」）。2 つの名前を並べ、今の枠の側を塗る。
// どの画面からも 1 回で移れる。スマートフォンのチャットモードでは、幅が足りないので移る先の「ミッション」だけを CSS が出す

const MODES: readonly Mode[] = ["mission", "chat"];

export function ModeSwitch({ frameMode, route }: { frameMode: Mode; route: RouteId }) {
  const { t } = useI18n();
  const { setMode, lastMission } = useContext(ModeContext);
  const navigate = useNavigate();
  const pick = (next: Mode) => {
    setMode(next);
    // 会話（R17）はいつもチャットモードの枠なので、ミッションモードへは前に見ていたミッションモードの画面か、最初の画面へ移す。
    // ほかの画面は見ていた対象を保ち、枠だけを替える。最初の画面は、チャットモードでは最後に開いた会話へ移る（今の R2 の動き）
    if (next === "mission" && route === "R17") void navigate(lastMission.current ?? routePath("R2"));
  };
  return (
    <div className="nd-mode-switch" role="group" aria-label={t("nav.mode.label")} data-mode={frameMode}>
      {MODES.map((mode) => (
        <button key={mode} type="button" className="nd-header-item" aria-pressed={mode === frameMode} data-nav={`mode-${mode}`} onClick={() => pick(mode)}>
          {t(`nav.mode.${mode}`)}
        </button>
      ))}
    </div>
  );
}

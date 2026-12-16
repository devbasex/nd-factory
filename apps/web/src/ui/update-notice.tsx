import { useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { AppUpdate } from "../sw/update.ts";
import { Button } from "./button.tsx";
import { useNoticeHeight } from "./notice-height.ts";

// この版では API が動かず、新しい版が待っていることの知らせ。ほかのときは自動で切り替えるので出さない。
// 押すと途中であることをすぐに出し、切り替わらなければ理由と次にすることを出す。切り替わると読み直しで消える
export function UpdateNotice({ update }: { update: AppUpdate }) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "switching" | "writing" | "stuck">("idle");
  const apply = () => {
    setState("switching");
    void update.apply().then(setState, () => setState("stuck"));
  };
  const notice = useNoticeHeight();
  return (
    <div ref={notice} className="nd-banner nd-update" role="status">
      <span>{t("update.stale")}</span>
      <Button disabled={state === "switching"} onClick={apply}>
        {t("update.apply")}
      </Button>
      {state === "idle" ? null : <span>{t(`update.${state}`)}</span>}
    </div>
  );
}

import { useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { AppUpdate } from "../sw/update.ts";
import { Button } from "./button.tsx";

// この版では API が動かず、新しい版が待っていることの知らせ。ほかのときは自動で切り替えるので出さない。
// 失うものがあれば、切り替えずに理由を出す
export function UpdateNotice({ update }: { update: AppUpdate }) {
  const { t } = useI18n();
  const [writing, setWriting] = useState(false);
  return (
    <div className="nd-banner nd-update" role="status">
      <span>{t("update.stale")}</span>
      <Button onClick={() => void update.apply().then((result) => setWriting(result === "writing"))}>{t("update.apply")}</Button>
      {writing ? <span>{t("update.writing")}</span> : null}
    </div>
  );
}

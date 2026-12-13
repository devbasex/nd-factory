import { useEffect, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { AppUpdate } from "../sw/update.ts";
import { Button } from "./button.tsx";

// 新しい版が待っていることの知らせ。押すまで切り替えず、書きかけの文があれば、切り替えずに理由を出す
export function UpdateNotice({ update }: { update: AppUpdate }) {
  const { t } = useI18n();
  const [waiting, setWaiting] = useState(false);
  const [writing, setWriting] = useState(false);
  useEffect(() => update.watch(() => setWaiting(true)), [update]);
  if (!waiting) return null;
  return (
    <div className="nd-banner nd-update" role="status">
      <span>{t("update.waiting")}</span>
      <Button onClick={() => void update.apply().then((result) => setWriting(result === "writing"))}>{t("update.apply")}</Button>
      {writing ? <span>{t("update.writing")}</span> : null}
    </div>
  );
}

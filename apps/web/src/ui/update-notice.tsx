import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { AppUpdate } from "../sw/update.ts";
import { Button } from "./button.tsx";

const HEIGHT = "--nd-update-height";

// 新しい版が待っていることの知らせ。押すまで切り替えず、書きかけの文があれば、切り替えずに理由を出す
export function UpdateNotice({ update }: { update: AppUpdate }) {
  const { t } = useI18n();
  const [waiting, setWaiting] = useState(false);
  const [writing, setWriting] = useState(false);
  useEffect(() => update.watch(() => setWaiting(true)), [update]);
  // 知らせは幅と文で折り返すので、描いた高さを測って渡す。ヘッダーと左ペインは、この分だけ下に留まる（ui.css の --nd-top-space）
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = notice.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const { style } = document.documentElement;
    const observer = new ResizeObserver(() => style.setProperty(HEIGHT, `${element.getBoundingClientRect().height}px`));
    observer.observe(element);
    return () => {
      observer.disconnect();
      style.removeProperty(HEIGHT);
    };
  }, [waiting]);
  if (!waiting) return null;
  return (
    <div ref={notice} className="nd-banner nd-update" role="status">
      <span>{t("update.waiting")}</span>
      <Button onClick={() => void update.apply().then((result) => setWriting(result === "writing"))}>{t("update.apply")}</Button>
      {writing ? <span>{t("update.writing")}</span> : null}
    </div>
  );
}

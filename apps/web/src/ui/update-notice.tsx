import { useEffect, useRef, useState } from "react";
import { useI18n } from "../i18n/context.ts";
import type { AppUpdate } from "../sw/update.ts";
import { Button } from "./button.tsx";

const HEIGHT = "--nd-update-height";

// この版では API が動かず、新しい版が待っていることの知らせ。ほかのときは自動で切り替えるので出さない。
// 失うものがあれば、切り替えずに理由を出す
export function UpdateNotice({ update }: { update: AppUpdate }) {
  const { t } = useI18n();
  const [writing, setWriting] = useState(false);
  // 知らせは幅と文で折り返すので、描いた高さを測って渡す。本文の列で上に留めるものは、この分だけ下に留まる（ui.css の --nd-column-top）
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
  }, []);
  return (
    <div ref={notice} className="nd-banner nd-update" role="status">
      <span>{t("update.stale")}</span>
      <Button onClick={() => void update.apply().then((result) => setWriting(result === "writing"))}>{t("update.apply")}</Button>
      {writing ? <span>{t("update.writing")}</span> : null}
    </div>
  );
}

import { type RefObject, useEffect, useRef } from "react";

const HEIGHT = "--nd-update-height";

/** 本文の列の上に留める知らせ（styles/system-messages.css の .nd-update）に付ける。知らせは幅と文で折り返すので、描いた高さを測って渡す。上に留めるほかのものは、この分だけ下に留まる（styles/ の --nd-column-top） */
export function useNoticeHeight(): RefObject<HTMLDivElement | null> {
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
  return notice;
}

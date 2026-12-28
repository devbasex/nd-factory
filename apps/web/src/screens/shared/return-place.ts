import { type MouseEvent, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { useNavigationType } from "react-router";
import { onTouched } from "../../sw/kept-scroll.ts";
import { PANEL_BODY } from "../../ui/panel-body.ts";

// 承認の資料から文書を開いて戻ったときに、読んでいた位置と開け閉めを戻す（#3096）。
// 狭い幅では、文書を開くと資料が外れるためである。覚えるのは押したリンクの位置と開け閉めだけで、このタブを読み直すと消える

type Kept = { folds: Readonly<Record<string, boolean>>; link: { href: string; top: number } | null };

const kept = new Map<string, Kept>();
const keptOf = (key: string): Kept => kept.get(key) ?? { folds: {}, link: null };

/** 人が変えた開け閉め。key は資料ごとの鍵、name は畳む所の名前 */
export function useKeptFolds(key: string): [Readonly<Record<string, boolean>>, (name: string, open: boolean) => void] {
  const [folds, setFolds] = useState(() => keptOf(key).folds);
  const fold = (name: string, open: boolean) => {
    const next = { ...folds, [name]: open };
    kept.set(key, { ...keptOf(key), folds: next });
    setFolds(next);
  };
  return [folds, fold];
}

/** 中のリンクを押したときの位置を覚え、「戻る」で開き直したら、そのリンクを同じ高さへ戻す */
export function useReturnPlace<T extends HTMLElement>(key: string): { ref: RefObject<T | null>; onClickCapture: (event: MouseEvent) => void } {
  const ref = useRef<T>(null);
  const returned = useNavigationType() === "POP";
  const [link] = useState(() => (returned ? keptOf(key).link : null));
  useLayoutEffect(() => {
    kept.set(key, { ...keptOf(key), link: null });
    const part = ref.current;
    if (link === null || part === null) return;
    const settle = () => {
      const target = [...part.querySelectorAll("a")].find((a) => a.getAttribute("href") === link.href);
      const box = part.closest(PANEL_BODY) ?? document.scrollingElement;
      if (target !== undefined && box !== null) box.scrollTop += target.getBoundingClientRect().top - link.top;
    };
    settle();
    if (typeof ResizeObserver === "undefined") return;
    // 画像は後から届いて高さが変わる。人が触るまで、同じ高さに保つ
    const observer = new ResizeObserver(settle);
    observer.observe(part);
    const off = onTouched(() => observer.disconnect());
    return () => {
      observer.disconnect();
      off();
    };
  }, [key, link]);
  const onClickCapture = (event: MouseEvent) => {
    const a = (event.target as Element).closest("a");
    const href = a?.getAttribute("href");
    if (a != null && href != null && a.target !== "_blank") kept.set(key, { ...keptOf(key), link: { href, top: a.getBoundingClientRect().top } });
  };
  return { ref, onClickCapture };
}

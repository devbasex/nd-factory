import { type RefObject, useEffect, useLayoutEffect, useState } from "react";

// トーストの場所の決め方（docs/nd-factory/detail/system-messages.md の「システムメッセージとトースト」）。置く端は styles/system-messages.css が決め、
// ここでは、会話の下端の固定の領域（入力欄など）とフォーカスした要素に重ならないよう、端から離す幅だけを測る

type Box = Pick<DOMRect, "left" | "right" | "top" | "bottom">;

const GAP_PX = 8;

// 避けるもの（会話の下端の固定の領域）。会話が置き、トーストが見る
const claimed = new Set<Element>();
const watchers = new Set<() => void>();
const changed = () => {
  for (const watcher of watchers) watcher();
};

/** 要素を、トーストが重ならない所にする。返す関数でやめる */
export function keepClearOfToasts(element: Element): () => void {
  claimed.add(element);
  changed();
  return () => {
    claimed.delete(element);
    changed();
  };
}

/**
 * 端から離す幅。box は離す前のトーストの場所、obstacles は避けるもの、room は離してよい幅。
 * 収まる場所が無ければ null。テストが確かめるために書き出す @internal
 */
export function shiftOf(box: Box, obstacles: readonly Box[], edge: "top" | "bottom", room: number): number | null {
  const beside = obstacles.filter((one) => one.left < box.right && one.right > box.left);
  let shift = 0;
  // 1 つを避けた先で別のものに当たることがあるので、当たらなくなるまで続ける。避けるたびに 1 つ越えるので、数だけ回れば足りる
  for (let i = 0; i <= beside.length; i += 1) {
    const at = edge === "bottom" ? -shift : shift;
    const hit = beside.find((one) => one.top < box.bottom + at && one.bottom > box.top + at);
    if (hit === undefined) return shift;
    shift = (edge === "bottom" ? box.bottom - hit.top : hit.bottom - box.top) + GAP_PX;
    if (shift > room) return null;
  }
  return null;
}

const isShown = (element: Element): boolean => element.getBoundingClientRect().height > 0 && (element.checkVisibility?.({ visibilityProperty: true }) ?? true);

/** トーストの置き場を、入力欄とフォーカスした要素から離す幅（ピクセル） */
export function useToastShift(stack: RefObject<HTMLElement | null>, edge: "top" | "bottom"): number {
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    const element = stack.current;
    if (element === null) return;
    const measure = () => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      const moved = Number.parseFloat(element.style.getPropertyValue("--nd-toast-shift")) || 0;
      const back = edge === "bottom" ? moved : -moved;
      const box = { left, right, top: top + back, bottom: bottom + back };
      const docks = [...claimed].filter(isShown).map((one) => one.getBoundingClientRect());
      const focused = document.activeElement;
      const target = focused === null || focused === document.body || element.contains(focused) || !isShown(focused) ? [] : [focused.getBoundingClientRect()];
      const room = edge === "bottom" ? box.top : window.innerHeight - box.bottom;
      // 会話の流れのような大きな要素にフォーカスがあると、避けきれない。そのときは入力欄だけを避ける
      setShift(shiftOf(box, [...docks, ...target], edge, room) ?? shiftOf(box, docks, edge, room) ?? 0);
    };
    measure();
    // フォーカスした要素を見える所へ送るスクロールの後に測る
    const later = () => requestAnimationFrame(measure);
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const observe = () => {
      sizes?.disconnect();
      sizes?.observe(element);
      for (const one of claimed) sizes?.observe(one);
      measure();
    };
    observe();
    watchers.add(observe);
    window.addEventListener("resize", measure);
    document.addEventListener("focusin", later);
    return () => {
      watchers.delete(observe);
      sizes?.disconnect();
      window.removeEventListener("resize", measure);
      document.removeEventListener("focusin", later);
    };
  }, [stack, edge]);
  return shift;
}

/** トーストが覆う高さを、端から離した幅も含めて --nd-toasts-space に出す。履歴の一覧が、どの行もトーストに隠れない所まで送れるよう余白に使う */
export function useToastsSpace(stack: RefObject<HTMLElement | null>, shift: number): void {
  useLayoutEffect(() => {
    const element = stack.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const { style } = document.documentElement;
    const sizes = new ResizeObserver(() => style.setProperty("--nd-toasts-space", `${element.offsetHeight + shift}px`));
    sizes.observe(element);
    return () => {
      sizes.disconnect();
      style.removeProperty("--nd-toasts-space");
    };
  }, [stack, shift]);
}

/** トーストの中のフォーカスしていた要素が消えたら、次のトーストか、トーストへ入る前の要素へ戻す */
export function useFocusKept(stack: RefObject<HTMLElement | null>, rows: string): void {
  const [last] = useState<{ inside: boolean; before: HTMLElement | null }>(() => ({ inside: false, before: null }));
  useEffect(() => {
    const onFocus = ({ target }: FocusEvent) => {
      last.inside = target instanceof Node && stack.current?.contains(target) === true;
      if (!last.inside && target instanceof HTMLElement) last.before = target;
    };
    // 何も無い所を押してフォーカスを外したときは、戻さない
    const onPointer = ({ target }: PointerEvent) => {
      if (target instanceof Node && stack.current?.contains(target) !== true) last.inside = false;
    };
    document.addEventListener("focusin", onFocus);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [stack, last]);
  useLayoutEffect(() => {
    if (!last.inside || (document.activeElement !== null && document.activeElement !== document.body)) return;
    const next = stack.current?.querySelector<HTMLElement>("[data-part='toast-close']") ?? last.before;
    next?.focus({ preventScroll: true });
  }, [stack, last, rows]);
}

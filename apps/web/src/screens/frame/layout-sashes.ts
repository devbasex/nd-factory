import { useEffect } from "react";
import type { LayoutState } from "./layout-state.ts";

// ペインの境目（docs/nd-factory/detail/panel-layout.md の「入れた版と境目のキーボード」）。キーボードで動かせるようにし、人が動かしたかを覚える

/** 矢印キー 1 回で境目を動かす幅（px） */
const SASH_STEP = 16;

/**
 * 境目（Dockview の .dv-sash）をキーボードで動かせるようにする。Dockview の無償の部分の境目はポインターだけを受けるので（detail/panel-layout.md の
 * 「入れた版と境目のキーボード」）、`separator` の役とフォーカスを付け、矢印キー・Home・End をドラッグと同じポインターの事象に置き換えて渡す
 */
function decorateSashes(root: HTMLElement, label: string): void {
  for (const sash of root.querySelectorAll<HTMLElement>(".dv-split-view-container > .dv-sash-container > .dv-sash")) {
    const container = sash.parentElement!.parentElement!;
    const across = container.classList.contains("dv-horizontal");
    const index = [...sash.parentElement!.children].indexOf(sash);
    const view = container.querySelector(":scope > .dv-view-container")?.children[index] as HTMLElement | undefined;
    const size = (element: HTMLElement) => Math.round(across ? element.getBoundingClientRect().width : element.getBoundingClientRect().height);
    sash.tabIndex = 0;
    sash.setAttribute("role", "separator");
    sash.setAttribute("aria-label", label);
    sash.setAttribute("aria-orientation", across ? "vertical" : "horizontal");
    sash.setAttribute("aria-valuemin", "0");
    sash.setAttribute("aria-valuemax", String(size(container)));
    sash.setAttribute("aria-valuenow", String(view === undefined ? 0 : size(view)));
    if (sash.dataset["keys"] === undefined) {
      sash.dataset["keys"] = "";
      sash.addEventListener("keydown", (event) => {
        const delta = sashDelta(event, across);
        if (delta === null) return;
        event.preventDefault();
        dragSash(sash, delta, across);
      });
      // ダブルクリックで、両隣のペインを半分ずつにする
      sash.addEventListener("dblclick", () => {
        const views = container.querySelector(":scope > .dv-view-container")?.children;
        const at = [...sash.parentElement!.children].indexOf(sash);
        const [before, after] = [views?.[at], views?.[at + 1]] as (HTMLElement | undefined)[];
        if (before === undefined || after === undefined) return;
        dragSash(sash, Math.round((size(before) + size(after)) / 2 - size(before)), across);
      });
    }
  }
}

/** 境目を動かすキーの、動かす量（px）。動かすキーでなければ null */
function sashDelta(event: KeyboardEvent, across: boolean): number | null {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  const far = Number.MAX_SAFE_INTEGER / 4;
  const keys: Readonly<Record<string, number>> = across
    ? { ArrowLeft: -SASH_STEP, ArrowRight: SASH_STEP, Home: -far, End: far }
    : { ArrowUp: -SASH_STEP, ArrowDown: SASH_STEP, Home: -far, End: far };
  return keys[event.key] ?? null;
}

/** 境目を delta だけ動かす。Dockview の境目が受けるドラッグと同じポインターの事象を渡すので、下限と上限もドラッグと同じに効く */
function dragSash(sash: HTMLElement, delta: number, across: boolean): void {
  const box = sash.getBoundingClientRect();
  const at = { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
  const to = across ? { ...at, clientX: at.clientX + delta } : { ...at, clientY: at.clientY + delta };
  const pointer = { bubbles: true, pointerId: 1, isPrimary: true, pointerType: "mouse", button: 0 } as const;
  sash.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, ...at }));
  sash.ownerDocument.dispatchEvent(new PointerEvent("pointermove", { ...pointer, ...to }));
  sash.ownerDocument.dispatchEvent(new PointerEvent("pointerup", { ...pointer, ...to }));
}

/** 境目の読み上げの値を、今の並びに合わせる */
export function labelSashes({ root, now }: LayoutState): void {
  if (root.current !== null) decorateSashes(root.current, now.t("frame.panels.resize"));
}

/** 境目を今の言語と大きさに合わせ、人が動かしたかを覚える */
export function useSashes(layout: LayoutState): void {
  useEffect(() => labelSashes(layout), [layout.now.t]);
  useEffect(() => {
    const element = layout.root.current;
    if (element === null) return;
    const onDown = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.classList.contains("dv-sash")) layout.sashMoved = true;
    };
    const onResize = () => void (layout.sashMoved = false);
    // 窓の大きさでペインの幅が変わっても配置の変化（onDidLayoutChange）は来ないので、Dockview が並べ直した後に境目の読み上げの値を合わせる
    let frame = 0;
    const resized = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => decorateSashes(element, layout.now.t("frame.panels.resize")));
    });
    element.addEventListener("pointerdown", onDown, { capture: true });
    window.addEventListener("resize", onResize);
    resized.observe(element);
    return () => {
      element.removeEventListener("pointerdown", onDown, { capture: true });
      window.removeEventListener("resize", onResize);
      resized.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
}

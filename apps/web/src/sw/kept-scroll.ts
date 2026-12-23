import { useEffect } from "react";
import { PANEL_BODY } from "../ui/panel-body.ts";
import { keepOnSwitch, keptView } from "./kept-view.ts";

// 中で送れる所と頁の位置を、新しい版への切り替えの後に戻す。会話の流れは、読み直すと上に足す量が変わるので、
// 位置の数でなく読んでいた発言で戻す（screens/conversation.tsx）

const PAGE = "page";
const BOXES = [".nd-sessions", ".nd-panel", ".nd-docs-side", ".nd-docs-contents"] as const;
const CHAT = ".nd-local-main .nd-chat-flow";

const TICK_MS = 100;
// 中身が届くまで待つ回数と、届いた後に高さが変わっても位置を保つ回数
const WAIT_TICKS = 100;
const STEADY_TICKS = 5;

/** 利用者がフロントに触れたら stop を呼ぶ。返す関数でやめる */
export function onTouched(stop: () => void): () => void {
  const events = ["wheel", "touchstart", "pointerdown", "keydown"];
  for (const name of events) window.addEventListener(name, stop, { passive: true });
  return () => {
    for (const name of events) window.removeEventListener(name, stop);
  };
}

// 頁の位置。パネルの配置（1024 px 以上）では、本文のパネルの中の欄がスクロールする
const boxOf = (name: string): Element | null => (name === PAGE ? (document.querySelector(CHAT) === null ? (document.querySelector(PANEL_BODY) ?? document.scrollingElement) : null) : document.querySelector(name));

const positions = (): Record<string, number> =>
  Object.fromEntries([PAGE, ...BOXES].flatMap((name) => {
    const top = boxOf(name)?.scrollTop ?? 0;
    return top > 0 ? [[name, top]] : [];
  }));

export function useKeptScroll(): void {
  useEffect(() => keepOnSwitch("scroll", positions), []);
  useEffect(() => {
    const left = new Map(Object.entries(keptView<Record<string, number>>("scroll") ?? {}).map(([name, top]) => [name, { top, steady: 0 }]));
    if (left.size === 0) return;
    let ticks = 0;
    const stop = () => {
      window.clearInterval(timer);
      off();
    };
    const timer = window.setInterval(() => {
      for (const [name, want] of left) {
        const box = boxOf(name);
        if (box === null || box.scrollHeight - box.clientHeight < want.top - 1) continue;
        box.scrollTop = want.top;
        want.steady += 1;
        if (want.steady > STEADY_TICKS) left.delete(name);
      }
      ticks += 1;
      if (left.size === 0 || ticks > WAIT_TICKS) stop();
    }, TICK_MS);
    const off = onTouched(stop);
    return stop;
  }, []);
}

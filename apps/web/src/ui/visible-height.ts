import { useEffect } from "react";

const HEIGHT = "--nd-visible-height";

/** 見えている高さ（キーボードが覆う分を除く）を、styles/frame.css の --nd-visible-height に渡す。キーボードが出ても vh と dvh は変わらないため、測って渡す */
export function useVisibleHeight(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (viewport == null) return;
    const { style } = document.documentElement;
    // 指で拡大している間も、拡大する前の大きさで測る
    const update = () => style.setProperty(HEIGHT, `${viewport.height * viewport.scale}px`);
    update();
    viewport.addEventListener("resize", update);
    return () => {
      viewport.removeEventListener("resize", update);
      style.removeProperty(HEIGHT);
    };
  }, []);
}

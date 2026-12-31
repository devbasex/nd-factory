import { useSyncExternalStore } from "react";
import type { StatusView } from "./status-timing.ts";

// 「ステータス」パネルの状態の見分け方（docs/nd-factory/detail/machine-status.md の「頼む間隔」）

/** ウィンドウの状態。フォーカスが枠の中の別の文書（iframe）へ移っただけなら、active のままにする */
const windowView = (): StatusView => (document.visibilityState === "hidden" ? "hidden" : document.hasFocus() ? "active" : "visible");

function subscribeWindow(listener: () => void): () => void {
  window.addEventListener("focus", listener);
  window.addEventListener("blur", listener);
  document.addEventListener("visibilitychange", listener);
  return () => {
    window.removeEventListener("focus", listener);
    window.removeEventListener("blur", listener);
    document.removeEventListener("visibilitychange", listener);
  };
}

/** shown はパネルがペインの前に出ているか、active はフォーカスのあるパネルか */
export function useStatusView({ shown, active }: { readonly shown: boolean; readonly active: boolean }): StatusView {
  const view = useSyncExternalStore(subscribeWindow, windowView);
  if (!shown) return "hidden";
  return view === "active" && !active ? "visible" : view;
}

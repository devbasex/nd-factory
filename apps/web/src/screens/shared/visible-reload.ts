import { useEffect, useRef } from "react";
import type { ScreenIo } from "../../app/operations.ts";
import { RELOAD_INTERVAL_MS } from "../../offline/sync.ts";

// 画面が見えている間、そろえ方と同じ間隔で読み直す（web-data.md の「つながったときのそろえ方」）。
// 隠れている間とつながっていない間は読まない
export function useVisibleReload(reload: () => void, io: ScreenIo): void {
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible" && io.online()) reload();
    }, RELOAD_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [reload, io]);
}

// 読む対象（ids）が変わったら読み直す。初めの 1 回は、読み出しが自分で読む
export function useReloadOnChange(ids: string | null, reload: () => void): void {
  const first = useRef(ids);
  useEffect(() => {
    if (first.current === ids) return;
    first.current = ids;
    reload();
  }, [ids, reload]);
}

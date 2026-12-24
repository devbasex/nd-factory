import { useEffect, useRef } from "react";
import type { ScreenIo } from "../../app/operations.ts";
import { RELOAD_INTERVAL_MS } from "../../offline/sync.ts";
import { usePollWhile } from "./poll.ts";

// ページが見えている間、そろえ方と同じ間隔で読み直す（web-data.md の「つながったときのそろえ方」）。
// 隠れている間とつながっていない間は読まない
export function useVisibleReload(reload: () => void, io: ScreenIo): void {
  usePollWhile(reload, true, RELOAD_INTERVAL_MS, io);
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

// 中身が変わったと分かる値（mark）が、前に分かった値から変わったら読み直す。値の分からない間（null）は数えない
export function useReloadOnMark(mark: string | null, reload: () => void): void {
  const last = useRef(mark);
  useEffect(() => {
    if (mark === null || last.current === mark) return;
    const known = last.current !== null;
    last.current = mark;
    if (known) reload();
  }, [mark, reload]);
}

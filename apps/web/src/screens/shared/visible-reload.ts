import { useContext, useEffect, useRef } from "react";
import type { ScreenIo } from "../../app/operations.ts";
import { RELOAD_INTERVAL_MS } from "../../offline/sync.ts";
import { PollingShownContext } from "./foreground-polling.ts";
import { usePollWhile } from "./poll.ts";

// ページが見えている間、そろえ方と同じ間隔で読み直す（web-reload.md の「つながったときのそろえ方」）。
// 隠れている間とつながっていない間は読まない
export function useVisibleReload(reload: () => void, io: ScreenIo): void {
  usePollWhile(reload, true, RELOAD_INTERVAL_MS, io);
}

// useVisibleReload と同じ。置いた欄が見えていない間（パネルの配置で選んでいないタブ）も止め、見えるようになったらすぐ 1 回読む。
// hiddenToo は、置いた欄が見えていなくても読み続けるか（中身をほかの見えているパネルに出しているとき）
export function useShownReload(reload: () => void, io: ScreenIo, hiddenToo = false): void {
  const shown = useContext(PollingShownContext) || hiddenToo;
  // 見えるようになったら読むので、隠れたときの最後の 1 回（usePollWhile の active）は読まない
  usePollWhile(() => void (shown && reload()), true, RELOAD_INTERVAL_MS, io);
  const before = useRef(shown);
  useEffect(() => {
    if (shown && !before.current) reload();
    before.current = shown;
  }, [shown, reload]);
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

// 値が変わって読み直した後に、もう 1 回読み直すまでの長さ
const RECHECK_MS = 5_000;

// 中身が変わったと分かる値（mark）が、前に分かった値から変わったら読み直す。値の分からない間（null）は数えない。
// 値は 1 回しか変わらないので、索引の遅れや一時の失敗で取りこぼしても次の間隔まで待たせないよう、少し後にもう 1 回だけ読み直す
export function useReloadOnMark(mark: string | null, reload: () => void): void {
  const last = useRef(mark);
  useEffect(() => {
    if (mark === null || last.current === mark) return;
    const known = last.current !== null;
    last.current = mark;
    if (!known) return;
    reload();
    const timer = setTimeout(reload, RECHECK_MS);
    return () => clearTimeout(timer);
  }, [mark, reload]);
}

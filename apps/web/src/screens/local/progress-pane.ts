import { useEffect } from "react";
import { useKeptState } from "../../sw/kept-state.ts";
import { useRememberedFlag } from "./remembered-flag.ts";

// 進捗のパネルを初めから開くか（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）

/** 進捗を閉じたことを覚える鍵 */
export const PROGRESS_CLOSED_KEY = "nd-progress-pane-closed";

/** active は、実行が動いているか。一度開いたら、実行が終わっても結果を読めるよう、閉じるまで開いておく。新しい版へ切り替えた後も同じ */
export function useProgressPane(active: boolean): { open: boolean; setClosed: (closed: boolean) => void } {
  const [closed, setClosed] = useRememberedFlag(PROGRESS_CLOSED_KEY);
  const [seen, setSeen] = useKeptState("progress-seen", false);
  useEffect(() => {
    if (active) setSeen(true);
  }, [active, setSeen]);
  return { open: seen && !closed, setClosed };
}

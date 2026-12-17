import { useEffect, useState } from "react";
import { useKeptState } from "../../sw/kept-state.ts";

// 進捗のパネルを初めから開くか（docs/nd-factory/detail/local-conversation.md の「進捗と実行の詳細」）。
// 端末ごとの見え方だけの値で秘密を含まないので、左ペインの開閉と同じく localStorage に置き、サインアウトでも消さない

const KEY = "nd-progress-pane-closed";

function savedClosed(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "true";
  } catch {
    return false;
  }
}

/** active は、実行が動いているか。一度開いたら、実行が終わっても結果を読めるよう、閉じるまで開いておく。新しい版へ切り替えた後も同じ */
export function useProgressPane(active: boolean): { open: boolean; setClosed: (closed: boolean) => void } {
  const [closed, setClosed] = useState(savedClosed);
  const [seen, setSeen] = useKeptState("progress-seen", false);
  useEffect(() => {
    if (active) setSeen(true);
  }, [active, setSeen]);
  return {
    open: seen && !closed,
    setClosed: (next) => {
      setClosed(next);
      try {
        window.localStorage.setItem(KEY, String(next));
      } catch {
        // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
      }
    },
  };
}

import { useEffect, useState } from "react";

/** 読み直す合図。フォーカスが戻ったときと intervalMs ごとに増える数で、effect の依存に入れて読み直す */
export function useAskedAgain(intervalMs: number): number {
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    const again = () => setAsked((n) => n + 1);
    const timer = window.setInterval(again, intervalMs);
    window.addEventListener("focus", again);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", again);
    };
  }, [intervalMs]);
  return asked;
}

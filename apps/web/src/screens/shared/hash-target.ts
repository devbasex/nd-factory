import { useEffect, useRef } from "react";
import { useLocation } from "react-router";

/** URL の # で指された節を見せる。アカウント欄の「マシン」と、検索・コマンドの設定の項目から来たときに使う */
export function useHashTarget(id: string, ready = true) {
  const ref = useRef<HTMLElement>(null);
  const { hash, key } = useLocation();
  useEffect(() => {
    if (ready && hash === `#${id}`) ref.current?.scrollIntoView?.();
  }, [id, ready, hash, key]);
  return ref;
}

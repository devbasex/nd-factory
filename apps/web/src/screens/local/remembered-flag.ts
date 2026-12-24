import { useCallback, useState } from "react";

// 端末ごとに覚える、する・しないの切り替え。見え方だけの値で秘密を含まないので localStorage に置き、サインアウトでも消さない

function saved(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

/** 覚えた切り替え（覚えていなければ false）と、切り替えて覚える関数 */
export function useRememberedFlag(key: string): [value: boolean, set: (next: boolean) => void] {
  const [value, setValue] = useState(() => saved(key));
  // 描き直しても同じ関数を返す（memo の依存に入れられるように）
  const set = useCallback(
    (next: boolean) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, String(next));
      } catch {
        // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
      }
    },
    [key],
  );
  return [value, set];
}

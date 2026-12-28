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
  const [held, setHeld] = useState(() => ({ key, value: saved(key) }));
  // 同じ部品のまま鍵が替わったら（会話を切り替えたなど）、その鍵で覚えた値を読む
  const value = held.key === key ? held.value : saved(key);
  // 描き直しても同じ関数を返す（memo の依存に入れられるように）
  const set = useCallback(
    (next: boolean) => {
      setHeld({ key, value: next });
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

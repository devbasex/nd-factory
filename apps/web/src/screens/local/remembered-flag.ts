import { useCallback, useState } from "react";

// 端末ごとに覚える、する・しないの切り替えと短い文字。見え方だけの値で秘密を含まないので localStorage に置き、サインアウトでも消さない

function saved(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function save(key: string, value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // 書けない端末（プライベートの窓など）では、開いている間だけ覚える
  }
}

/** 覚えた文字（覚えていなければ null）と、替えて覚える関数（null は忘れる） */
export function useRememberedText(key: string): [value: string | null, set: (next: string | null) => void] {
  const [held, setHeld] = useState(() => ({ key, value: saved(key) }));
  // 同じ部品のまま鍵が替わったら（会話を切り替えたなど）、その鍵で覚えた値を読む
  const value = held.key === key ? held.value : saved(key);
  // 描き直しても同じ関数を返す（memo の依存に入れられるように）
  const set = useCallback(
    (next: string | null) => {
      setHeld({ key, value: next });
      save(key, next);
    },
    [key],
  );
  return [value, set];
}

/** 覚えた切り替え（覚えていなければ false）と、切り替えて覚える関数 */
export function useRememberedFlag(key: string): [value: boolean, set: (next: boolean) => void] {
  const [value, setText] = useRememberedText(key);
  const set = useCallback((next: boolean) => setText(String(next)), [setText]);
  return [value === "true", set];
}

import { useEffect, useState } from "react";

// 書きかけの文がある間、どのタブからも見えるロックを共有で持つ。新しい版への切り替え（sw/update.ts）が、このロックの空きを確かめる。
// タブを閉じるとブラウザーが放すので、残った印が切り替えを止め続けることは無い

export const DRAFT_LOCK = "nd-draft";

/** 欄の文が、空でも、欄を開いたときの値でもなければ、書きかけとして扱う */
export function useDraft(value: string): void {
  const [first] = useState(value);
  const writing = value !== "" && value !== first;
  useEffect(() => {
    const locks = (navigator as Partial<Navigator>).locks;
    if (!writing || locks === undefined) return;
    let release = () => {};
    const done = new Promise<void>((resolve) => (release = resolve));
    locks.request(DRAFT_LOCK, { mode: "shared" }, () => done).catch(() => {});
    return release;
  }, [writing]);
}

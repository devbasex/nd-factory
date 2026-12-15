import { useEffect, useState } from "react";

// 書きかけの文がある間、どのタブからも見えるロックを共有で持つ。新しい版への切り替え（sw/update.ts）が、このロックの空きを確かめる。
// タブを閉じるとブラウザーが放すので、残った印が切り替えを止め続けることは無い

export const DRAFT_LOCK = "nd-draft";

// このタブの書きかけの欄の数。画面の中で場所を移す操作（設定のチームの切り替えなど）が、捨ててよいかを確かめるのに読む
let draftsHere = 0;

/** このタブに書きかけの欄があるか */
export const writingHere = (): boolean => draftsHere > 0;

/** 欄の文が、空でも、欄を開いたときの値でもなければ、書きかけとして扱う */
export function useDraft(value: string): void {
  const [first] = useState(value);
  const writing = value !== "" && value !== first;
  useEffect(() => {
    if (!writing) return;
    draftsHere += 1;
    return () => {
      draftsHere -= 1;
    };
  }, [writing]);
  useEffect(() => {
    const locks = (navigator as Partial<Navigator>).locks;
    if (!writing || locks === undefined) return;
    let release = () => {};
    const done = new Promise<void>((resolve) => (release = resolve));
    locks.request(DRAFT_LOCK, { mode: "shared" }, () => done).catch(() => {});
    return release;
  }, [writing]);
}

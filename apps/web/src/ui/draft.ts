import { useEffect, useState } from "react";

// 読み直すと消えるもの（書きかけの文・送信中の操作・開いているダイアログ）がある間、どのタブからも見えるロックを共有で持つ。
// 新しい版への切り替え（sw/update.ts）が、このロックの空きを確かめる。
// タブを閉じるとブラウザーが放すので、残った印が切り替えを止め続けることは無い

export const DRAFT_LOCK = "nd-draft";
// 使っている途中のもの（読んでいる人・Chrome の操作）がある間の共有のロック。切り替えが待つのは上限まで
export const READING_LOCK = "nd-reading";

// このタブの書きかけの欄の数。フロントの中で場所を移す操作（設定のチームの切り替えなど）が、捨ててよいかを確かめるのに読む
let draftsHere = 0;

/** このタブに書きかけの欄があるか */
export const writingHere = (): boolean => draftsHere > 0;

/** ロックを取り、返す関数で放すまで持つ。空いていなければ、空くのを待って取る */
export function holdLock(name: string, mode: LockMode): () => void {
  const locks = (navigator as Partial<Navigator>).locks;
  if (locks === undefined) return () => {};
  let release = () => {};
  const done = new Promise<void>((resolve) => (release = resolve));
  locks.request(name, { mode }, () => done).catch(() => {});
  return release;
}

/** 新しい版への切り替えを止める。返す関数で放す。READING_LOCK を渡すと、自動の切り替えだけを上限まで待たせる */
export const holdSwitch = (lock: typeof DRAFT_LOCK | typeof READING_LOCK = DRAFT_LOCK): (() => void) => holdLock(lock, "shared");

/** 送っている間、新しい版への切り替えを止める */
export async function holdingSwitch<T>(send: () => Promise<T>): Promise<T> {
  const release = holdSwitch();
  try {
    return await send();
  } finally {
    release();
  }
}

/** 読み直すと消えるものがある間（unsaved が真の間）、新しい版への切り替えを止める。文でない入力（選択肢など）とダイアログが使う */
export function useUnsaved(unsaved: boolean): void {
  useEffect(() => (unsaved ? holdSwitch() : undefined), [unsaved]);
}

/** 欄の文が、空でも、欄を開いたときの値でも、保存済みの値（saved）でもなければ、書きかけとして扱う */
export function useDraft(value: string, saved?: string): void {
  const [first] = useState(value);
  const writing = value !== "" && value !== first && value !== saved;
  useEffect(() => {
    if (!writing) return;
    draftsHere += 1;
    return () => {
      draftsHere -= 1;
    };
  }, [writing]);
  useUnsaved(writing);
}

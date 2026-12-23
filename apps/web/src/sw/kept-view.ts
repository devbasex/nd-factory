// 新しい版への切り替えの読み直しをまたいで、見え方（読んでいた位置など）を残す。
// 位置と並べ方だけを、このタブの sessionStorage に置く。会話と資料の中身は置かない

const KEY = "nd-switched";

type Kept = { at: number; path: string; views: Record<string, unknown> };

const savers = new Map<string, () => unknown>();
let restoring: Pick<Kept, "path" | "views"> | null = null;

/** 読み直す直前に save の値を覚える。返す関数でやめる */
export function keepOnSwitch(name: string, save: () => unknown): () => void {
  savers.set(name, save);
  return () => {
    if (savers.get(name) === save) savers.delete(name);
  };
}

/** 切り替えの前に覚えた値。1 度だけ返す。無いか、切り替えの前と違うページなら null */
export function keptView<T>(name: string): T | null {
  if (restoring === null || restoring.path !== window.location.pathname) return null;
  const value = restoring.views[name];
  delete restoring.views[name];
  return (value ?? null) as T | null;
}

type KeptWindow = { sessionStorage: Pick<Storage, "getItem" | "setItem">; location: Pick<Location, "pathname"> };

/** 見え方を覚える。at は読み直す時刻 */
export function saveViews(win: KeptWindow, at: number): void {
  const kept: Kept = { at, path: win.location.pathname, views: Object.fromEntries([...savers].map(([name, save]) => [name, save()])) };
  try {
    win.sessionStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    // 書けない端末（プライベートの窓など）では、読み直した後に見え方を戻さない
  }
}

/** 覚えた見え方を受け取り、最後に切り替えた時刻を返す。後の読み直しで同じ見え方へ戻さないよう、時刻だけを残す */
export function takeViews(win: KeptWindow): number | null {
  try {
    const kept = JSON.parse(win.sessionStorage.getItem(KEY) ?? "null") as Partial<Kept> | null;
    if (typeof kept?.at !== "number") return null;
    restoring = typeof kept.path === "string" && kept.views !== undefined ? { path: kept.path, views: kept.views } : null;
    win.sessionStorage.setItem(KEY, JSON.stringify({ at: kept.at }));
    return kept.at;
  } catch {
    return null;
  }
}

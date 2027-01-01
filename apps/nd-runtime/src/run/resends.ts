import { FRONT_UNSETTLED_MAX } from "@nd-factory/contracts/machine-endpoint";

// 返し終えた結果の控え（メモリ）。照らし（docs/nd-factory/detail/decisions.md の「食い違いの照らし」）に頼まれたら、結果だけをもう一度送る。
// 文と回答の中身は持たず、会話へは渡し直さない

/** 文か回答の ID ごとの結果の控えと、頼まれてまだ送り直していないもの */
export function createResends<R>() {
  const kept = new Map<string, R>();
  /** 頼まれたもの。結果が残っていなければ null */
  const asked = new Map<string, R | null>();
  const put = <V>(map: Map<string, V>, id: string, value: V): void => {
    map.delete(id);
    map.set(id, value);
    const [oldest] = map.keys();
    if (map.size > FRONT_UNSETTLED_MAX && oldest !== undefined) map.delete(oldest);
  };
  return {
    /** 返し終えた結果を控える */
    keep: (id: string, result: R): void => put(kept, id, result),
    /** 結果の送り直しを頼まれた。控えが残っていれば真 */
    ask: (id: string): boolean => {
      const result = kept.get(id) ?? null;
      put(asked, id, result);
      return result !== null;
    },
    isAsked: (id: string): boolean => asked.has(id),
    /** 送り直す結果 */
    due: (): R[] => [...asked.values()].filter((result) => result !== null),
    /** 送り直したか、もう要らない */
    settle: (id: string): void => void asked.delete(id),
  };
}

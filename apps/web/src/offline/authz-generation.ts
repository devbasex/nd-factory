import { withAuthzLock } from "./authz.ts";

// 失効の世代（#28 の設計書の「読み出しの番号とセッション」）。全タブが同期で読める localStorage の数だけを持ち、
// プロジェクトの ID もアイテムも置かない。表示の確かめ直しが要る失効を書いたときだけ進める

/** @internal */
export const AUTHZ_GENERATION_KEY = "nd-authz-gen";

export type GenerationStore = {
  // キーが無ければ 0。localStorage が例外を投げるか、値が 0 以上の整数でなければ null（読めない）
  read(): number | null;
  write(value: number): void;
};

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;

/** @internal */
export function generationStoreOf(storage: () => Storage | null): GenerationStore {
  return {
    read() {
      try {
        const store = storage();
        if (store === null) return null;
        const raw = store.getItem(AUTHZ_GENERATION_KEY);
        if (raw === null) return 0;
        return /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
      } catch {
        return null;
      }
    },
    write(value) {
      try {
        storage()?.setItem(AUTHZ_GENERATION_KEY, String(value));
      } catch {
        // 書けなければ、読む側が読めない世代として保留の表示を出す
      }
    },
  };
}

// フロントの localStorage。window の無い環境（Node のテスト）では読めない世代になる
export const localGeneration = (): GenerationStore =>
  generationStoreOf(() => (typeof window === "undefined" ? null : window.localStorage));

// 端末のデータベースに書けない失効の合図。ほかの書き手と同じ排他ロックの中で 1 つ進める
export async function bumpGeneration(store: GenerationStore): Promise<number> {
  return await withAuthzLock("exclusive", async () => {
    const next = (store.read() ?? 0) + 1;
    store.write(next);
    return next;
  });
}

// 見える対象の記録に書く世代。表示の確かめ直しが要る変更（changed）なら localStorage の世代と記録の世代の
// 大きい方の次にし、保存の後に localStorage へ書く。要らなければ進めない。seen は一覧を読み始める前に読んだ
// 世代で、全ページを読み切った記録はそこまでの失効を反映しているとみなす。記録の世代は localStorage の世代を
// 超えないようにする（超えたままだと、メモリの保留が進めた世代を記録の世代が覆ってしまう）
export function nextGeneration(o: {
  prev: number;
  current: number | null;
  changed: boolean;
  seen?: number | null;
}): number {
  if (o.changed) return Math.max(o.current ?? 0, o.prev) + 1;
  const base = Math.max(o.prev, o.seen ?? 0);
  return o.current === null ? base : Math.min(base, o.current);
}

import { APPROVAL_CATEGORIES } from "@nd-factory/contracts/rows/decisions";
import type { ListRow } from "../../app/operations.ts";

// 別々のセッションが同じ Pull Request を待つ依頼を 1 枚にまとめ、1 回の回答を両方へ届けるための見分け方
// （docs/nd-factory/detail/web-navigation.md の「承認待ち・問い合わせ」、#3610）。一覧・件数・回答が同じ鍵を使う

type Facts = Pick<ListRow<"approvals.list">, "project_id" | "gate" | "place" | "answerable" | "hold" | "unconfirmed" | "pr" | "material_digest">;

/**
 * まとめてよい依頼どうしで同じになる鍵。まとめない依頼は null。
 * 置き場（place）は PC の持ち主本人にだけ届くので、置き場のある依頼の持ち主はどれも自分である。PR の番号はリポジトリごとなので、リポジトリも比べる。
 * リリースの承認（本番へのマージを含む）は、すべて同じでも 1 件ずつ答える。今答えられない依頼と、PR か要約値の無い依頼もまとめない
 */
export function sameApprovalKey({ project_id, gate, place, answerable, hold, unconfirmed, pr, material_digest }: Facts): string | null {
  if (place === null || answerable !== true || hold != null || unconfirmed != null || pr == null || material_digest === undefined) return null;
  if (APPROVAL_CATEGORIES[gate] === "release") return null;
  return JSON.stringify([project_id, gate, place.repository.toLowerCase(), pr, material_digest]);
}

/** 鍵が同じものを、先に並ぶ 1 つにまとめる。others は、まとめたほかのもの */
export function foldSame<T>(items: readonly T[], keyOf: (item: T) => string | null): { first: T; others: T[] }[] {
  const byKey = new Map<string, { first: T; others: T[] }>();
  return items.flatMap((item) => {
    const key = keyOf(item);
    const found = key === null ? undefined : byKey.get(key);
    if (found !== undefined) {
      found.others.push(item);
      return [];
    }
    const card = { first: item, others: [] };
    if (key !== null) byKey.set(key, card);
    return [card];
  });
}

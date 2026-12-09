// 全部か無かの操作（allOrNothing）で、今回の書き込みを確定しなかったときの要素ごとの結果の組み立て。
// API の dispatch とダミーの送り手が、同じ規則で応答を組むようにここだけに置く。値を読むだけで、副作用を持たない。
// 応答の約束は docs/design/api.md の「本文は配列」の「アイテムごとか、全部か無か」の行にある。
// replayed は、確定済みのアイテム（前の要求で確定したアイテムの、同じ冪等キー・同じ中身の送り直しで、済みの行の結果を返すもの）の位置かを答える。
// 確定済みのアイテムには、ほかの要素の失敗によらず確定した結果をそのまま返す。409 not_applied に替えると、呼び出し元が「作られていない」と読み、
// 別のキーで作り直して 2 重に作りうるためである。今回の要素は失敗が 1 つでもあれば 1 つも確定しないため、失敗を含む応答の ok: true はどれも確定済みのアイテムである

// 今回確定しなかった要素の結果だけを to で置き換え、確定済みのアイテムの結果は残す
export function keepReplayed<R>(results: readonly R[], replayed: (element: number) => boolean, to: (result: R, element: number) => R): R[] {
  return results.map((r, element) => (replayed(element) ? r : to(r, element)));
}

// 確定済みでない要素が 1 つでも失敗していれば（ハンドラーの拒否・同じキーで中身の違う 422 など）、今回の書き込みをすべて確定しない。そのとき、
// 確定済みでない成功の結果を notApplied（409 not_applied）に替え、失敗の結果と確定済みのアイテムの結果は残した並びを返す。
// 確定済みでない要素に失敗が無ければ null（確定へ進む）
export function unappliedOnFailure<R>(results: readonly R[], isOk: (result: R) => boolean, replayed: (element: number) => boolean, notApplied: R): R[] | null {
  if (!results.some((r, element) => !replayed(element) && !isOk(r))) return null;
  return keepReplayed(results, replayed, (r) => (isOk(r) ? notApplied : r));
}

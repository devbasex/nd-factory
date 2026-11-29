// 全部か無かの操作（allOrNothing）で、今回の書き込みを確定しなかったときの要素ごとの結果の組み立て。
// API の dispatch とダミーの送り手が、同じ規則で応答を組むようにここだけに置く。値を読むだけで、副作用を持たない。
// replayed は、前の要求で確定した結果（冪等の鍵の再送）を返す要素の位置かを答える。その結果は、ほかの要素の失敗によらずそのまま返す

// 今回確定しなかった要素の結果だけを to で置き換え、再送の結果は残す
export function keepReplayed<R>(results: readonly R[], replayed: (element: number) => boolean, to: (result: R, element: number) => R): R[] {
  return results.map((r, element) => (replayed(element) ? r : to(r, element)));
}

// 再送でない要素が 1 つでも失敗していれば、今回の書き込みをすべて確定しない。そのとき、再送でない成功の結果を notApplied（409 not_applied）に替え、
// 失敗の結果と再送の結果は残した並びを返す。再送でない要素に失敗が無ければ null（確定へ進む）
export function unappliedOnFailure<R>(results: readonly R[], isOk: (result: R) => boolean, replayed: (element: number) => boolean, notApplied: R): R[] | null {
  if (!results.some((r, element) => !replayed(element) && !isOk(r))) return null;
  return keepReplayed(results, replayed, (r) => (isOk(r) ? notApplied : r));
}

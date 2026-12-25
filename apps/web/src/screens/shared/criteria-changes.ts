// 前に承認した受け入れ条件と、今の受け入れ条件の違い（docs/nd-factory/detail/decisions.md の「要求の承認の資料」、#2559）。
// 資料の条件は文だけで番号を持たないので、「変えた」は文の近さで見分ける

/** これ以上近い文の組を、同じ条件を変えたものとみなす（0〜1） */
const SAME_CRITERION = 0.5;

export type CriteriaChanges = {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly { readonly before: string; readonly after: string }[];
};

/** 隣り合う 2 字の集まり */
const pairsOf = (text: string): Set<string> => {
  const chars = [...text];
  return new Set(chars.slice(1).map((char, index) => `${chars[index]}${char}`));
};

/** 2 つの文に共通する 2 字の割合（Dice 係数） */
function similarity(a: Set<string>, b: Set<string>): number {
  const total = a.size + b.size;
  return total === 0 ? 0 : (2 * [...a].filter((pair) => b.has(pair)).length) / total;
}

/** 足した・消した・変えた条件。同じ文の条件と、並びの順だけの違いは含めない。近い組から順に「変えた」に当て、1 つの条件は 1 つの組にだけ入れる */
export function criteriaChanges(approved: readonly string[], current: readonly string[]): CriteriaChanges {
  const removed = approved.filter((text) => !current.includes(text)).map((text) => ({ text, pairs: pairsOf(text) }));
  const added = current.filter((text) => !approved.includes(text)).map((text) => ({ text, pairs: pairsOf(text) }));
  const close = removed
    .flatMap((before) => added.map((after) => ({ before, after, score: similarity(before.pairs, after.pairs) })))
    .filter(({ score }) => score >= SAME_CRITERION)
    .sort((a, b) => b.score - a.score);
  const matched = new Map<(typeof added)[number], (typeof removed)[number]>();
  const used = new Set<(typeof removed)[number]>();
  for (const { before, after } of close) {
    if (used.has(before) || matched.has(after)) continue;
    used.add(before);
    matched.set(after, before);
  }
  return {
    added: added.filter((after) => !matched.has(after)).map(({ text }) => text),
    removed: removed.filter((before) => !used.has(before)).map(({ text }) => text),
    changed: added.flatMap((after) => {
      const before = matched.get(after);
      return before === undefined ? [] : [{ before: before.text, after: after.text }];
    }),
  };
}

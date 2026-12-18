// 未検証のリスクの並びを、同じ文ごとにまとめる。NDF は含む PR ごとに「#<番号>: <文>」の行を出すので、番号を除いた文が同じ行を 1 つにする。
// 並びは、それぞれの文が初めて出た順

export type RiskGroup = { readonly text: string; readonly lines: readonly string[] };

// 行の先頭の「#<番号>: 」。無ければ行のまま
const textOf = (line: string): string => /^#\d+: (.+)$/su.exec(line)?.[1] ?? line;

export function groupRisks(lines: readonly string[]): RiskGroup[] {
  const groups = new Map<string, string[]>();
  for (const line of lines) {
    const text = textOf(line);
    groups.set(text, [...(groups.get(text) ?? []), line]);
  }
  return [...groups].map(([text, grouped]) => ({ text, lines: grouped }));
}

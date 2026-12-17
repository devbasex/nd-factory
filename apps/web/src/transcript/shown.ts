import type { DisplayUnit } from "./types.ts";

// 会話の流れに描く単位を選ぶ（docs/nd-factory/detail/local-conversation.md の「内部の行と思考」）。Claude Code の対話の画面に合わせ、
// 既定では内部の行と思考を出さない。本文が空の思考は、切り替えを入れても出さない。描くときだけに使い、元の単位の並びは変えない
// （動いていることの表示や送った文の照合は、元の並びを読む）

/** detail は、内部の行と本文のある思考も出す切り替え */
export function shownUnits(units: readonly DisplayUnit[], detail: boolean): readonly DisplayUnit[] {
  const shown: DisplayUnit[] = [];
  for (const unit of units) {
    const next = shownUnit(unit, detail);
    if (next === null) continue;
    const tail = shown.at(-1);
    // 隠した内部の行だけで分かれていた単位は、間に何も無いときと同じく 1 つにまとめる（foldEntries のまとめ方と同じ）
    if (tail?.kind === "sidechain" && next.kind === "sidechain" && tail.agentId === next.agentId) {
      shown[shown.length - 1] = { ...tail, units: shownUnits([...tail.units, ...next.units], detail), source: { lines: [...tail.source.lines, ...next.source.lines] } };
    } else if (tail?.kind === "compact" && next.kind === "compact" && tail.summary === null && next.summary !== null && next.source.lines.length === 1) {
      shown[shown.length - 1] = { ...tail, summary: next.summary, source: { lines: [...tail.source.lines, ...next.source.lines] } };
    } else {
      shown.push(next);
    }
  }
  return shown;
}

// 出さない単位は null。思考を除いて中身の残らない応答も出さない
function shownUnit(unit: DisplayUnit, detail: boolean): DisplayUnit | null {
  if (unit.kind === "internal") return detail ? unit : null;
  if (unit.kind === "sidechain") {
    const units = shownUnits(unit.units, detail);
    return units.length === 0 && unit.units.length > 0 ? null : { ...unit, units };
  }
  if (unit.kind !== "assistant") return unit;
  const blocks = unit.blocks.filter((block) => block.type !== "thinking" || (detail && block.text !== ""));
  if (blocks.length === unit.blocks.length) return unit;
  return blocks.length === 0 ? null : { ...unit, blocks };
}

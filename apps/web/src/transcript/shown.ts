import { hasNews } from "@nd-factory/contracts/secrets-notice";
import { isAgentCall } from "./fold.ts";
import { isDevelopmentConfirmationCall } from "./development-confirmation.ts";
import { isDevelopmentProgressCall } from "./development-progress.ts";
import { isRequirementsCall } from "./requirements-draft.ts";
import { isSafetyCall } from "./safety.ts";
import type { AssistantBlock, AssistantUnit, DisplayUnit, ImageRef } from "./types.ts";

// 会話の流れに描く単位を選ぶ（docs/nd-factory/detail/local-conversation.md の「内部の行と思考」）。Claude Code の対話の画面に合わせ、
// 既定では内部の行と思考を出さない。本文が空の思考は、切り替えを入れても出さない。描くときだけに使い、元の単位の並びは変えない
// （動いていることの表示や送った文の照合は、元の並びを読む）

/**
 * detail は、内部の行と本文のある思考も出す切り替え。入れたときは何も隠さないので、ツールの実行もまとめない。
 * safetyCards は、守りの検査の結果をカードで出すか（トグル guide.safety_check）。出さなければ、ほかのツールの実行と同じくまとめる。
 * learnCards は、学ぶ問いのカードで出す呼び出しの ID（ビギナーモードでだけ渡る）
 */
export function shownUnits(units: readonly DisplayUnit[], detail: boolean, safetyCards = false, learnCards?: ReadonlySet<string>): readonly DisplayUnit[] {
  const visible = visibleUnits(units, detail);
  const isLearnCard = (block: AssistantBlock) => block.type === "tool_use" && learnCards?.has(block.id) === true;
  return detail ? visible : groupTools(visible, (block) => isGrouped(block) && !(safetyCards && isSafetyCall(block)) && !isLearnCard(block));
}

function visibleUnits(units: readonly DisplayUnit[], detail: boolean): readonly DisplayUnit[] {
  const shown: DisplayUnit[] = [];
  for (const unit of units) {
    const next = shownUnit(unit, detail);
    if (next === null) continue;
    const tail = shown.at(-1);
    // 隠した内部の行だけで分かれていた単位は、間に何も無いときと同じく 1 つにまとめる（foldEntries のまとめ方と同じ）
    if (tail?.kind === "sidechain" && next.kind === "sidechain" && tail.agentId === next.agentId) {
      shown[shown.length - 1] = { ...tail, units: visibleUnits([...tail.units, ...next.units], detail), source: { lines: [...tail.source.lines, ...next.source.lines] } };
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
  // 前に知らせたシークレットを渡し直しただけの知らせは、切り替えを入れても出さない
  if (unit.kind === "secrets_notice") return hasNews(unit) ? unit : null;
  if (unit.kind === "sidechain") {
    const units = visibleUnits(unit.units, detail);
    return units.length === 0 && unit.units.length > 0 ? null : { ...unit, units };
  }
  if (unit.kind !== "assistant") return unit;
  const blocks = unit.blocks.filter((block) => block.type !== "thinking" || (detail && block.text !== ""));
  if (blocks.length === unit.blocks.length) return unit;
  return blocks.length === 0 ? null : { ...unit, blocks };
}

/** Claude が Read で開いた画像を、パスから引く表。同じパスを開き直したら、後のものにする */
export function readImagesOf(units: readonly DisplayUnit[]): ReadonlyMap<string, ImageRef> {
  const images = new Map<string, ImageRef>();
  for (const block of units.flatMap((unit) => (unit.kind === "assistant" ? unit.blocks : []))) {
    if (block.type !== "tool_use" || block.name !== "Read") continue;
    const path = (block.input as { file_path?: unknown } | null)?.file_path;
    const image = block.result?.parts.find((part) => part.type === "image");
    if (typeof path === "string" && image !== undefined) images.set(path, image.ref);
  }
  return images;
}

/** 問い（AskUserQuestion）の呼び出しか */
export function isQuestionCall(block: AssistantBlock): boolean {
  return block.type === "tool_use" && block.name === "AskUserQuestion";
}

// 1 行にまとめるツールの実行か。サブエージェントと問いと要件の案と渡すものの確認と進みは、自分のカードで出す（守りの検査の結果は、トグルを見て shownUnits が除く）
function isGrouped(block: AssistantBlock): boolean {
  return block.type === "tool_use" && !isAgentCall(block) && !isQuestionCall(block) && !isRequirementsCall(block) && !isDevelopmentConfirmationCall(block) && !isDevelopmentProgressCall(block);
}

type Grouped = (block: AssistantBlock) => boolean;

// 応答を、まとめるツールの実行だけの部分と、それ以外の部分に、出た順のまま分ける
function splitTools(unit: AssistantUnit, grouped: Grouped): readonly AssistantUnit[] {
  if (!unit.blocks.some(grouped)) return [unit];
  const asks = unit.blocks.some(isQuestionCall);
  const parts: { start: number; blocks: AssistantBlock[] }[] = [];
  unit.blocks.forEach((block, i) => {
    const tail = parts.at(-1);
    if (tail !== undefined && grouped(tail.blocks[0]!) === grouped(block)) tail.blocks.push(block);
    else parts.push({ start: i, blocks: [block] });
  });
  return parts.map(({ start, blocks }) => ({ ...unit, key: start === 0 ? unit.key : `${unit.key}:${start}`, ...(asks ? { asks } : {}), blocks }));
}

// 続いたツールの実行を 1 つの単位にまとめる。1 件だけでもまとめ、次の実行が始まっても行の形と鍵を変えない
function groupTools(units: readonly DisplayUnit[], grouped: Grouped): readonly DisplayUnit[] {
  const shown: DisplayUnit[] = [];
  for (const unit of units.flatMap<DisplayUnit>((each) => (each.kind === "assistant" ? splitTools(each, grouped) : [each]))) {
    const tail = shown.at(-1);
    if (unit.kind === "sidechain") shown.push({ ...unit, units: groupTools(unit.units, grouped) });
    else if (unit.kind !== "assistant" || !unit.blocks.some(grouped)) shown.push(unit);
    else if (tail?.kind === "tool_group") shown[shown.length - 1] = { ...tail, units: [...tail.units, unit] };
    else shown.push({ kind: "tool_group", key: `T${unit.key}`, at: unit.at, units: [unit] });
  }
  return shown;
}

import type { EditorFileTarget } from "@nd-factory/core/editor-relay";
import { EditorFileButton } from "../local/editor-open.tsx";
import { diffLineKind } from "../local/text-fold.ts";

/**
 * 差分の行。行ごとに色を付け、中の文字は文字のまま出す（HTML として解釈しない）。
 * files は、行の位置ごとの開くファイルと行で、その行（ファイルの名前の行）をエディターのパネルで開くボタンにする
 */
export function DiffText({ text, files }: { text: string; files?: ReadonlyMap<number, EditorFileTarget> }) {
  return text.split("\n").map((line, i) => (
    <span key={i} className="nd-diff-line" data-kind={diffLineKind(line)}>
      <EditorFileButton target={files?.get(i) ?? null}>{line}</EditorFileButton>
      {"\n"}
    </span>
  ));
}

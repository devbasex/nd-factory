import { diffLineKind } from "../local/text-fold.ts";

/** 差分の行。行ごとに色を付け、中の文字は文字のまま出す（HTML として解釈しない） */
export function DiffText({ text }: { text: string }) {
  return text.split("\n").map((line, i) => (
    <span key={i} className="nd-diff-line" data-kind={diffLineKind(line)}>
      {line}
      {"\n"}
    </span>
  ));
}

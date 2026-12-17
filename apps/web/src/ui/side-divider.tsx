import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { clampWidth, type WidthRange } from "./side-width.ts";

export type SideDividerProps = {
  // 分割線を置く、ペインの縁。left は左ペインの右端、right は右のペインの左端に置き、ドラッグと矢印キーの向きが決まる
  side: "left" | "right";
  labelKey: MessageKey;
  // 幅を変えるペインの要素の ID
  controls: string;
  width: number;
  range: WidthRange;
  // ドラッグの途中の幅。離すか取り消されたら null
  onDrag: (width: number | null) => void;
  // 決まった幅
  onWidth: (width: number) => void;
  // 既定の幅に戻す
  onReset: () => void;
};

// 矢印キー 1 回で動かす幅（px）
const KEY_STEP = 16;

// 左右のペインの分割線。ペインの今の幅から動かす
export function SideDivider({ side, labelKey, controls, width, range, onDrag, onWidth, onReset }: SideDividerProps) {
  const { t } = useI18n();
  const drag = useRef<{ startX: number; startWidth: number; width: number | null } | null>(null);
  // 狭い画面では覚えた幅より細く描く（ui.css の --nd-side・--nd-panel-space）ので、描いている幅から動かす
  const drawnWidth = () => document.getElementById(controls)!.getBoundingClientRect().width;
  // 右へ 1 px 動かしたときに広がる幅
  const grow = side === "left" ? 1 : -1;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startX: event.clientX, startWidth: drawnWidth(), width: null };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current === null || event.clientX === drag.current.startX && drag.current.width === null) return;
    drag.current.width = clampWidth(range, drag.current.startWidth + grow * (event.clientX - drag.current.startX));
    onDrag(drag.current.width);
  };
  // 離したとき・取り消されたとき・閉じて消えたときのどれでも届く
  const onLostPointerCapture = () => {
    const moved = drag.current?.width ?? null;
    drag.current = null;
    onDrag(null);
    if (moved !== null) onWidth(moved);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const from = drawnWidth();
    const next = { ArrowLeft: from - grow * KEY_STEP, ArrowRight: from + grow * KEY_STEP, Home: range.min, End: range.max }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onWidth(clampWidth(range, next));
  };

  return (
    <div
      className="nd-side-divider"
      data-side={side}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t(labelKey)}
      aria-controls={controls}
      aria-valuemin={range.min}
      aria-valuemax={range.max}
      aria-valuenow={width}
      aria-valuetext={`${width} px`}
      title={t("frame.side.resizeHint")}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onLostPointerCapture={onLostPointerCapture}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}

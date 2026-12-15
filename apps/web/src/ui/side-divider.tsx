import { type KeyboardEvent, type PointerEvent, useRef } from "react";
import { useI18n } from "../i18n/context.ts";
import { clampSideWidth, SIDE_WIDTH } from "./side-width.ts";

export type SideDividerProps = {
  width: number;
  // ドラッグの途中の幅。離すか取り消されたら null
  onDrag: (width: number | null) => void;
  // 決まった幅
  onWidth: (width: number) => void;
};

// 矢印キー 1 回で動かす幅（px）
const KEY_STEP = 16;

// 左ペインの右端の分割線。左ペインの中に置き、親の今の幅から動かす
export function SideDivider({ width, onDrag, onWidth }: SideDividerProps) {
  const { t } = useI18n();
  const drag = useRef<{ startX: number; startWidth: number; width: number | null } | null>(null);
  // 狭い画面では覚えた幅より細く描く（ui.css の --nd-side）ので、描いている幅から動かす
  const drawnWidth = (divider: HTMLElement) => divider.parentElement!.getBoundingClientRect().width;

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { startX: event.clientX, startWidth: drawnWidth(event.currentTarget), width: null };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current === null || event.clientX === drag.current.startX && drag.current.width === null) return;
    drag.current.width = clampSideWidth(drag.current.startWidth + event.clientX - drag.current.startX);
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
    const from = drawnWidth(event.currentTarget);
    const next = { ArrowLeft: from - KEY_STEP, ArrowRight: from + KEY_STEP, Home: SIDE_WIDTH.min, End: SIDE_WIDTH.max }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    onWidth(clampSideWidth(next));
  };

  return (
    <div
      className="nd-side-divider"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t("frame.side.resize")}
      aria-controls="side"
      aria-valuemin={SIDE_WIDTH.min}
      aria-valuemax={SIDE_WIDTH.max}
      aria-valuenow={width}
      aria-valuetext={`${width} px`}
      title={t("frame.side.resizeHint")}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onLostPointerCapture={onLostPointerCapture}
      onDoubleClick={() => onWidth(SIDE_WIDTH.default)}
      onKeyDown={onKeyDown}
    />
  );
}

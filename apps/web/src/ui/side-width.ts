// 左ペインとサブペインの幅（px）の下限・上限・既定と、丸め方。左ペインは tokens.json の値と同じにする（単体テストが照合する）

type WidthRange = { min: number; max: number };

/** 左ペイン。既定は size.side */
export const SIDE_WIDTH = { min: 200, max: 480, default: 270 } as const satisfies WidthRange & { default: number };

/** サブペイン。上限は置く場所の広さで決まる */
export const PANEL_WIDTH = { min: 280, max: Number.POSITIVE_INFINITY, default: 360 } as const satisfies WidthRange & { default: number };

/** 下限と上限に収めた、整数の幅。上限が下限より小さいときは下限にする（CSS の min-width と同じ） */
export const clampWidth = ({ min, max }: WidthRange, width: number): number => Math.round(Math.max(min, Math.min(max, width)));

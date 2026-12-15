// 左ペインの幅（px）。既定は tokens.json の size.side と同じ値（単体テストが照合する）
export const SIDE_WIDTH = { min: 200, max: 480, default: 270 } as const;

/** 下限と上限に収めた、整数の幅 */
export const clampSideWidth = (width: number): number => Math.round(Math.min(SIDE_WIDTH.max, Math.max(SIDE_WIDTH.min, width)));

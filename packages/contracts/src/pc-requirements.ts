// セッションを始める PC に要る条件の値（issues/3954/design.md の「空き容量の下限」）。
// nd ランタイム（起動の判断と、登録の前の確認）とフロント（「用意するもの」の案内）が同じ値を読む

/** ボリュームの一部だけをマウントできる最初の Docker */
export const DOCKER_MIN_MAJOR = 26;

/** これより小さいディスクでは、停止の下限をディスクの大きさの比で下げる（GB） */
export const SMALL_DISK_GB = 256;
/** 停止の下限。小さくないディスクの空きがこれを下回ると、新しいセッションを始められない（GB） */
export const STOP_FLOOR_GB = 20;
/** 予備タンクの大きさ（GB） */
export const RESERVE_GB = 5;
/** 予備タンクを作った後に、停止の下限より多く残す空き（GB） */
export const RESERVE_MARGIN_GB = 5;
/** 最初のセッションを始めるのに要る空き（GB）。小さいディスクでは、これより少なくて済む */
export const START_FREE_GB = STOP_FLOOR_GB + RESERVE_GB + RESERVE_MARGIN_GB;

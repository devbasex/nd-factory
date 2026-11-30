import { resolve } from "node:path";

// 待ち時間の記録のファイルの置き場と形。全体の始め（timings-setup.ts）・各ワーカー（measure.ts）・
// レポーター（timings-reporter.ts）・全体の終わり（merge-timings.ts）が同じ形を読み書きする

export type NetworkSetting = { latencyMs: number; downloadBytesPerSec: number; uploadBytesPerSec: number };

export type Shard = { current: number; total: number };

export type TimingsScope = "full" | "partial";

/** 全体の始めに書く、今回の実行の記録 */
export type RunInfo = {
  run: string;
  ciRun: string | null;
  scope: TimingsScope;
  shard: Shard | null;
  // CLI の絞り（--last-failed・--project・--grep・--grep-invert・ファイルの指定）のうち、付いていたもの
  filters: string[];
};

/** ワーカーが書く 1 件の待ち時間 */
export type TimingRecord = {
  run: string;
  ciRun: string | null;
  shard: Shard | null;
  project: string;
  worker: number;
  scene: string;
  ms: number;
  setting: NetworkSetting;
};

/** レポーターが書く、今回の実行が受け持った手数の目標の組 */
export type Scheduled = { run: string; pairs: { scene: string; project: string }[] };

export const TIMINGS_DIR = resolve(import.meta.dirname, "../../test-results/timings");
export const TIMINGS_FILE = resolve(import.meta.dirname, "../../test-results/timings.json");
export const RUN_FILE = "run.json";
export const SCHEDULED_FILE = "scheduled.json";

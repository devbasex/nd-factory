import { appendFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeLogFields, RuntimeLogName } from "@nd-factory/contracts/runtime-log";
import { createLogger, errorNameOf } from "@nd-factory/core/log";
import { orMissing } from "./state.ts";
import { LOG_DIR } from "./status.ts";

// nd ランタイムのログ。状態ディレクトリの `logs/` に、日付ごとのファイル（`nd-runtime-<YYYY-MM-DD>.log`）へ 1 行の JSON で足し、
// 7 日・合計 10 MB で回す。値の伏せ字は `createLogger`（packages/core）の規則をそのまま使う。
// 呼ぶ側は会話の中身・token・proof・会話ログのパスを渡さない（読まなかった理由は種類だけ）

const KEEP_MS = 7 * 86_400_000;
const TOTAL_MAX_BYTES = 10 * 1024 * 1024;
/** 1 つのファイルの上限。超えたら番号の付いた次のファイルへ移る */
const FILE_MAX_BYTES = 5 * 1024 * 1024;
const LOG_NAME = /^nd-runtime-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log$/;

/** 1 行を書く関数。書ける名前と項目は、行の対応表（packages/contracts/src/runtime-log.ts）が決める。行を足すときは、先に表へ種類・出す範囲・出す項目を書く */
export type RuntimeLog = <N extends RuntimeLogName>(name: N, fields?: RuntimeLogFields<N>) => void;
/** 重さごとの書き手 */
export type LogWriter = { readonly info: RuntimeLog; readonly warn: RuntimeLog; readonly error: RuntimeLog };
/** ログを書けなかったかを持つロガー（`nd-runtime status` の「ログを書けません」） */
export type RuntimeLogger = LogWriter & { failed(): boolean };

/** ログに書く誤りの名前。失敗のコード（`ENOENT` など）があればそれ、無ければ誤りの型の名前。文はパスや中身を含みうるので使わない */
export function failureNameOf(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : errorNameOf(error);
}

/** `logs/` の下の、変更の時刻が 7 日より前のファイルを消し、残りの合計が 10 MB を超えていれば古いファイルから消す */
export async function rotateLogs(dir: string, nowMs: number): Promise<void> {
  const logs = join(dir, LOG_DIR);
  let names: string[];
  try {
    names = await readdir(logs);
  } catch {
    return;
  }
  const files: { path: string; mtimeMs: number; size: number }[] = [];
  for (const name of names) {
    if (!LOG_NAME.test(name)) continue;
    const path = join(logs, name);
    const info = await stat(path).catch(() => null);
    if (info === null || !info.isFile()) continue;
    if (nowMs - info.mtimeMs > KEEP_MS) {
      await rm(path, { force: true });
      continue;
    }
    files.push({ path, mtimeMs: info.mtimeMs, size: info.size });
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = files.reduce((sum, f) => sum + f.size, 0);
  for (const file of files) {
    if (total <= TOTAL_MAX_BYTES) break;
    await rm(file.path, { force: true });
    total -= file.size;
  }
}

/** 残っているログのファイルを、書いた順（日付と番号の順）に返す */
export async function logFiles(dir: string): Promise<{ readonly path: string; readonly date: string }[]> {
  const logs = join(dir, LOG_DIR);
  const names = await orMissing(readdir(logs), []);
  return names
    .flatMap((name) => {
      const [, date, index] = LOG_NAME.exec(name) ?? [];
      return date === undefined ? [] : [{ path: join(logs, name), date, index: Number(index ?? 0) }];
    })
    .sort((a, b) => (a.date === b.date ? a.index - b.index : a.date < b.date ? -1 : 1));
}

const dateOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const fileName = (date: string, index: number): string => (index === 0 ? `nd-runtime-${date}.log` : `nd-runtime-${date}.${index}.log`);

/**
 * `rotateLogs` を呼んでから、今日のファイルに 1 行の JSON を足す書き手を `createLogger` に渡して返す。
 * 日付が変わったとき・ファイルが 5 MB を超えるときに次のファイルへ移り、`rotateLogs` を呼ぶ。書けなくても投げない
 */
export function openLog(dir: string, now: () => number): RuntimeLogger {
  const logs = join(dir, LOG_DIR);
  let failed = false;
  const rotate = (): void => void rotateLogs(dir, now()).catch(() => undefined);
  let current = { date: "", index: 0, size: 0 };

  /** 今日のファイルのうち、番号の最も大きいものとその大きさから続ける */
  const resume = (date: string): void => {
    let index = 0;
    try {
      for (const name of readdirSync(logs)) {
        const match = new RegExp(`^nd-runtime-${date}(?:\\.(\\d+))?\\.log$`).exec(name);
        if (match !== null) index = Math.max(index, Number(match[1] ?? 0));
      }
    } catch {
      // 無いディレクトリは、書くときに作る
    }
    let size = 0;
    try {
      size = statSync(join(logs, fileName(date, index))).size;
    } catch {
      // まだ無いファイルは 0 バイトから始める
    }
    current = { date, index, size };
  };

  const sink = (line: string): void => {
    const date = dateOf(now());
    const bytes = Buffer.byteLength(line) + 1;
    if (date !== current.date) {
      resume(date);
      rotate();
    }
    if (current.size > 0 && current.size + bytes > FILE_MAX_BYTES) {
      current = { date, index: current.index + 1, size: 0 };
      rotate();
    }
    try {
      mkdirSync(logs, { recursive: true, mode: 0o700 });
      appendFileSync(join(logs, fileName(date, current.index)), `${line}\n`, { mode: 0o600 });
      current.size += bytes;
      failed = false;
    } catch (error) {
      failed = true;
      throw error;
    }
  };

  rotate();
  const logger = createLogger({ request_id: `run-${process.pid}`, fn: "nd-runtime", endpoint: "run" }, sink);
  return { ...logger, failed: () => failed };
}

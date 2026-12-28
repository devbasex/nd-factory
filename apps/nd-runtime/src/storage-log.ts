import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { STORAGE_LOG_MAX, storageLogLine, type StorageLogLine } from "@nd-factory/contracts/rows/local";
import { z } from "zod";
import { readTextOrNull, writeSmall } from "./state.ts";
import { dateOf, historyFile } from "./storage.ts";

// 推移の記録のうち、サーバーへ送る行を読む（docs/nd-factory/disk-space.md の「切断の間とつながり直した後」）。送るのは、サーバーに届かない間に測った空きと、
// 段階の変わり目・片付け・OS の通知・スリープの出来事だけ。送り終えた所（日付とバイトの位置）を `storage/` に覚え、送れなかった分は次に送る

const CURSOR_FILE = join("storage", "log-sent.json");
const DAY_MS = 86_400_000;
/** 0 時を過ぎてから、前の日のファイルに書き足されなくなったとみるまで（日をまたいだ測りの書き込みを待つ） */
const DAY_SETTLE_MS = 10 * 60_000;

export const cursorSchema = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), offset: z.int().min(0) });
type LogCursor = z.infer<typeof cursorSchema>;
type LogBatch = { readonly lines: StorageLogLine[]; readonly cursor: LogCursor };

const nextDate = (date: string): string => dateOf(Date.parse(`${date}T00:00:00.000Z`) + DAY_MS);

/** 推移の記録の 1 行を、送る行にする。送らない行（つながっている間の空き・内訳）と、読めない行は null */
export function logLineOf(text: string): StorageLogLine | null {
  let row: unknown;
  try {
    row = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof row !== "object" || row === null) return null;
  const line = row as Record<string, unknown>;
  if (line["type"] === "sample") {
    if (line["offline"] !== true) return null;
    return storageLogLine.safeParse({ type: "sample", at: line["at"], free_bytes: line["free_bytes"], total_bytes: line["total_bytes"], stage: line["stage"] }).data ?? null;
  }
  return line["type"] === "breakdown" ? null : (storageLogLine.safeParse(row).data ?? null);
}

export type StorageLogSender = {
  /** 次に送る行と、送り終えたら覚える位置。送るものが無ければ null */
  next(): Promise<LogBatch | null>;
  /** サーバーが受けた。位置を覚える */
  seen(cursor: LogCursor): Promise<void>;
};

export function createStorageLogSender(deps: { readonly dir: string; readonly now: () => number }): StorageLogSender {
  let cursor: LogCursor | null = null;
  const save = async (next: LogCursor): Promise<void> => {
    cursor = next;
    // 満杯で書けなければ覚えるのはメモリだけにし、起こし直したら同じ行をもう一度送る（同じ行が 2 度届いても、知らせは変わらない）
    await writeSmall(join(deps.dir, CURSOR_FILE), JSON.stringify(next));
  };
  const load = async (): Promise<LogCursor> => {
    if (cursor !== null) return cursor;
    const saved = cursorSchema.safeParse(JSON.parse((await readTextOrNull(join(deps.dir, CURSOR_FILE)).catch(() => null)) ?? "null")).data;
    if (saved !== undefined) return (cursor = saved);
    // 初めて動く版では、前からある記録を送らず、今から後を送る
    const today = dateOf(deps.now());
    const size = await stat(historyFile(deps.dir, today)).then(
      (s) => s.size,
      () => 0,
    );
    await save({ date: today, offset: size });
    return { date: today, offset: size };
  };

  return {
    next: async () => {
      const start = await load();
      let at = start;
      const lines: StorageLogLine[] = [];
      const today = dateOf(deps.now());
      for (;;) {
        const buffer = await readFile(historyFile(deps.dir, at.date)).catch(() => Buffer.alloc(0));
        let offset = at.offset;
        while (lines.length < STORAGE_LOG_MAX) {
          const end = buffer.indexOf(0x0a, offset);
          // 書きかけの行は、書き終わるまで読まない
          if (end < 0) break;
          const line = logLineOf(buffer.subarray(offset, end).toString("utf8"));
          if (line !== null) lines.push(line);
          offset = end + 1;
        }
        at = { date: at.date, offset };
        const settled = at.date < today && deps.now() >= Date.parse(`${nextDate(at.date)}T00:00:00.000Z`) + DAY_SETTLE_MS;
        if (lines.length >= STORAGE_LOG_MAX || !settled || buffer.indexOf(0x0a, offset) >= 0) break;
        at = { date: nextDate(at.date), offset: 0 };
      }
      if (lines.length > 0) return { lines, cursor: at };
      // 送る行が無くても、読み進めた所は覚える
      if (at.date !== start.date || at.offset !== start.offset) await save(at);
      return null;
    },
    seen: async (next) => await save(next),
  };
}

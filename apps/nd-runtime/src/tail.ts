import { createHash } from "node:crypto";
import { constants, watch, type FSWatcher } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { CHUNK_LIMIT, TAIL_BYTES } from "@nd-factory/contracts/machine-endpoint";
import { isErrno } from "./state.ts";

// 会話ログのバイト列を読む部分。改行の位置だけを見て、行の中身（JSON）は読まない（設計書の決定 4）。
// 会話ログには書かない（読み取りだけで開く）

export type ReadChunkResult = { bytes: Uint8Array; size: number } | { shrunk: true; size: number } | null;

const O_NOFOLLOW = constants.O_NOFOLLOW;
const NEWLINE = 0x0a;

/**
 * `offset` から最大 256 KB を読む。改行があれば最後の改行までを返す。改行が無く 256 KB を読めたら、その 256 KB を返す（長い行をバイトで切る）。
 * 改行が無く 256 KB に満たなければ `null`（行の途中なので次の変化を待つ）。ファイルが `offset` より短い・消えたときは `shrunk`。
 * `end` を渡すと、ファイルがそれより大きくても `end` の手前までしか読まない（終わった会話ログの送る範囲の終端）
 */
export async function readChunk(path: string, offset: number, end?: number): Promise<ReadChunkResult> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | O_NOFOLLOW);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return { shrunk: true, size: 0 };
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (size < offset) return { shrunk: true, size };
    const want = Math.min(CHUNK_LIMIT, Math.min(size, end ?? size) - offset);
    if (want <= 0) return null;
    const buffer = Buffer.alloc(want);
    const { bytesRead } = await handle.read(buffer, 0, want, offset);
    const read = buffer.subarray(0, bytesRead);
    const lastNewline = read.lastIndexOf(NEWLINE);
    if (lastNewline >= 0) return { bytes: new Uint8Array(read.subarray(0, lastNewline + 1)), size };
    if (bytesRead >= CHUNK_LIMIT) return { bytes: new Uint8Array(read), size };
    return null;
  } finally {
    await handle.close();
  }
}

/** `end` の直前の 4,096 バイト（`end` が 4,096 より小さければ 0 からの全部）の SHA-256。`end` が 0 なら空の文字列 */
export async function tailDigest(path: string, end: number): Promise<string> {
  if (end <= 0) return "";
  const handle = await open(path, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const start = Math.max(0, end - TAIL_BYTES);
    const buffer = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return sha256Hex(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 新しい会話ログが、前の会話ログの送信済みの範囲をそのまま頭に持つか。大きさが `prev.offset` 以上で、
 * `tailDigest(path, prev.offset)` が `prev.tailSha256` と等しければ真。読めなければ偽
 */
export async function continuesFrom(path: string, prev: { offset: number; tailSha256: string }): Promise<boolean> {
  try {
    const { size } = await stat(path);
    if (size < prev.offset) return false;
    return (await tailDigest(path, prev.offset)) === prev.tailSha256;
  } catch {
    return false;
  }
}

export type WatchOptions = {
  /** 大きさ・変更の時刻の確認の間隔（既定 1 秒。通知の来ない OS とファイルシステムのため） */
  pollMs?: number;
};

/** `fs.watch` の通知と、1 秒ごとの大きさと変更の時刻の確認で変化を通知する。解く関数を返す */
export function watchFiles(paths: readonly string[], onChange: () => void, opts: WatchOptions = {}): () => void {
  const watchers: FSWatcher[] = [];
  let stopped = false;
  const notify = (): void => {
    if (!stopped) onChange();
  };
  const add = (path: string, listener: (event: string, name: string | null) => void): void => {
    const watcher = watch(path, { persistent: false }, listener);
    watcher.on("error", () => undefined);
    watchers.push(watcher);
  };
  for (const path of paths) {
    try {
      add(path, notify);
    } catch {
      try {
        // まだ無いファイルは、現れたときと消えたときに気づけるよう、置き場のディレクトリでその名前だけを見る
        add(dirname(path), (_event, name) => {
          if (name === basename(path)) notify();
        });
      } catch {
        // 置き場も無いパスは、確認の間隔で見つかるのを待つ
      }
    }
  }
  const last = new Map<string, string>();
  let checking = false;
  const check = async (): Promise<void> => {
    if (checking) return;
    checking = true;
    try {
      let changed = false;
      for (const path of paths) {
        let signature = "missing";
        try {
          const info = await stat(path);
          signature = `${info.size}:${info.mtimeMs}:${info.ino}`;
        } catch {
          // 無い
        }
        const before = last.get(path);
        last.set(path, signature);
        if (before !== undefined && before !== signature) changed = true;
      }
      if (changed) notify();
    } finally {
      checking = false;
    }
  };
  void check();
  const timer = setInterval(() => void check(), opts.pollMs ?? 1_000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    for (const watcher of watchers) watcher.close();
  };
}

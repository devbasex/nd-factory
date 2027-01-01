import { createCipheriv, createHash } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RESERVE_GB, RESERVE_MARGIN_GB } from "@nd-factory/contracts/pc-requirements";
import { floorsOf } from "./storage.ts";

// 予備タンク（#1715。設計は docs/nd-factory/disk-space.md の「予備タンク」）。
// 測るファイルシステムの上に、実体のある決まった大きさのファイルを置き、Docker が満杯で止まったときだけ消して、Docker を起こす空きにする。
// 中身の無いファイル（スパースファイル）では空きを確保できないので、圧縮も重複の排除もできない中身で書き、実際の使用量（`blocks × 512`）で確かめる。
// 中身は秘密でも ID でもないので、乱数の生成器は使わず、AES-CTR の鍵の流れ（0 を暗号化した列）で作る

const GB = 1_000_000_000;
/** 予備タンクの大きさ */
const RESERVE_BYTES = RESERVE_GB * GB;
/** 作った後の空きが、停止の下限よりこれだけ多く残るときだけ作る */
const RESERVE_MARGIN_BYTES = RESERVE_MARGIN_GB * GB;
/** 書くかたまりの大きさ */
const CHUNK_BYTES = 16 * 1024 * 1024;
const RESERVE_FILE = "nd-reserve.bin";
/** 置いた場所の覚え。Docker が応えず測る場所を決められない間も、置いた予備タンクを見つけられるようにする */
const PLACE_FILE = "reserve.json";
const STORAGE_DIR = "storage";

/** 最初のコンテナを起動するのに要る空き（バイト）。停止の下限・余裕・これから作る予備タンクの和。予備タンクがもうあれば、その分は要らない */
export function startFreeBytes(totalBytes: number, reserved: boolean): number {
  return freeToReserve(totalBytes, reserved ? 0 : RESERVE_BYTES);
}

const freeToReserve = (totalBytes: number, sizeBytes: number): number => floorsOf(totalBytes).stop + RESERVE_MARGIN_BYTES + sizeBytes;

/** 予備タンクを作るのに、今の空きに足りない量（バイト）。0 なら作ってよい（作った後の空きが、停止の下限より 5 GB 以上多く残る） */
export function reserveShortBytes(freeBytes: number, totalBytes: number, sizeBytes: number = RESERVE_BYTES): number {
  return Math.max(0, freeToReserve(totalBytes, sizeBytes) - freeBytes);
}

/** ファイルの操作。テストは差し替える */
export type ReserveFs = {
  /** ファイルシステムの番号（`stat` の `dev`）。無ければ null */
  dev(path: string): Promise<number | null>;
  /** 実際の使用量（`blocks × 512`）。無ければ null */
  usedBytes(path: string): Promise<number | null>;
  /** 圧縮できない中身で `bytes` を書き、`fsync` してから置く。途中で失敗したら書きかけを消して投げる */
  fill(path: string, bytes: number): Promise<void>;
  remove(path: string): Promise<void>;
  readText(path: string): Promise<string | null>;
  writeText(path: string, text: string): Promise<void>;
};

const nodeFs: ReserveFs = {
  dev: async (path) => (await stat(path).catch(() => null))?.dev ?? null,
  usedBytes: async (path) => {
    const s = await stat(path).catch(() => null);
    return s === null ? null : s.blocks * 512;
  },
  fill: async (path, bytes) => {
    await mkdir(dirname(path), { recursive: true });
    const partial = `${path}.partial`;
    const file = await open(partial, "w", 0o600);
    try {
      // かたまりごとに続きの列になるので、同じ中身を重ねない
      const stream = createCipheriv("aes-128-ctr", createHash("sha256").update(path).digest().subarray(0, 16), Buffer.alloc(16));
      const zeros = Buffer.alloc(Math.min(CHUNK_BYTES, bytes));
      for (let written = 0; written < bytes; ) {
        const chunk = stream.update(zeros.subarray(0, Math.min(zeros.length, bytes - written)));
        const { bytesWritten } = await file.write(chunk, 0, chunk.length, written);
        written += bytesWritten;
      }
      await file.sync();
    } catch (error) {
      await file.close().catch(() => undefined);
      await rm(partial, { force: true });
      throw error;
    }
    await file.close();
    await rename(partial, path);
  },
  remove: async (path) => {
    await rm(path, { force: true });
    await rm(`${path}.partial`, { force: true });
  },
  readText: async (path) => await readFile(path, "utf8").catch(() => null),
  writeText: async (path, text) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  },
};

export type ReserveDeps = {
  /** nd ランタイムの状態のディレクトリ */
  dir: string;
  /** テストは小さくする */
  sizeBytes?: number;
  fs?: ReserveFs;
};

export type Reserve = {
  readonly sizeBytes: number;
  /** 置いた予備タンクが、決めた大きさの実際の使用量であるか */
  verified(): Promise<boolean>;
  /**
   * 測るファイルシステム（`measured` は測ったパス）の上に予備タンクを作り、実際の使用量を確かめる。
   * 置き場は状態のディレクトリ、同じファイルシステムでなければ Docker のデータの置き場の隣。どちらにも置けなければ unplaceable
   */
  create(measured: string): Promise<"created" | "unplaceable" | "unverified">;
  /** 予備タンクを消す */
  release(): Promise<void>;
};

export function createReserve(deps: ReserveDeps): Reserve {
  const fs = deps.fs ?? nodeFs;
  const sizeBytes = deps.sizeBytes ?? RESERVE_BYTES;
  const placeFile = join(deps.dir, STORAGE_DIR, PLACE_FILE);

  const placed = async (): Promise<string | null> => {
    const text = await fs.readText(placeFile);
    if (text === null) return null;
    try {
      const value = (JSON.parse(text) as { path?: unknown }).path;
      return typeof value === "string" && value !== "" ? value : null;
    } catch {
      return null;
    }
  };

  /** 測るファイルシステムと同じ番号の、書ける置き場の候補。状態のディレクトリを先にする */
  const candidates = (measured: string): string[] => [join(deps.dir, STORAGE_DIR, RESERVE_FILE), join(dirname(measured), RESERVE_FILE), join(measured, RESERVE_FILE)];

  const usable = async (path: string): Promise<boolean> => ((await fs.usedBytes(path)) ?? 0) >= sizeBytes;

  return {
    sizeBytes,
    verified: async () => {
      const path = await placed();
      return path !== null && (await usable(path));
    },
    create: async (measured) => {
      const before = await placed();
      if (before !== null && (await usable(before))) return "created";
      const dev = await fs.dev(measured);
      if (dev === null) return "unplaceable";
      for (const path of candidates(measured)) {
        // 置き場のディレクトリがまだ無ければ、その親で同じファイルシステムかを見る
        const at = (await fs.dev(dirname(path))) ?? (await fs.dev(dirname(dirname(path))));
        if (at !== dev) continue;
        try {
          await fs.fill(path, sizeBytes);
        } catch {
          await fs.remove(path);
          continue;
        }
        await fs.writeText(placeFile, JSON.stringify({ path }));
        if (await usable(path)) return "created";
        // スパースファイルなどで空きを確保できていない。残すと確保したと誤るので消す
        await fs.remove(path);
        return "unverified";
      }
      return "unplaceable";
    },
    release: async () => {
      const path = await placed();
      if (path !== null) await fs.remove(path);
    },
  };
}

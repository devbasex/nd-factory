import { lstat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { isErrno, type PausedRange, type TranscriptRecord } from "./state.ts";

// 一時停止で送らない範囲（設計書の決定 26）。会話ログごと（置き場と会話ログのファイル名の組）に持ち、ラッパーの ID に結びつけない。
// 別のラッパーが同じ会話を開き直して 0 から送るときも、アカウントの切り替えの写しから送るときも、同じ範囲が当たる。
// 会話ログの本文は開かず、大きさと同一性だけを見る

export type RangeKey = { container_id: string; name: string };

export const rangeKeyOf = (containerId: string, path: string): RangeKey => ({ container_id: containerId, name: basename(path) });

export const sameLog = (a: RangeKey, b: RangeKey): boolean => a.container_id === b.container_id && a.name === b.name;

/** 会話ログの 1 つのパスを見た結果。`unreadable` は、在るかもしれないが大きさが分からない */
export type LogProbe = { kind: "present"; ino: number; size: number } | { kind: "missing" } | { kind: "unreadable" };

/** 同じ会話ログの記録のうち、どこまで送ったか。送らない範囲の始まりに使う */
export const sentUpTo = (records: readonly TranscriptRecord[]): number => Math.max(0, ...records.map((r) => r.sent_offset));

/** 範囲を足す。同じ会話ログの重なる・隣り合う範囲は 1 つにまとめる（終わりの決まっていない範囲は、どの後ろの範囲とも重なる） */
export function addRange(ranges: readonly PausedRange[], added: PausedRange): PausedRange[] {
  if (added.end !== null && added.end <= added.start) return [...ranges];
  const rest: PausedRange[] = [];
  let merged = added;
  for (const range of ranges) {
    const apart = (range.end !== null && range.end < merged.start) || (merged.end !== null && merged.end < range.start);
    if (!sameLog(range, added) || apart) {
      rest.push(range);
      continue;
    }
    const end = range.end === null || merged.end === null ? null : Math.max(range.end, merged.end);
    merged = { ...merged, start: Math.min(range.start, merged.start), end };
  }
  return [...rest, merged];
}

/**
 * 終わりの決まっていない範囲の終わりを、その会話ログのパスごとに見た結果（`probes`）から決める。まだ決められなければ null。
 * 短くなった・置き換わった会話ログは、止めている間に書き直されたかもしれないので、頭からを送らない範囲にする。
 * 会話ログがどこにも無ければ、空の範囲を返す
 */
export function closeRange(range: PausedRange, records: readonly TranscriptRecord[], probes: ReadonlyMap<string, LogProbe>): PausedRange | null {
  const seen = [...probes.values()];
  const sizes = seen.flatMap((probe) => (probe.kind === "present" ? [probe.size] : []));
  if (sizes.length === 0) return seen.some((probe) => probe.kind === "unreadable") ? null : { ...range, end: range.start };
  const end = Math.max(...sizes);
  const replaced = records.some((r) => {
    const probe = probes.get(r.path);
    return r.sent_offset > 0 && r.ino !== 0 && probe?.kind === "present" && probe.ino !== r.ino;
  });
  return { ...range, start: replaced || end < range.start ? 0 : range.start, end };
}

/** 送信済みのオフセットから見た、次の送らない範囲 */
export type NextPause =
  | { kind: "none" }
  /** `limit` の手前までは送ってよい。`limit` から `end`（決まっていなければ null）までは送らない */
  | { kind: "until"; limit: number; end: number | null }
  /** 送らない範囲の中にいる */
  | { kind: "skip"; end: number }
  /** 終わりの決まっていない範囲にいる。決まるまで送らない */
  | { kind: "blocked" };

export function nextPause(ranges: readonly PausedRange[], key: RangeKey, offset: number): NextPause {
  const next = ranges.filter((r) => sameLog(r, key) && (r.end === null || r.end > offset)).sort((a, b) => a.start - b.start)[0];
  if (next === undefined) return { kind: "none" };
  if (offset < next.start) return { kind: "until", limit: next.start, end: next.end };
  return next.end === null ? { kind: "blocked" } : { kind: "skip", end: next.end };
}

/**
 * ホストの会話ログの大きさと inode を見る（本文は開かない）。ファイルが無くても、置き場の `projects` ごと見えないとき
 * （ホームがまだマウントされていないなど）は、会話ログが無くなったとはみなさない
 */
export async function probeHostLog(path: string): Promise<LogProbe> {
  try {
    const info = await lstat(path);
    return info.isFile() ? { kind: "present", ino: info.ino, size: info.size } : { kind: "unreadable" };
  } catch (error) {
    if (!isErrno(error, "ENOENT")) return { kind: "unreadable" };
  }
  const projects = await lstat(dirname(dirname(path))).catch(() => null);
  return projects === null ? { kind: "unreadable" } : { kind: "missing" };
}

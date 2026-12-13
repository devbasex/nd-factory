import { describe, expect, it } from "vitest";
import { addRange, closeRange, sentUpTo, nextPause, rangeKeyOf, writtenWhilePaused, type LogProbe } from "../src/pause-ranges.ts";
import type { PausedRange, TranscriptRecord } from "../src/state.ts";

const record = (over: Partial<TranscriptRecord> = {}): TranscriptRecord => ({
  container_id: "host",
  path: "/home/u/.claude/projects/-work-app/log.jsonl",
  session_id: "w-a",
  file_id: "0123456789abcdef-0",
  generation: 0,
  dev: 1,
  ino: 10,
  sent_offset: 100,
  tail_sha256: "",
  last_sent_at: 0,
  ...over,
});
const range = (start: number, end: number | null, over: Partial<PausedRange> = {}): PausedRange => ({ container_id: "host", name: "log.jsonl", start, end, ...over });
const present = (size: number, ino = 10): LogProbe => ({ kind: "present", ino, size });

describe("rangeKeyOf", () => {
  it("置き場とファイル名だけで決まり、アカウントの切り替えの写しは同じ値になる", () => {
    const a = rangeKeyOf("host", "/home/u/.claude/projects/-work-app/log.jsonl");
    expect(rangeKeyOf("host", "/home/u/.claude/ndf/accounts/a1/projects/-work-app/log.jsonl")).toEqual(a);
    expect(rangeKeyOf("c1", "/home/u/.claude/projects/-work-app/log.jsonl")).not.toEqual(a);
  });
});

describe("sentUpTo", () => {
  it("同じ会話ログの記録のうち、送信済みのオフセットの最も大きい値を始まりにする", () => {
    expect(sentUpTo([record({ sent_offset: 40, session_id: "w-b" }), record({ sent_offset: 100 })])).toBe(100);
    expect(sentUpTo([])).toBe(0);
  });
});

describe("addRange", () => {
  it("重なる・隣り合う範囲は 1 つにまとめ、離れた範囲と別の会話ログの範囲は残す", () => {
    const other = range(0, 50, { name: "other.jsonl" });
    expect(addRange([range(10, 20), other], range(20, 30))).toEqual([other, range(10, 30)]);
    expect(addRange([range(10, 20)], range(25, 30))).toEqual([range(10, 20), range(25, 30)]);
  });

  it("終わりの決まっていない範囲がすでにあれば、始まりの小さい方で 1 つにする", () => {
    expect(addRange([range(40, null)], range(20, null))).toEqual([range(20, null)]);
  });

  it("まとめるときに、会話ログの記録の無いパスを両方とも残す", () => {
    expect(addRange([range(0, 20, { paths: ["/a/log.jsonl"] })], range(10, 30, { paths: ["/b/log.jsonl"] }))).toEqual([range(0, 30, { paths: ["/a/log.jsonl", "/b/log.jsonl"] })]);
  });

  it("空の範囲は足さない", () => {
    expect(addRange([], range(10, 10))).toEqual([]);
  });
});

describe("writtenWhilePaused", () => {
  const log = (modified_at: number, created_at: number) => ({ path: "/x/log.jsonl", size: 1, modified_at, created_at });
  const pause = { paused_at: 100, resumed_at: 200 };
  it("止めてから後に書かれ、再開の前からある会話ログだけを当てる。作られた時刻が分からなければ（0）当てる", () => {
    expect(writtenWhilePaused(log(99, 50), pause)).toBe(false);
    expect(writtenWhilePaused(log(100, 50), pause)).toBe(true);
    expect(writtenWhilePaused(log(300, 199), pause)).toBe(true);
    expect(writtenWhilePaused(log(300, 200), pause)).toBe(false);
    expect(writtenWhilePaused(log(300, 0), pause)).toBe(true);
  });
});

describe("closeRange", () => {
  const path = record().path;
  it("分かった大きさのうち最も大きい値を終わりにする", () => {
    const copy = "/home/u/.claude/ndf/accounts/a1/projects/-work-app/log.jsonl";
    expect(closeRange(range(100, null), [record()], new Map([[path, present(100)], [copy, present(160, 11)]]))).toEqual(range(100, 160));
  });
  it("大きさの分からない会話ログが残れば、決めない", () => {
    expect(closeRange(range(100, null), [record()], new Map([[path, { kind: "unreadable" }]]))).toBeNull();
  });
  it("読めないパスが残っても、ほかのパスの大きさが分かれば決める", () => {
    expect(closeRange(range(100, null), [record()], new Map<string, LogProbe>([[path, present(160)], ["/x/log.jsonl", { kind: "unreadable" }]]))).toEqual(range(100, 160));
  });
  it("短くなった・置き換わった会話ログは、頭からを送らない範囲にする", () => {
    expect(closeRange(range(100, null), [record()], new Map([[path, present(60)]]))).toEqual(range(0, 60));
    expect(closeRange(range(100, null), [record()], new Map([[path, present(160, 99)]]))).toEqual(range(0, 160));
  });
  it("会話ログがどこにも無ければ、空の範囲にする", () => {
    expect(closeRange(range(100, null), [record()], new Map([[path, { kind: "missing" }]]))).toEqual(range(100, 100));
  });
});

describe("nextPause", () => {
  const key = rangeKeyOf("host", "/x/log.jsonl");
  it("範囲の中なら送らない範囲、範囲の前ならそこまでの本文、範囲の後ろなら制限なしにする", () => {
    const ranges = [range(10, 20), range(30, 40)];
    expect(nextPause(ranges, key, 0)).toEqual({ kind: "until", limit: 10, end: 20 });
    expect(nextPause(ranges, key, 10)).toEqual({ kind: "skip", end: 20 });
    expect(nextPause(ranges, key, 19)).toEqual({ kind: "skip", end: 20 });
    expect(nextPause(ranges, key, 20)).toEqual({ kind: "until", limit: 30, end: 40 });
    expect(nextPause(ranges, key, 40)).toEqual({ kind: "none" });
  });
  it("終わりの決まっていない範囲に届いたら、決まるまで止める", () => {
    expect(nextPause([range(10, null)], key, 10)).toEqual({ kind: "blocked" });
    expect(nextPause([range(10, null)], key, 0)).toEqual({ kind: "until", limit: 10, end: null });
  });
  it("別の会話ログ・別の置き場の範囲は当たらない", () => {
    expect(nextPause([range(0, 20, { container_id: "c1" }), range(0, 20, { name: "other.jsonl" })], key, 0)).toEqual({ kind: "none" });
  });
});

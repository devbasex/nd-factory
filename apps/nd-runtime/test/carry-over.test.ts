import { describe, expect, it } from "vitest";
import type { CollectResult } from "../src/collect.ts";
import { carryOverContainers, type Conv } from "../src/conversations.ts";
import type { TranscriptRecord } from "../src/state.ts";

// NOTE: 現状固定。carryOverContainers の分け方を変えるリファクタリングの前に、今の出力を記録した（#1310）。期待値の根拠は今の実装の出力である
type Read = CollectResult["reads"][number];

const TAIL = "a".repeat(64);

const recordOf = (path: string, over: Partial<TranscriptRecord> = {}): TranscriptRecord => ({
  container_id: "c1",
  path,
  session_id: "s1",
  file_id: "f".repeat(16),
  generation: 0,
  dev: 1,
  ino: 2,
  sent_offset: 10,
  tail_sha256: "",
  last_sent_at: 0,
  ...over,
});

const convOf = (record: TranscriptRecord, over: Partial<Conv> = {}): Conv =>
  ({ key: `c1\u0000${record.path}`, containerId: "c1", sessionId: "s1", role: "main", path: record.path, dev: record.dev, ino: record.ino, size: 20, idPrefix: "p", record, fetched: null, ...over }) as Conv;

const readOf = (path: string, body: string, over: Partial<Read> = {}): Read => ({
  path,
  device: 1,
  inode: 2,
  size: 10 + Buffer.byteLength(body),
  offset: 10,
  body: Buffer.from(body).toString("base64"),
  prev_tail_sha256: TAIL,
  ...over,
});

const summary = (convs: readonly Conv[]) =>
  convs.map((c) => ({ path: c.path, dev: c.dev, ino: c.ino, size: c.size, drainEnd: c.drainEnd, fetched: c.fetched === null ? null : { offset: c.fetched.offset, text: Buffer.from(c.fetched.bytes).toString() } }));

describe("carryOverContainers（現状固定）", () => {
  it("読めた終わった会話ログは、読めた分を送る続きとして残し、終端を固定する", () => {
    const rec = recordOf("/a.jsonl");
    const out = carryOverContainers([convOf(rec)], [], [rec], [readOf("/a.jsonl", "x\ny")]);
    expect(summary(out)).toEqual([{ path: "/a.jsonl", dev: 1, ino: 2, size: 13, drainEnd: 13, fetched: { offset: 10, text: "x\ny" } }]);
    expect(rec.tail_sha256).toBe(TAIL);
  });

  it("固定した終端より後に書き足された分は送らず、終端の前の最後の改行で切る", () => {
    const rec = recordOf("/a.jsonl");
    const out = carryOverContainers([convOf(rec, { drainEnd: 12 })], [], [rec], [readOf("/a.jsonl", "x\ny\n")]);
    expect(summary(out)).toEqual([{ path: "/a.jsonl", dev: 1, ino: 2, size: 12, drainEnd: 12, fetched: { offset: 10, text: "x\n" } }]);
  });

  it("今の回にもある会話・同じ所の 2 つ目・送らない会話・サブエージェントの本体を送らない会話・記録の無い会話は残さない", () => {
    const rec = recordOf("/a.jsonl");
    const quiet = recordOf("/q.jsonl");
    const sub = recordOf("/sub.jsonl");
    const orphan = recordOf("/o.jsonl");
    const reads = ["/a.jsonl", "/q.jsonl", "/sub.jsonl", "/o.jsonl"].map((p) => readOf(p, "x\n"));
    const subConv = convOf(sub, { sub: { parent: { path: "/q.jsonl" } } as Conv["sub"] });
    expect(carryOverContainers([convOf(rec)], [convOf(rec)], [rec], reads)).toEqual([]);
    expect(summary(carryOverContainers([convOf(rec), convOf(rec, { size: 99 })], [], [rec], reads))).toHaveLength(1);
    expect(carryOverContainers([convOf(quiet), subConv], [], [quiet, sub], reads, ["/q.jsonl"])).toEqual([]);
    expect(carryOverContainers([convOf(orphan)], [], [], reads)).toEqual([]);
  });

  it("この回に読めなければ、終端を決めずに残す。終端まで送り終えていれば外す", () => {
    const rec = recordOf("/a.jsonl", { sent_offset: 30 });
    expect(summary(carryOverContainers([convOf(rec)], [], [rec], []))).toEqual([{ path: "/a.jsonl", dev: 1, ino: 2, size: 30, drainEnd: undefined, fetched: null }]);
    expect(carryOverContainers([convOf(rec, { drainEnd: 30 })], [], [rec], [])).toEqual([]);
  });

  it("消えた会話ログ・置き換わった会話ログ・送り終えた会話ログ・改行の無い末尾だけの会話ログは外す", () => {
    const rec = recordOf("/a.jsonl");
    const one = (read: Read, r: TranscriptRecord = rec) => carryOverContainers([convOf(r)], [], [r], [read]);
    expect(one(readOf("/a.jsonl", "", { device: 0, inode: 0, size: 0 }))).toEqual([]);
    expect(one(readOf("/a.jsonl", "x\n", { inode: 9 }))).toEqual([]);
    expect(one(readOf("/a.jsonl", "", { size: 10 }))).toEqual([]);
    expect(carryOverContainers([convOf(rec, { drainEnd: 11 })], [], [rec], [readOf("/a.jsonl", "xy")])).toEqual([]);
  });

  it("まだ何も送っていない会話ログは、置き換わっても残し、前の 4 KB の要約値を書き換えない", () => {
    const rec = recordOf("/a.jsonl", { sent_offset: 0, dev: 0, ino: 0 });
    const out = carryOverContainers([convOf(rec)], [], [rec], [readOf("/a.jsonl", "x\n", { offset: 0, size: 2, inode: 9 })]);
    expect(summary(out)).toEqual([{ path: "/a.jsonl", dev: 1, ino: 9, size: 2, drainEnd: 2, fetched: { offset: 0, text: "x\n" } }]);
    expect(rec.tail_sha256).toBe("");
  });
});

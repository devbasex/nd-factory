import { describe, expect, it } from "vitest";
import type { CollectResult } from "../src/collect.ts";
import { scanContainers } from "../src/conversations.ts";
import type { TranscriptRecord } from "../src/state.ts";

// NOTE: 現状固定。開発コンテナの会話ログと送信の記録の結び付け方を分けるリファクタリングの前に、今の出力を記録した（#3428）。期待値の根拠は今の実装の出力である
type Read = CollectResult["reads"][number];

const C1 = "c".repeat(12);
const OLD = "/home/node/.claude/projects/old/s1.jsonl";
const NEW = "/home/node/.claude/projects/new/s1.jsonl";
const TAIL = "a".repeat(64);

const recordOf = (over: Partial<TranscriptRecord> = {}): TranscriptRecord => ({
  container_id: C1,
  path: OLD,
  session_id: "s1",
  file_id: "0123456789abcdef-2",
  generation: 2,
  dev: 1,
  ino: 2,
  sent_offset: 10,
  tail_sha256: TAIL,
  last_sent_at: 100,
  ...over,
});

const readOf = (path: string, over: Partial<Read> = {}): Read => ({ path, device: 5, inode: 6, size: 14, offset: 10, body: Buffer.from("abc\n").toString("base64"), prev_tail_sha256: TAIL, ...over });

/** NEW を指すセッション 1 つの回を読む。会話の要点と、残った記録と、記録を書き換えた知らせの回数を返す */
function scan(records: TranscriptRecord[], reads: Read[], subagents: CollectResult["sessions"][number] extends infer S ? (S extends { subagents: infer A } ? A : never) : never = []) {
  let changed = 0;
  const session = { container_id: C1, file: { version: 1, session_id: "s1", container_id: C1, role: "organizer", started_at: "2026-12-01T00:00:00.000Z", transcript_path: NEW }, subagents };
  const result = { op: "collect", containers: [], sessions: [session], statuses: [], reads } as unknown as CollectResult;
  const { convs, rejected } = scanContainers(result, { records, onRecordsChanged: () => void changed++ });
  expect(rejected).toEqual([]);
  return {
    convs: convs.map((c) => ({ path: c.path, dev: c.dev, ino: c.ino, size: c.size, idPrefix: c.idPrefix, fileId: c.record.file_id, isKept: records.includes(c.record), fetched: c.fetched === null ? null : Buffer.from(c.fetched.bytes).toString() })),
    records: records.map((r) => ({ path: r.path, fileId: r.file_id, dev: r.dev, ino: r.ino, sent: r.sent_offset, tail: r.tail_sha256 })),
    changed,
  };
}

const kept = { path: OLD, fileId: "0123456789abcdef-2", dev: 1, ino: 2, sent: 10, tail: TAIL };
const FRESH = expect.stringMatching(/^[0-9a-f]{16}-0$/);
const fresh = { path: NEW, fileId: FRESH, dev: 0, ino: 0, sent: 0, tail: "" };

describe("scanContainers の会話ログと送信の記録（現状固定）", () => {
  it("記録の無い会話ログには新しい記録を足し、読めた分を持つ。読めていなければ記録の値のまま待つ", () => {
    expect(scan([], [readOf(NEW, { offset: 0, prev_tail_sha256: "" })])).toEqual({
      convs: [{ path: NEW, dev: 5, ino: 6, size: 14, idPrefix: expect.stringMatching(/^[0-9a-f]{16}$/), fileId: FRESH, isKept: true, fetched: "abc\n" }],
      records: [fresh],
      changed: 1,
    });
    expect(scan([], [])).toMatchObject({ convs: [{ dev: 0, ino: 0, size: 0, isKept: true, fetched: null }], records: [fresh], changed: 1 });
  });

  it("同じパスの記録を使い、同じファイルの同じ位置から読めたときだけ、直前の要約値を埋める", () => {
    const next = "b".repeat(64);
    const same = recordOf({ path: NEW, dev: 5, ino: 6, tail_sha256: "" });
    expect(scan([{ ...same }], [readOf(NEW, { prev_tail_sha256: next })])).toMatchObject({ convs: [{ idPrefix: "0123456789abcdef", isKept: true, fetched: "abc\n" }], records: [{ tail: next }], changed: 0 });
    for (const over of [{ offset: 0 }, { device: 9 }, { inode: 9 }, { prev_tail_sha256: "" }]) expect(scan([{ ...same }], [readOf(NEW, { prev_tail_sha256: next, ...over })]).records).toMatchObject([{ tail: "" }]);
  });

  it("前の会話ログと直前の要約値が合えば、最後に送った記録の ID と位置を新しいパスへ引き継ぐ", () => {
    const older = recordOf({ path: "/home/node/.claude/projects/older/s1.jsonl", file_id: "fedcba9876543210-0", last_sent_at: 1 });
    expect(scan([older, recordOf()], [readOf(NEW)])).toMatchObject({
      convs: [{ path: NEW, dev: 5, ino: 6, size: 14, idPrefix: "0123456789abcdef", isKept: true, fetched: "abc\n" }],
      records: [{ fileId: "fedcba9876543210-0" }, { ...kept, path: NEW, dev: 5, ino: 6 }],
      changed: 1,
    });
  });

  it("要約値が合わなければ、新しい記録で 0 から送る", () => {
    expect(scan([recordOf()], [readOf(NEW, { prev_tail_sha256: "b".repeat(64) })])).toMatchObject({ convs: [{ path: NEW, fileId: FRESH }], records: [kept, fresh], changed: 1 });
  });

  it.each<[string, Read[]]>([
    ["まだ読めていない", []],
    ["まだ無い", [readOf(NEW, { device: 0, inode: 0, size: 0 })]],
    ["前の位置から読んでいない", [readOf(NEW, { offset: 0 })]],
  ])("新しいパスが%sなら、記録に入れない仮の記録で前の位置を持って待つ", (_name, reads) => {
    expect(scan([recordOf()], reads)).toEqual({ convs: [{ path: NEW, dev: 0, ino: 0, size: 10, idPrefix: "0123456789abcdef", fileId: "0123456789abcdef-2", isKept: false, fetched: null }], records: [kept], changed: 0 });
  });

  it("前の記録に要約値が無く、前のパスも読めていなければ、前の会話ログを追う", () => {
    expect(scan([recordOf({ tail_sha256: "" })], [readOf(NEW)])).toEqual({ convs: [{ path: OLD, dev: 1, ino: 2, size: 10, idPrefix: "0123456789abcdef", fileId: "0123456789abcdef-2", isKept: true, fetched: null }], records: [{ ...kept, tail: "" }], changed: 0 });
  });

  it("前のパスを同じ位置から読めていれば、その要約値で埋めて引き継ぐ。前の記録の device と inode が分からないときも同じ", () => {
    const old = readOf(OLD, { device: 1, inode: 2 });
    for (const known of [{}, { dev: 0, ino: 0 }]) expect(scan([recordOf({ tail_sha256: "", ...known })], [readOf(NEW), old])).toMatchObject({ convs: [{ path: NEW, isKept: true }], records: [{ ...kept, path: NEW, dev: 5, ino: 6 }], changed: 2 });
  });

  it.each<[string, Partial<Read>]>([
    ["置き換わった", { device: 9 }],
    ["別の位置から読んだ", { offset: 0 }],
    ["要約値が無い", { prev_tail_sha256: "" }],
  ])("前のパスが%sときは埋められないので、新しい記録で 0 から送る", (_name, over) => {
    expect(scan([recordOf({ tail_sha256: "" })], [readOf(NEW), readOf(OLD, { device: 1, inode: 2, ...over })])).toMatchObject({ convs: [{ path: NEW, fileId: FRESH }], records: [{ ...kept, tail: "" }, fresh], changed: 1 });
  });

  it("サブエージェントの会話ログは、本体と別の記録を持つ", () => {
    const records: TranscriptRecord[] = [];
    const sub = "/home/node/.claude/projects/new/s1/subagents/agent-a1.jsonl";
    expect(scan(records, [], [{ agent_id: "a1", path: sub }] as never).convs).toMatchObject([{ path: NEW }, { path: sub, isKept: true }]);
    expect(records.map((r) => r.agent_id)).toEqual([undefined, "a1"]);
  });
});

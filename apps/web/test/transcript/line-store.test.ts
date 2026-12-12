import { describe, expect, it } from "vitest";
import { createLineStore } from "../../src/transcript/line-store.ts";
import type { ChunkIn, SourceLine } from "../../src/transcript/types.ts";
import { FIXTURE_LINES } from "./fixture.ts";

// チャンクを会話ログの ID と世代ごとにつなぎ、行にする（#399 の受け入れ条件 7。決定 10・15）

const encoder = new TextEncoder();

// 文の並びを、作り物の会話ログ（1 本のバイト列）とし、指定の切れ目でチャンクに分ける
function chunksOf(text: string, cuts: readonly number[], opts: { fileId?: string; generation?: number; seq0?: number; seqStep?: number } = {}): ChunkIn[] {
  const bytes = encoder.encode(text);
  const edges = [0, ...cuts, bytes.length];
  const out: ChunkIn[] = [];
  for (let i = 0; i + 1 < edges.length; i += 1) {
    const start = edges[i] ?? 0;
    const end = edges[i + 1] ?? 0;
    out.push({
      seq: (opts.seq0 ?? 1000) + i * (opts.seqStep ?? 1),
      fileId: opts.fileId ?? "f-0",
      generation: opts.generation ?? 0,
      startOffset: start,
      length: end - start,
      body: bytes.slice(start, end),
      gapReason: null,
    });
  }
  return out;
}

function texts(lines: readonly SourceLine[]): string[] {
  return lines.map((line) => ("text" in line ? line.text : `<gap:${line.reason}>`));
}

// 各行は改行を含めて 31 バイト
const LOG = ['{"n":1,"t":"見本: 1 行目"}', '{"n":2,"t":"見本: 2 行目"}', '{"n":3,"t":"見本: 3 行目"}', '{"n":4,"t":"見本: 4 行目"}']
  .map((line) => `${line}\n`)
  .join("");

describe("LineStore.append", () => {
  it("新しい行を連番の順に足し、行の番号を 0 から振る", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    const { added, reload } = store.append(chunksOf(LOG, [10, 40]));
    expect(texts(added)).toEqual(LOG.trimEnd().split("\n"));
    expect(added.map((line) => line.line)).toEqual([0, 1, 2, 3]);
    expect(reload).toEqual([]);
    expect(texts(store.lines())).toEqual(LOG.trimEnd().split("\n"));
  });

  it("連番が約 2,000 ずつ飛んでも、オフセットと長さが続いていればチャンクをまたぐ行を 1 行に読む", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    const { added } = store.append(chunksOf(LOG, [7, 33, 61], { seqStep: 2003 }));
    expect(texts(added)).toEqual(LOG.trimEnd().split("\n"));
  });

  it("欠落範囲のマーカーが gap の行になり、その会話ログの ID の残りのバイト列を捨てる", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    const bytes = encoder.encode(LOG);
    const first = encoder.encode(`${LOG.split("\n")[0]}\n`).length;
    const chunks: ChunkIn[] = [
      { seq: 1, fileId: "f-0", generation: 0, startOffset: 0, length: first + 5, body: bytes.slice(0, first + 5), gapReason: null },
      { seq: 2, fileId: "f-0", generation: 0, startOffset: first + 5, length: 20, body: null, gapReason: "paused" },
    ];
    const { added } = store.append(chunks);
    expect(texts(added)).toEqual([LOG.split("\n")[0], "<gap:paused>"]);
  });

  it("同じ会話ログの ID と世代で、開始オフセットが持っている終わりと違うと読み直しを頼む", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    const [a, , c] = chunksOf(LOG, [20, 40]);
    store.append([a as ChunkIn]);
    const { added, reload } = store.append([c as ChunkIn]);
    expect(added).toEqual([]);
    expect(reload).toEqual(["f-0"]);
  });

  it("会話ログの ID が違うチャンクは別々につなぐ", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    const a = chunksOf('{"f":"a"}\n{"f":"a2"}\n', [5], { fileId: "f-a" });
    const b = chunksOf('{"f":"b"}\n', [3], { fileId: "f-b", seq0: 5000 });
    const { added } = store.append([a[0], b[0], a[1], b[1]] as ChunkIn[]);
    expect(texts(added)).toEqual(['{"f":"a"}', '{"f":"a2"}', '{"f":"b"}']);
  });
});

describe("LineStore.prepend", () => {
  it("開始オフセットが 0 でないページの最初の切れ端は、古いページが来るまで出ず、来たらつながる", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    // 各行は 31 バイトで、40 バイト目は 2 行目の途中。2 行目の頭は古いページにある
    const all = chunksOf(LOG, [40, 70]);
    const newer = store.append(all.slice(1));
    expect(texts(newer.added)).toEqual(LOG.trimEnd().split("\n").slice(2));
    const older = store.prepend(all.slice(0, 1));
    expect(texts(older.added)).toEqual(LOG.trimEnd().split("\n").slice(0, 2));
    expect(older.added.map((line) => line.line)).toEqual([-2, -1]);
    expect(texts(store.lines())).toEqual(LOG.trimEnd().split("\n"));
  });

  it("見本の会話ログを 約 1 KB ごとの切れ目でチャンクにし、2 ページに分けても、古いページを前に足すと元の行の並びと同じになる", () => {
    const text = FIXTURE_LINES.map((line) => `${line}\n`).join("");
    const size = encoder.encode(text).length;
    const cuts = Array.from({ length: Math.floor((size - 1) / 997) }, (_, i) => (i + 1) * 997 + (i % 3));
    const chunks = chunksOf(text, cuts, { seqStep: 2000 });
    const half = Math.floor(chunks.length / 2);
    const store = createLineStore({ maxBytes: 1_000_000 });
    store.append(chunks.slice(half));
    store.prepend(chunks.slice(0, half));
    expect(texts(store.lines())).toEqual(FIXTURE_LINES);
  });

  it("1 行が 3 ページにまたがり、改行を含まない古いページを新しい順に前に足しても、行頭が届くまで行にせず、元の行と同じになる", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    const all = chunksOf("aaaa\n", [1, 2]);
    expect(texts(store.append(all.slice(2)).added)).toEqual([]);
    expect(texts(store.prepend(all.slice(1, 2)).added)).toEqual([]);
    expect(texts(store.prepend(all.slice(0, 1)).added)).toEqual(["aaaa"]);
    expect(texts(store.lines())).toEqual(["aaaa"]);
  });

  it("UTF-8 の文字の途中で切れた長い行が 4 ページにまたがっても、古い順に 1 ページずつ前に足すと元の行の並びと同じになる", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    const lines = ['{"n":1,"t":"前の行"}', `{"n":2,"image":"${"見本".repeat(30)}"}`, '{"n":3,"t":"後の行"}'];
    const text = lines.map((line) => `${line}\n`).join("");
    const first = encoder.encode(`${lines[0]}\n`).length;
    // 2 行目の途中（文字の途中を含む）で 3 回切り、2 行目を 4 ページに分ける
    const all = chunksOf(text, [first + 20, first + 61, first + 103]);
    expect(texts(store.append(all.slice(3)).added)).toEqual([lines[2]]);
    expect(texts(store.prepend(all.slice(2, 3)).added)).toEqual([]);
    expect(texts(store.prepend(all.slice(1, 2)).added)).toEqual([]);
    expect(texts(store.prepend(all.slice(0, 1)).added)).toEqual([lines[0], lines[1]]);
    expect(texts(store.lines())).toEqual(lines);
  });

  it("頭の切れ端がつながらない古いページなら、切れ端を 1 行として出す", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    const all = chunksOf(LOG, [10, 40, 70]);
    store.append(all.slice(2));
    const older = store.prepend(all.slice(0, 1));
    const fragment = new TextDecoder().decode(encoder.encode(LOG).slice(40, 61));
    expect(texts(older.added).at(-1)).toBe(fragment);
  });
});

describe("LineStore.trim", () => {
  const line = (n: number) => `{"n":${n},"t":"${"x".repeat(40)}"}`;
  const body = [1, 2, 3, 4, 5].map((n) => `${line(n)}\n`).join("");
  const lineBytes = encoder.encode(`${line(1)}\n`).length;

  it("newer で上限を 1 バイト超えると古い行から落ち、境目の連番を返す", () => {
    const store = createLineStore({ maxBytes: lineBytes * 4 - 1 });
    const cuts = [1, 2, 3, 4].map((n) => n * lineBytes);
    const chunks = chunksOf(body, cuts, { seq0: 100 });
    store.append(chunks.slice(0, 3));
    store.trim("newer");
    store.append(chunks.slice(3));
    const { droppedBefore, droppedAfter } = store.trim("newer");
    expect(droppedAfter).toBeNull();
    // 5 行で上限は 4 行より 1 バイト少ないので、古い方の 2 行を落とす
    expect(texts(store.lines())).toEqual([line(3), line(4), line(5)]);
    expect(droppedBefore).toBe(102);
  });

  it("older では新しい行から落ち、今 prepend したページの行は残る", () => {
    const store = createLineStore({ maxBytes: lineBytes * 2 });
    const cuts = [1, 2, 3, 4].map((n) => n * lineBytes);
    const chunks = chunksOf(body, cuts, { seq0: 100 });
    // 開始オフセットが 0 でないので、4 行目は頭の切れ端として持ち、古いページとつないで出る
    expect(texts(store.append(chunks.slice(3)).added)).toEqual([line(5)]);
    const older = store.prepend(chunks.slice(0, 3));
    expect(texts(older.added)).toEqual([line(1), line(2), line(3), line(4)]);
    const { droppedBefore, droppedAfter } = store.trim("older");
    expect(droppedBefore).toBeNull();
    expect(texts(store.lines())).toEqual([line(1), line(2), line(3), line(4)]);
    expect(droppedAfter).toBe(103);
  });

  it("上限を超えていなければ何も落とさない", () => {
    const store = createLineStore({ maxBytes: 1_000_000 });
    store.append(chunksOf(body, [10]));
    expect(store.trim("newer")).toEqual({ droppedBefore: null, droppedAfter: null });
  });

  it("newer で落とした後に古い方を読み直すと、重なった範囲を除いてつながる", () => {
    const store = createLineStore({ maxBytes: lineBytes * 3 });
    const chunks = chunksOf(body, [lineBytes + 5, lineBytes * 3 + 5], { seq0: 100 });
    store.append(chunks.slice(0, 2));
    store.append(chunks.slice(2));
    store.trim("newer");
    expect(texts(store.lines())).toEqual([line(3), line(4), line(5)]);
    const older = store.prepend(chunks.slice(0, 2));
    expect(texts(older.added)).toEqual([line(1), line(2)]);
    expect(texts(store.lines())).toEqual([1, 2, 3, 4, 5].map(line));
  });

  it("境目のチャンクが、行を落としていない会話ログの ID のものでも、読み直しで行が重ならず、読み直しを頼まない", () => {
    const pair = (a: number, b: number, fileId: string, seq0: number) => chunksOf(`${line(a)}\n${line(b)}\n`, [], { fileId, seq0 });
    const first = pair(1, 2, "f-a", 1);
    const second = pair(3, 4, "f-b", 2);
    const all = [1, 2, 3, 4].map(line);

    const newer = createLineStore({ maxBytes: lineBytes * 2 });
    newer.append(first);
    newer.append(second);
    expect(newer.trim("newer").droppedBefore).toBe(2);
    newer.prepend([...first, ...second]);
    expect(texts(newer.lines())).toEqual(all);

    const older = createLineStore({ maxBytes: lineBytes * 2 });
    older.append(second);
    older.prepend(first);
    expect(older.trim("older").droppedAfter).toBe(1);
    expect(older.append([...first, ...second]).reload).toEqual([]);
    expect(texts(older.lines())).toEqual(all);
  });
});

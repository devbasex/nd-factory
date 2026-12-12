import { describe, expect, it } from "vitest";
import { appendChunk, emptyLineBuffer } from "../../src/transcript/read-chunk.ts";

// チャンクを行にする（#399 の受け入れ条件 7。会話ログのバイト列をそのまま受け、行の文を変えない）

const encoder = new TextEncoder();

describe("appendChunk", () => {
  it("3 行のチャンクから 3 行が出る", () => {
    const body = encoder.encode('{"a":1}\n{"b":2}\n{"c":3}\n');
    const { buffer, lines } = appendChunk(emptyLineBuffer(), { fileId: "f-0", body });
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    expect(buffer.pending.get("f-0")?.length ?? 0).toBe(0);
  });

  it("1 行が 3 つのチャンクに分かれ、UTF-8 の文字の途中で切れても、つないだ 1 行が元の行と同じ", () => {
    const original = '{"text":"見本: 日本語の発言🙂です"}';
    const bytes = encoder.encode(`${original}\n`);
    // 「本」（3 バイト）の 2 バイト目と、絵文字（4 バイト）の 3 バイト目で切る
    const cut1 = encoder.encode('{"text":"見').length + 1;
    const cut2 = encoder.encode('{"text":"見本: 日本語の発言').length + 2;
    let buffer = emptyLineBuffer();
    const out: string[] = [];
    for (const part of [bytes.slice(0, cut1), bytes.slice(cut1, cut2), bytes.slice(cut2)]) {
      const result = appendChunk(buffer, { fileId: "f-0", body: part });
      buffer = result.buffer;
      out.push(...result.lines);
    }
    expect(out).toEqual([original]);
  });

  it("会話ログの ID が違うチャンクは別々につなぐ", () => {
    let buffer = emptyLineBuffer();
    const out: string[] = [];
    for (const [fileId, text] of [
      ["f-a", '{"from":"a",'],
      ["f-b", '{"from":"b",'],
      ["f-a", '"n":1}\n'],
      ["f-b", '"n":2}\n'],
    ] as const) {
      const result = appendChunk(buffer, { fileId, body: encoder.encode(text) });
      buffer = result.buffer;
      out.push(...result.lines);
    }
    expect(out).toEqual(['{"from":"a","n":1}', '{"from":"b","n":2}']);
  });

  it("改行がまだ来ない行は持ち越し、元の buffer は変えない", () => {
    const first = emptyLineBuffer();
    const { buffer, lines } = appendChunk(first, { fileId: "f-0", body: encoder.encode('{"a":') });
    expect(lines).toEqual([]);
    expect(first.pending.size).toBe(0);
    expect(buffer.pending.get("f-0")?.length).toBe(5);
  });
});

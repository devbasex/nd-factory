import { describe, expect, it } from "vitest";
import { toChunk } from "../src/screens/local/chunks.ts";

// local_messages.list の行を会話ログのパーサーのチャンクへ写す。本文は base64 のバイト列として読み、文字へは戻さない。値は作り物

const row = (body: string | null) => ({
  seq: 3,
  file_id: "0123456789abcdef-2",
  offset: 10,
  length: 6,
  body,
  gap: false,
  gap_reason: null,
  read_at: "2026-01-02T00:00:00.000Z",
});

describe("会話ログの行のチャンク", () => {
  it("本文の base64 を元のバイト列へ戻す（UTF-8 の多バイトと 0x80 以上のバイトも）", () => {
    const bytes = Uint8Array.from([0x00, 0x7f, 0x80, 0xff, ...new TextEncoder().encode("相談")]);
    const chunk = toChunk(row(Buffer.from(bytes).toString("base64")));
    expect(chunk.body).toEqual(bytes);
    expect(chunk).toMatchObject({ seq: 3, fileId: "0123456789abcdef-2", generation: 2, startOffset: 10, length: 6, gapReason: null });
  });

  it("本文が無い行は null のまま", () => {
    expect(toChunk(row(null)).body).toBeNull();
  });
});

import type { LineBuffer } from "./types.ts";

// チャンクを行にする（決定 10）。チャンクは行の途中や UTF-8 の文字の途中で切れるので、会話ログの ID ごとにバイト列のままつなぎ、
// 改行までそろってから 1 行として UTF-8 で読む。改行のバイト（0x0A）は UTF-8 の多バイトの文字の中に現れないので、
// バイト列を改行で切れば文字の途中で切ることはない。行の文は変えない（受け入れ条件 7）

const NEWLINE = 0x0a;

/** テストが使う @internal */
export function emptyLineBuffer(): LineBuffer {
  return { pending: new Map() };
}

// 2 つのバイト列をつなぐ
export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

// 1 行のバイト列を UTF-8 で読む。読めないバイトは置き換え文字になる（行は捨てない）
export function decodeLine(bytes: Uint8Array): string {
  return new TextDecoder("utf-8").decode(bytes);
}

// バイト列を改行で切る。最後の改行より後ろは rest として返す。空の行（改行だけ）は行に数えない
function splitLines(bytes: Uint8Array): { lines: Uint8Array[]; rest: Uint8Array } {
  const lines: Uint8Array[] = [];
  let start = 0;
  for (let i = bytes.indexOf(NEWLINE); i !== -1; i = bytes.indexOf(NEWLINE, start)) {
    if (i > start) lines.push(bytes.subarray(start, i));
    start = i + 1;
  }
  return { lines, rest: bytes.subarray(start) };
}

/** テストが使う @internal */
export function appendChunk(buffer: LineBuffer, chunk: { fileId: string; body: Uint8Array }): { buffer: LineBuffer; lines: readonly string[] } {
  const joined = concatBytes(buffer.pending.get(chunk.fileId) ?? new Uint8Array(0), chunk.body);
  const { lines, rest } = splitLines(joined);
  const pending = new Map(buffer.pending);
  pending.set(chunk.fileId, rest.slice());
  return { buffer: { pending }, lines: lines.map(decodeLine) };
}

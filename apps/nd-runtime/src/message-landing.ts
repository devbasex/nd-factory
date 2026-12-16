import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { checkTranscriptPath } from "./sessions.ts";

// 渡した文が、会話ログに載ったかを確かめる部分。hook が受け取っても、Claude Code が会話に入れずに捨てることがある（#841）ので、載ったのを見てから渡したとする。
// 会話ログの行には文がそのまま JSON の文字列で入るので、行の形には頼らずに、書いた形で探す

/** 会話ログの中の位置 */
export type LogPosition = { path: string; offset: number };

/** 照らす文の長さ（文字）。頭の 1 行と文の始まりで見分けられれば足りる */
const MATCH_CHARS = 500;
/** 1 回に読む長さ（バイト）の上限。超えた分は読まない */
const READ_MAX_BYTES = 67_108_864;

/** 会話ログの今の終わり。まだ無ければ頭。読んでよい置き場の下に無ければ null */
export async function endOfLog(path: string, roots: readonly string[]): Promise<LogPosition | null> {
  const check = await checkTranscriptPath(path, roots);
  if (check.ok) return { path, offset: check.size };
  return check.reason === "missing" ? { path, offset: 0 } : null;
}

/** 位置から後の会話ログに、文が載っているか。読めなければ偽 */
export async function hasLanded(text: string, { path, offset }: LogPosition, roots: readonly string[]): Promise<boolean> {
  const check = await checkTranscriptPath(path, roots);
  // 会話ログが短くなっていたら、書き直されたので頭から見る
  const start = check.ok && check.size < offset ? 0 : offset;
  if (!check.ok || check.size === start) return false;
  const handle = await open(check.path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (handle === null) return false;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(check.size - start, READ_MAX_BYTES)), 0, null, start);
    return buffer.subarray(0, bytesRead).includes(JSON.stringify([...text.trim()].slice(0, MATCH_CHARS).join("")).slice(1, -1));
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { landingForm } from "@nd-factory/contracts/hook-notice";
import { checkTranscriptPath } from "./sessions.ts";

// 渡した文が、会話ログに載ったかを確かめる部分。hook が受け取っても、Claude Code が会話に入れずに捨てることがある（#841）ので、載ったのを見てから渡したとする。
// 会話ログの行には文が JSON の文字列で入るので、JSON の文字列の形で探す。行の形で見るのは、会話に入る前の文の行（queue-operation）を除くことだけ。
// Claude Code が文に足す \ は、両方から除いて比べる（landingForm、#1418）

/** 会話ログの中の位置 */
export type LogPosition = { path: string; offset: number };

/** 照らす文の長さ（文字）。頭の 1 行と文の始まりで見分けられれば足りる */
const MATCH_CHARS = 500;
/** 1 回に読む長さ（バイト）の上限。超えた分は読まない */
const READ_MAX_BYTES = 67_108_864;

/** Claude Code が、受けた文を会話に入れる前に書く行の印。確認の画面で止まっている間も書くので、会話に入ったことにならない（#903） */
const QUEUED = '"type":"queue-operation"';

/** JSON の文字列の形で書いた \ 。行の頭から順に除けば、JSON の読み方と同じ区切りで除ける */
const ESCAPED_BACKSLASH = "\\\\";

/** 会話ログの行のうち、会話に入る前のもの以外に文があるか。needle は、\ を除いてから JSON の文字列の形にした文 */
function isInConversation(log: Buffer, needle: string): boolean {
  return log
    .toString("utf8")
    .split("\n")
    .some((line) => !line.includes(QUEUED) && line.replaceAll(ESCAPED_BACKSLASH, "").includes(needle));
}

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
    return isInConversation(buffer.subarray(0, bytesRead), JSON.stringify([...landingForm(text.trim())].slice(0, MATCH_CHARS).join("")).slice(1, -1));
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

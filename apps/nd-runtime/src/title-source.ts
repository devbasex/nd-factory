import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { readHookContext, readHookNotice } from "@nd-factory/contracts/hook-notice";
import { splitImageLines } from "@nd-factory/contracts/image-lines";
import type { TitleScan, TitleSource } from "@nd-factory/contracts/machine-endpoint";
import { isSessionContainer } from "@nd-factory/contracts/rows/local";
import { cut } from "./approvals.ts";

// 会話ログから、会話のタイトルの元になる値を読む（docs/nd-factory/detail/machine-conversations.md の「会話のタイトル」）。
// 会話ログは収集コンテナの中で読む。会話ログには書かない

const READ_BYTES = 1_048_576;
/** 1 回に読む量の上限。続きは次の回に読む */
const SCAN_BYTES = 64 * 1_048_576;
const NEWLINE = 0x0a;
/** 材料に残す人の発言の数と、発言・返答の長さ（字） */
const HUMANS_MAX = 3;
const TEXT_MAX = 1_000;
/** これ以下の字数の発言は、短い返事とみなす */
const SHORT_MAX = 4;
/** 話題を持たない返事の語だけでできた発言 */
const ACK = /^(?:ok|okay|yes|yep|sure|thanks|thankyou|please|go|goahead|goon|continue|proceed|next|lgtm|はい|うん|了解|りょうかい|承知|わかりました|分かりました|いいよ|いいね|いいです|よい|良い|大丈夫|続けて|つづけて|続き|進めて|すすめて|お願い|おねがい|ください|下さい|します|しました|です|で|ありがとう|ございます|それ|どうぞ)+$/u;
/** 人の発言の形で書かれる、機械の文の頭 */
const MACHINE_TEXT = /^(?:<(?:command-|local-command-|bash-|task-notification|system-reminder)|\[Request interrupted)/;
const COMMAND_ARGS = /^<command-(?:name|message)>[\s\S]*<command-args>([\s\S]*?)<\/command-args>/;

// セッションのコンテナでは、nd ランタイムが会話にいつも同じ名前を付ける（session/session.sh の wrapper）
const SESSION_WRAPPER = "session";

export type SkipRange = { start: number; end: number };

const EMPTY: TitleSource = { custom: null, ai: null, humans: [], asked_at: null, answer: null, answered: false, away: null };

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const textOrNull = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

/** 「OK」「続けて」のような、話題を持たない発言か */
export function isShortReply(text: string): boolean {
  const words = text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}ー]/gu, "");
  return [...words].length <= SHORT_MAX || ACK.test(words);
}

/** message.content の文の部分をつなぐ */
function textsOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: unknown) => (isObject(block) && block["type"] === "text" && typeof block["text"] === "string" ? [block["text"]] : [])).join("\n");
}

/** 人が打った文。機械が人の発言の形で書いた行と、ツールの結果は null */
function humanText(row: Json): string | null {
  if (row["type"] === "attachment") {
    const sent = readHookContext(row["attachment"]);
    // nd-factory の仕組み（エージェント）が組んだ文は、人の発言でないので材料にしない
    return sent === null || sent.agent !== undefined ? null : textOrNull(splitImageLines(sent.text).text);
  }
  if (row["isMeta"] === true || row["isCompactSummary"] === true || !isObject(row["message"])) return null;
  const text = textsOf(row["message"]["content"]);
  const notice = readHookNotice(text);
  // nd-factory の仕組み（エージェント）が組んだ文は、人の発言でないので材料にしない
  if (notice !== null) return notice.agent === undefined ? textOrNull(notice.text === null ? null : splitImageLines(notice.text).text) : null;
  // スラッシュコマンドは、人が添えた文だけを使う
  const command = COMMAND_ARGS.exec(text);
  if (command !== null) return textOrNull(command[1]);
  return MACHINE_TEXT.test(text) ? null : textOrNull(text);
}

/** 会話ログの 1 行を重ねる。関係の無い行と読めない行では、そのまま返す */
function foldTitleLine(source: TitleSource, line: string, containerId: string): TitleSource {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return source;
  }
  if (!isObject(row) || row["isSidechain"] === true) return source;
  switch (row["type"]) {
    case "ai-title":
      return { ...source, ai: textOrNull(row["aiTitle"]) };
    case "custom-title": {
      const custom = textOrNull(row["customTitle"]);
      return isSessionContainer(containerId) && custom === SESSION_WRAPPER ? source : { ...source, custom };
    }
    case "system": {
      const away = row["subtype"] === "away_summary" ? textOrNull(row["content"]) : null;
      return away === null ? source : { ...source, away: cut(away, TEXT_MAX) };
    }
    case "attachment":
    case "user": {
      const text = humanText(row);
      if (text === null) return source;
      const at = Date.parse(String(row["timestamp"]));
      return {
        ...source,
        humans: [...source.humans, cut(text, TEXT_MAX)].slice(-HUMANS_MAX),
        asked_at: isShortReply(text) || Number.isNaN(at) ? source.asked_at : at,
        answer: null,
        answered: false,
        away: null,
      };
    }
    case "assistant": {
      const message = row["message"];
      if (!isObject(message) || row["isApiErrorMessage"] === true) return source;
      const text = textOrNull(textsOf(message["content"]));
      const answer = text === null ? source.answer : cut(text, TEXT_MAX);
      return { ...source, answer, answered: answer !== null && message["stop_reason"] !== "tool_use" };
    }
    default:
      return source;
  }
}

/**
 * 会話ログの、前に読み終えた位置から後ろを読み、値を重ねる。置き換わった・短くなった会話ログは頭から読み直す。
 * `skip` の範囲に掛かる行は使わない。改行の無い末尾は、次の回に読む。開けなければ投げる
 */
export async function scanTitle(path: string, previous: TitleScan | null, containerId: string, skip: readonly SkipRange[]): Promise<TitleScan> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const { ino, size } = await handle.stat();
    const resumed = previous !== null && previous.inode === ino && previous.offset <= size ? previous : null;
    const from = resumed?.offset ?? 0;
    let offset = from;
    let source = resumed?.source ?? EMPTY;
    let rest: Buffer = Buffer.alloc(0);
    while (offset - from < SCAN_BYTES) {
      const buffer = Buffer.alloc(READ_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, READ_BYTES, offset + rest.length);
      if (bytesRead === 0) break;
      rest = Buffer.concat([rest, buffer.subarray(0, bytesRead)]);
      let start = 0;
      for (let end = rest.indexOf(NEWLINE); end !== -1; end = rest.indexOf(NEWLINE, start)) {
        const [head, tail] = [offset + start, offset + end + 1];
        if (!skip.some((range) => head < range.end && tail > range.start)) source = foldTitleLine(source, rest.toString("utf8", start, end), containerId);
        start = end + 1;
      }
      offset += start;
      rest = rest.subarray(start);
    }
    return { inode: ino, offset, source };
  } finally {
    await handle.close();
  }
}

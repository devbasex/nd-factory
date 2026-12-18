import { splitImageLines } from "@nd-factory/contracts/image-lines";
import { isQuestionOf, type LocalQuestion, localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import type { ListRow } from "../../app/operations.ts";
import { createTranscriptEngine, MAIN_STREAM } from "../../transcript/engine.ts";
import { commandText } from "../../transcript/subagent.ts";
import type { ChunkIn, DisplayUnit } from "../../transcript/types.ts";

// local_messages.list の行を、会話ログのパーサーが受けるチャンクへ写す。R17 の流れと、R2 の行の「最後の人の発言」とブランチが使う

type MessageRow = ListRow<"local_messages.list"> & { continued?: true };

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// 会話ログの ID は「パスの SHA-256 の先頭 16 字-世代」。世代は ID の末尾の番号
function generationOf(fileId: string): number {
  return Number(/-(\d+)$/.exec(fileId)?.[1] ?? 0);
}

export function toChunk(row: MessageRow): ChunkIn {
  return {
    seq: row.seq,
    fileId: row.file_id,
    generation: generationOf(row.file_id),
    startOffset: row.offset,
    length: row.length,
    body: row.body === null ? null : decodeBase64(row.body),
    gapReason: row.gap ? (row.gap_reason ?? "missing") : null,
    ...(row.continued ? { continued: row.continued } : {}),
  };
}

// Claude Code が行ごとに書くブランチ。発言の中に引用された同じ文字は、引用符が \\" になるので当たらない
const BRANCH = /"gitBranch":("(?:[^"\\]|\\.)+")/g;

/** 持っているチャンクの中の、最後のブランチ。無いか、ブランチの上にいなければ null */
export function lastBranchOf(rows: readonly MessageRow[]): string | null {
  for (const row of [...rows].reverse()) {
    const found = row.body === null ? undefined : [...new TextDecoder().decode(decodeBase64(row.body)).matchAll(BRANCH)].at(-1)?.[1];
    if (found === undefined) continue;
    const branch = JSON.parse(found) as string;
    return branch === "HEAD" ? null : branch;
  }
  return null;
}

/** 持っているチャンクの表示単位 */
export function unitsOf(rows: readonly MessageRow[]): readonly DisplayUnit[] {
  const reply = createTranscriptEngine().handle({ type: "append", stream: MAIN_STREAM, chunks: rows.map(toChunk) });
  return reply?.type === "units" ? reply.units : [];
}

export type AskedQuestion = { questionId: string; questions: readonly LocalQuestion[] };

/** 持っているチャンクの中の、今開いている問い（AskUserQuestion）の中身。openIds は開いている問いの ID で、その順に返す */
export function askedQuestionsOf(rows: readonly MessageRow[], openIds: readonly string[]): AskedQuestion[] {
  const asked = unitsOf(rows).flatMap((unit) =>
    unit.kind !== "assistant" ? [] : unit.blocks.flatMap((block) => (block.type === "tool_use" && block.name === "AskUserQuestion" && block.result === null ? [localQuestionsOf(block.input)] : [])),
  );
  const byDigest = new Map(asked.map((questions) => [localQuestionDigest(questions), questions]));
  return openIds.flatMap((questionId) => {
    const found = [...byDigest].find(([digest]) => isQuestionOf(questionId, digest));
    return found === undefined ? [] : [{ questionId, questions: found[1] }];
  });
}

// 中継が切り替えた会話と起動し直した会話は、前に頼んでいる
const ASKED_KINDS: ReadonlySet<DisplayUnit["kind"]> = new Set(["human", "command", "relay_switch", "relay_prompt"]);
/** 人が何か頼んだ会話か */
export const isAsked = (units: readonly DisplayUnit[]): boolean => units.some((unit) => ASKED_KINDS.has(unit.kind));

/**
 * 持っているチャンクの中の、最後の人の発言。引数を添えたコマンドも、打った形で発言に数える。
 * 引数の無いコマンド（/exit など）は話題を持たないので、ほかに発言が無いときだけ使う。どれも無ければ null
 */
export function lastHumanOf(rows: readonly MessageRow[]): string | null {
  let bareCommand: string | null = null;
  for (const unit of [...unitsOf(rows)].reverse()) {
    if (unit.kind === "human") {
      const text = unit.fromScreen ? splitImageLines(unit.text).text : unit.text;
      if (text.trim() !== "") return text;
    }
    if (unit.kind !== "command" || unit.name === "") continue;
    if (unit.args.trim() !== "") return commandText(unit);
    bareCommand ??= commandText(unit);
  }
  return bareCommand;
}

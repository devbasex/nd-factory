import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceLine } from "../../src/transcript/types.ts";

// 会話ログの見本（実際の Claude Code 2.1 系の行の形を写し、値をすべて作り物に置き換えたもの）を読む

export const FIXTURE_LINES: readonly string[] = readFileSync(join(import.meta.dirname, "../fixtures/transcript/claude-code-2.1.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line.length > 0);

// 見本の行のうち、uuid（無ければ type）が id の行を返す
export function fixtureLine(id: string): string {
  const found = FIXTURE_LINES.find((line) => line.includes(`"uuid":"${id}"`) || line.includes(`"type":"${id}"`));
  if (found === undefined) throw new Error(`見本の行が無い: ${id}`);
  return found;
}

export function sourceLine(text: string, line = 0, opts: { fileId?: string; generation?: number } = {}): SourceLine {
  return { line, seq: line, fileId: opts.fileId ?? "f-0", generation: opts.generation ?? 0, text };
}

export function sourceLines(texts: readonly string[], opts: { fileId?: string; generation?: number; from?: number } = {}): SourceLine[] {
  return texts.map((text, i) => sourceLine(text, (opts.from ?? 0) + i, opts));
}

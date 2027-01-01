import { SECRET_SHAPES } from "./data.ts";

// 秘密の形の判定。伏せ字（packages/core の redact.ts）と設定の控え（settings-backup.ts）が同じものを使う。
// フロントも読むので node: の組み込みを使わない

const KEY_NAMES = SECRET_SHAPES.keyNames;
const VALUE_PATTERNS = SECRET_SHAPES.valuePatterns.map((p) => ({ name: p.name, pattern: new RegExp(p.pattern, "u") }));

/** 伏せた値の所に置く印。フロントは、これの入った URL を押せない形で出す */
export const REDACTED = "[redacted]";

/** 秘密の値を持つ鍵の名前か。大文字と小文字を分けず、秘密の名前を含めば当たる（access_token・Authorization など） */
export function isSecretKey(key: string): boolean {
  const lower = key.toLowerCase();
  return KEY_NAMES.some((name) => lower.includes(name));
}

/** 文の中の、秘密の形に当たる最初の所。形の名前と行の番号だけを返し、値は返さない。無ければ null。`except` は見ない形の名前 */
export function secretShapeIn(text: string, except: readonly string[] = []): { readonly name: string; readonly line: number } | null {
  for (const { name, pattern } of VALUE_PATTERNS) {
    if (except.includes(name)) continue;
    const at = text.search(pattern);
    if (at !== -1) return { name, line: text.slice(0, at).split("\n").length };
  }
  return null;
}
